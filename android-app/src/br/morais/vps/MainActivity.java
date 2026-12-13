package br.morais.vps;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * VPS MORAIS — app companion.
 * Abre o painel da VPS (que roda no Termux ou em outro aparelho/servidor)
 * numa WebView. O login e o do proprio painel; os cookies persistem, entao
 * a sessao de 3 dias do painel continua valendo dentro do app.
 */
public class MainActivity extends Activity {
    public static final String PREFS = "vps_morais";
    public static final String DEFAULT_URL = "http://localhost:8080";
    private static final int REQ_FILE = 1001;
    private static final int REQ_NOTIF = 1002;

    private SharedPreferences prefs;
    private WebView web;
    private ProgressBar progress;
    private LinearLayout root;
    private ScrollView statusScroll;
    private TextView statusText;
    private volatile int waitGeneration;
    private volatile boolean panelUp;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        buildUi();
        // Servidor DENTRO do app: sobe sozinho, sem Termux, sem "vps start".
        startServer();
        String url = prefs.getString("panel_url", DEFAULT_URL);
        if (url.isEmpty()) url = DEFAULT_URL;
        prefs.edit().putString("panel_url", url).apply();
        loadPanelWhenReady(url);
        checkUpdates(false);
    }

    // ---------- UI ----------
    private void buildUi() {
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#F7F2E9"));

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#111111"));
        bar.setPadding(dp(16), dp(10), dp(8), dp(10));

        TextView title = new TextView(this);
        title.setText("VPS MORAIS");
        title.setTextColor(Color.WHITE);
        title.setTextSize(17);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        bar.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        bar.addView(barButton("Recarregar", v -> {
            if (panelUp && web != null) web.reload();
            else loadPanelWhenReady(prefs.getString("panel_url", DEFAULT_URL));
        }));
        bar.addView(barButton("Log", v -> showLogScreen()));
        bar.addView(barButton("Config", v -> showSettings()));
        root.addView(bar);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        root.addView(progress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        statusText = new TextView(this);
        statusText.setTextColor(Color.parseColor("#111111"));
        statusText.setTextSize(13);
        statusText.setTypeface(android.graphics.Typeface.MONOSPACE);
        statusText.setPadding(dp(20), dp(20), dp(20), dp(20));
        statusText.setTextIsSelectable(true);
        statusScroll = new ScrollView(this);
        statusScroll.addView(statusText);
        root.addView(statusScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        web = new WebView(this);
        web.setVisibility(View.GONE);
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setupWebView();
        setContentView(root);
    }

    private Button barButton(String label, View.OnClickListener click) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(Color.WHITE);
        b.setBackgroundColor(Color.TRANSPARENT);
        b.setOnClickListener(click);
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    // ---------- Primeira tela / configuracao ----------
    private void showSetup() {
        EditText input = urlInput(prefs.getString("panel_url", DEFAULT_URL));
        new AlertDialog.Builder(this)
                .setTitle("Onde está o painel da VPS?")
                .setMessage("Se o servidor roda no Termux deste aparelho, use "
                        + DEFAULT_URL + ".\n\nSe roda em outro aparelho da rede ou "
                        + "num servidor, coloque o endereço dele (ex.: http://192.168.0.10:8080 "
                        + "ou o link fixo HTTPS da VPS).")
                .setView(wrap(input))
                .setCancelable(false)
                .setPositiveButton("Salvar e abrir", (d, w) -> saveAndLoad(input.getText().toString()))
                .setNeutralButton("Usar localhost:8080", (d, w) -> saveAndLoad(DEFAULT_URL))
                .show();
    }

    private void showSettings() {
        String[] items = {
                "Ver log de inicialização",
                "Reiniciar servidor (dentro do app)",
                "Parar servidor",
                "Trocar endereço do painel",
                "Checar atualização agora",
                "Liberar bateria (rodar 24h sem o Android matar)",
                "Sair da conta do painel (limpar cookies)",
        };
        new AlertDialog.Builder(this)
                .setTitle("Configurações")
                .setItems(items, (d, which) -> {
                    switch (which) {
                        case 0: showLogScreen(); break;
                        case 1: {
                            Intent i = new Intent(this, ServerService.class)
                                    .setAction(ServerService.ACTION_RESTART);
                            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
                            else startService(i);
                            Toast.makeText(this, "Reiniciando o servidor...", Toast.LENGTH_SHORT).show();
                            loadPanelWhenReady(prefs.getString("panel_url", DEFAULT_URL));
                            break;
                        }
                        case 2: {
                            Intent i = new Intent(this, ServerService.class)
                                    .setAction(ServerService.ACTION_STOP);
                            startService(i);
                            Toast.makeText(this, "Servidor parado.", Toast.LENGTH_SHORT).show();
                            break;
                        }
                        case 3: {
                            EditText input = urlInput(prefs.getString("panel_url", DEFAULT_URL));
                            new AlertDialog.Builder(this)
                                    .setTitle("Endereço do painel")
                                    .setView(wrap(input))
                                    .setPositiveButton("Salvar e abrir",
                                            (dd, w) -> saveAndLoad(input.getText().toString()))
                                    .setNegativeButton("Cancelar", null)
                                    .show();
                            break;
                        }
                        case 4: checkUpdates(true); break;
                        case 5: requestBatteryExemption(); break;
                        case 6:
                            CookieManager.getInstance().removeAllCookies(ok -> {
                                CookieManager.getInstance().flush();
                                Toast.makeText(this, "Sessão limpa. Faça login de novo.", Toast.LENGTH_LONG).show();
                                loadPanel(prefs.getString("panel_url", DEFAULT_URL));
                            });
                            break;
                    }
                })
                .show();
    }

    /** Sem isto, fabricante agressivo mata a VPS com a tela apagada. */
    private void requestBatteryExemption() {
        try {
            android.os.PowerManager pm =
                    (android.os.PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) {
                Toast.makeText(this, "Bateria já liberada: a VPS roda 24h.",
                        Toast.LENGTH_LONG).show();
                return;
            }
            Intent i = new Intent(
                    android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception e) {
            Toast.makeText(this, "Abra Configurações > Bateria > VPS MORAIS > Sem restrições.",
                    Toast.LENGTH_LONG).show();
        }
    }

    private EditText urlInput(String value) {
        EditText input = new EditText(this);
        input.setText(value);
        input.setHint(DEFAULT_URL);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setSelectAllOnFocus(true);
        return input;
    }

    private LinearLayout wrap(View v) {
        LinearLayout box = new LinearLayout(this);
        box.setPadding(dp(20), dp(8), dp(20), 0);
        box.addView(v, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return box;
    }

    private void saveAndLoad(String raw) {
        String url = normalize(raw);
        if (url == null) {
            Toast.makeText(this, "Endereço inválido. Ex.: " + DEFAULT_URL, Toast.LENGTH_LONG).show();
            showSetup();
            return;
        }
        prefs.edit().putString("panel_url", url).apply();
        loadPanel(url);
    }

    static String normalize(String raw) {
        if (raw == null) return null;
        String url = raw.trim();
        if (url.isEmpty()) return null;
        if (!url.contains("://")) url = "http://" + url;
        Uri uri = Uri.parse(url);
        if (uri.getHost() == null || uri.getHost().isEmpty()) return null;
        if (!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) return null;
        return url;
    }

    // ---------- WebView ----------
    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setMediaPlaybackRequiresUserGesture(false);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                // Atualização é sempre dentro do app: nunca abrir página
                // externa de download/release no navegador.
                String host = req.getUrl().getHost();
                String path = req.getUrl().getPath();
                if (host != null && (host.equals("github.com") || host.endsWith(".github.com"))
                        && path != null && path.contains("/releases")) {
                    Toast.makeText(MainActivity.this,
                            "A atualização é feita dentro do app.",
                            Toast.LENGTH_LONG).show();
                    checkUpdates(true);
                    return true;
                }
                String scheme = req.getUrl().getScheme();
                if ("http".equals(scheme) || "https".equals(scheme)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, req.getUrl()));
                } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush(); // sessao do painel persiste
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (!req.isForMainFrame()) return;
                panelUp = false;
                BootLog.append(MainActivity.this, "Painel nao respondeu: "
                        + err.getDescription() + " (" + err.getErrorCode() + ")");
                showLogScreen();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int p) {
                progress.setProgress(p);
                progress.setVisibility(p >= 100 ? View.GONE : View.VISIBLE);
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE);
                    return true;
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
            }
        });

        web.setDownloadListener((url, ua, disposition, mime, len) -> {
            // Download de atualização nunca sai para o navegador.
            try {
                Uri u = Uri.parse(url);
                String host = u.getHost();
                if (host != null && (host.equals("github.com") || host.endsWith(".github.com"))) {
                    Toast.makeText(MainActivity.this,
                            "A atualização é feita dentro do app.",
                            Toast.LENGTH_LONG).show();
                    checkUpdates(true);
                    return;
                }
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (Exception ignored) {}
        });
    }

    private void loadPanel(String url) {
        panelUp = true;
        statusScroll.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        web.loadUrl(url);
    }

    /** Tela de log: status atual + log de inicializacao + log do servidor. */
    private String logScreenText() {
        StringBuilder sb = new StringBuilder();
        sb.append("VPS MORAIS — inicialização\n\n");
        String status = BootLog.readStatus(this);
        sb.append("Status: ").append(status.isEmpty() ? "(aguardando)" : status).append("\n\n");
        String boot = BootLog.tail(BootLog.logFile(this), 60);
        if (!boot.isEmpty()) sb.append("--- log de inicialização ---\n").append(boot).append("\n\n");
        java.io.File serverLog = new java.io.File(Bootstrap.serverDir(this), "logs/apk-server.log");
        String srv = BootLog.tail(serverLog, 40);
        if (!srv.isEmpty()) sb.append("--- log do servidor ---\n").append(srv).append("\n\n");
        sb.append("Se travar aqui, toque em Config > Reiniciar servidor.\n");
        sb.append("Se o erro continuar, mande print desta tela.");
        return sb.toString();
    }

    private void showLogScreen() {
        panelUp = false;
        web.setVisibility(View.GONE);
        statusScroll.setVisibility(View.VISIBLE);
        statusText.setText(logScreenText());
    }

    /** Tela de ligando com log ao vivo; abre o painel quando responder. */
    private void loadPanelWhenReady(String url) {
        final int gen = ++waitGeneration;
        panelUp = false;
        web.setVisibility(View.GONE);
        statusScroll.setVisibility(View.VISIBLE);
        statusText.setText(logScreenText());
        new Thread(() -> {
            for (int i = 0; i < 600; i++) {
                if (gen != waitGeneration) return;
                try {
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection)
                            new java.net.URL(url).openConnection();
                    c.setConnectTimeout(1500);
                    c.setReadTimeout(1500);
                    int code = c.getResponseCode();
                    c.disconnect();
                    if (code > 0) {
                        runOnUiThread(() -> { if (gen == waitGeneration) loadPanel(url); });
                        return;
                    }
                } catch (Exception ignored) {}
                runOnUiThread(() -> {
                    if (gen == waitGeneration && !panelUp) {
                        statusText.setText(logScreenText());
                        statusScroll.post(() -> statusScroll.fullScroll(View.FOCUS_DOWN));
                    }
                });
                try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
            }
            runOnUiThread(() -> { if (gen == waitGeneration) showLogScreen(); });
        }, "wait-panel").start();
    }

    private void startServer() {
        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIF);
        }
        Intent i = new Intent(this, ServerService.class);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
        else startService(i);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(
                    WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileCallback = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    // ---------- Atualizacao ----------
    private void checkUpdates(boolean manual) {
        UpdateChecker.check(this, manual, new UpdateChecker.Callback() {
            @Override
            public void onUpdate(String title, String message, String apkAssetUrl, String seenKey) {
                runOnUiThread(() -> new AlertDialog.Builder(MainActivity.this)
                        .setTitle(title)
                        .setMessage(message)
                        .setPositiveButton("Agora", (d, w) -> {
                            prefs.edit().putString("dismissed_update", seenKey).apply();
                            if (apkAssetUrl != null) {
                                // APK novo: baixa dentro do app e abre o
                                // instalador do Android. Nada de caçar arquivo.
                                Toast.makeText(MainActivity.this,
                                        "Baixando atualização…", Toast.LENGTH_LONG).show();
                                UpdateChecker.downloadApk(MainActivity.this, apkAssetUrl,
                                        new UpdateChecker.DownloadCallback() {
                                            public void onProgress(String m) { runOnUiThread(() -> Toast.makeText(MainActivity.this, m, Toast.LENGTH_SHORT).show()); }
                                            public void onDone(java.io.File apk) {
                                                runOnUiThread(() -> {
                                                    try {
                                                        Intent i = new Intent(Intent.ACTION_VIEW);
                                                        i.setDataAndType(ApkProvider.uriFor(apk),
                                                                "application/vnd.android.package-archive");
                                                        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                                                | Intent.FLAG_ACTIVITY_NEW_TASK);
                                                        startActivity(i);
                                                    } catch (Exception e) {
                                                        Toast.makeText(MainActivity.this,
                                                                "Não consegui abrir o instalador: " + e.getMessage(),
                                                                Toast.LENGTH_LONG).show();
                                                    }
                                                });
                                            }
                                            public void onError(String m) {
                                                runOnUiThread(() -> Toast.makeText(
                                                        MainActivity.this, m, Toast.LENGTH_LONG).show());
                                            }
                                        });
                            } else {
                                // Só código novo: o painel aplica pelo banner,
                                // dentro do app e com os dados preservados.
                                if (web != null) {
                                    web.loadUrl(prefs.getString("panel_url", DEFAULT_URL));
                                    web.postDelayed(() -> web.evaluateJavascript(
                                            "(function(){var b=document.getElementById('updateNow');"
                                            + "var bar=document.getElementById('updateBar');"
                                            + "if(bar)bar.classList.add('show');"
                                            + "if(b)b.click();})()", null), 4000);
                                }
                            }
                        })
                        .setNegativeButton("Depois", (d, w) ->
                                prefs.edit().putString("dismissed_update", seenKey).apply())
                        .show());
            }

            @Override
            public void onUpToDate(String message) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
            }

            @Override
            public void onError(String message) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, message, Toast.LENGTH_LONG).show());
            }
        });
    }

    // ---------- Manter ativo (opcional) ----------
    private void toggleKeepAlive() {
        boolean on = prefs.getBoolean("keep_alive", false);
        if (on) {
            prefs.edit().putBoolean("keep_alive", false).apply();
            stopService(new Intent(this, KeepAliveService.class));
            Toast.makeText(this, "Notificação fixa desligada.", Toast.LENGTH_SHORT).show();
        } else {
            prefs.edit().putBoolean("keep_alive", true).apply();
            if (Build.VERSION.SDK_INT >= 33) {
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIF);
            }
            startKeepAlive();
            Toast.makeText(this, "Notificação fixa ligada.", Toast.LENGTH_SHORT).show();
        }
    }

    private void startKeepAlive() {
        Intent i = new Intent(this, KeepAliveService.class);
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
        else startService(i);
    }
}
