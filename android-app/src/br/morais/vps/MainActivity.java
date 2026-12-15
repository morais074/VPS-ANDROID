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
import android.graphics.drawable.GradientDrawable;
import android.view.ViewOutlineProvider;
import android.widget.Button;
import android.widget.FrameLayout;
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
    private LinearLayout waitView;
    private TextView waitLine;
    private ProgressBar waitBar;
    private String lastWaitLine = "";
    private volatile int waitGeneration;
    private volatile boolean panelUp;
    private ValueCallback<Uri[]> fileCallback;
    private LinearLayout island;
    private View islandDot;
    private TextView islandLabel;
    private TextView islandPct;
    private final android.os.Handler uiHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private Runnable islandHide;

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
        // Design System MORAIS: fundo creme, tinta quente, dourado de acento.
        // Sem barra preta com texto apertado: marca discreta à esquerda,
        // Dynamic Island preta no centro (em volta da câmera/notch) e só
        // dois ícones redondos à direita. Log mora dentro do menu.
        if (Build.VERSION.SDK_INT >= 23) {
            getWindow().setStatusBarColor(Color.parseColor("#F5F3EF"));
            getWindow().setNavigationBarColor(Color.parseColor("#F5F3EF"));
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);
        }
        FrameLayout frame = new FrameLayout(this);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#F5F3EF"));

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Color.parseColor("#F5F3EF"));
        bar.setPadding(dp(16), dp(8), dp(12), dp(8));

        LinearLayout brand = new LinearLayout(this);
        brand.setOrientation(LinearLayout.VERTICAL);
        TextView title = new TextView(this);
        title.setText("MORAIS");
        title.setTextColor(Color.parseColor("#171512"));
        title.setTextSize(15);
        title.setLetterSpacing(0.08f);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        TextView sub = new TextView(this);
        sub.setText("VPS Android v1.1.1");
        sub.setTextColor(Color.parseColor("#8A847C"));
        sub.setTextSize(11);
        brand.addView(title);
        brand.addView(sub);
        bar.addView(brand, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        bar.addView(iconButton("\u21BB", "Recarregar", v -> {
            if (panelUp && web != null) web.reload();
            else loadPanelWhenReady(prefs.getString("panel_url", DEFAULT_URL));
        }));
        View spacer = new View(this);
        bar.addView(spacer, new LinearLayout.LayoutParams(dp(8), dp(1)));
        bar.addView(iconButton("\u22EF", "Menu", v -> showSettings()));
        root.addView(bar);

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setVisibility(View.GONE);
        root.addView(progress, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        statusText = new TextView(this);
        statusText.setTextColor(Color.parseColor("#171512"));
        statusText.setTextSize(13);
        statusText.setTypeface(android.graphics.Typeface.MONOSPACE);
        statusText.setPadding(dp(20), dp(20), dp(20), dp(20));
        statusText.setTextIsSelectable(true);
        statusScroll = new ScrollView(this);
        statusScroll.addView(statusText);
        root.addView(statusScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // Espera limpa: UMA linha de status + barra de %. Log completo
        // so no botao Log (antes despejava 60 linhas atualizando a cada
        // segundo e a tela virava uma sopa de texto sobreposto).
        waitView = new LinearLayout(this);
        waitView.setOrientation(LinearLayout.VERTICAL);
        waitView.setGravity(Gravity.CENTER);
        waitView.setPadding(dp(32), dp(32), dp(32), dp(32));
        waitLine = new TextView(this);
        waitLine.setTextColor(Color.parseColor("#171512"));
        waitLine.setTextSize(16);
        waitLine.setGravity(Gravity.CENTER);
        waitLine.setText("Ligando a VPS…");
        waitView.addView(waitLine, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        waitBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        waitBar.setMax(100);
        waitBar.setIndeterminate(true);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(6));
        barLp.topMargin = dp(20);
        waitView.addView(waitBar, barLp);
        waitView.setVisibility(View.GONE);
        root.addView(waitView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        web = new WebView(this);
        web.setVisibility(View.GONE);
        root.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setupWebView();
        frame.addView(root, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // Dynamic Island nativa: pílula preta centrada no topo, abraçando a
        // câmera. Estados reais: ligando, online, offline, atualização (%),
        // sync/projeto vindos do painel pela ponte MoraisIsland.
        island = new LinearLayout(this);
        island.setOrientation(LinearLayout.HORIZONTAL);
        island.setGravity(Gravity.CENTER_VERTICAL);
        island.setPadding(dp(14), dp(8), dp(14), dp(8));
        GradientDrawable pill = new GradientDrawable();
        pill.setColor(Color.parseColor("#171512"));
        pill.setCornerRadius(dp(999));
        island.setBackground(pill);
        island.setElevation(dp(6));
        islandDot = new View(this);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(Color.parseColor("#C9A86A"));
        islandDot.setBackground(dotBg);
        island.addView(islandDot, new LinearLayout.LayoutParams(dp(8), dp(8)));
        islandLabel = new TextView(this);
        islandLabel.setTextColor(Color.parseColor("#F5F3EF"));
        islandLabel.setTextSize(12.5f);
        islandLabel.setTypeface(null, android.graphics.Typeface.BOLD);
        islandLabel.setSingleLine(true);
        islandLabel.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams labelLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        labelLp.leftMargin = dp(8);
        island.addView(islandLabel, labelLp);
        islandPct = new TextView(this);
        islandPct.setTextColor(Color.parseColor("#C9A86A"));
        islandPct.setTextSize(12.5f);
        islandPct.setTypeface(null, android.graphics.Typeface.BOLD);
        LinearLayout.LayoutParams pctLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pctLp.leftMargin = dp(8);
        island.addView(islandPct, pctLp);
        island.setOnClickListener(v -> {
            if (panelUp && web != null) web.evaluateJavascript(
                    "location.hash='#ajustes'", null);
        });
        FrameLayout.LayoutParams islandLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        islandLp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        islandLp.topMargin = dp(6);
        islandLp.leftMargin = dp(72);
        islandLp.rightMargin = dp(72);
        frame.addView(island, islandLp);
        setContentView(frame);
        islandSet("ligando", "Ligando a VPS\u2026", -1, true);
    }

    /** Estado da Dynamic Island. percent<0 = sem %. sticky = não some sozinha. */
    void islandSet(String state, String label, int percent, boolean sticky) {
        runOnUiThread(() -> {
            if (island == null) return;
            int dot = Color.parseColor("#7A8B6F");
            if ("atualizando".equals(state) || "ligando".equals(state)) dot = Color.parseColor("#C9A86A");
            else if ("offline".equals(state) || "erro".equals(state)) dot = Color.parseColor("#C2410C");
            else if ("sync".equals(state)) dot = Color.parseColor("#2B5EA7");
            GradientDrawable dotBg = new GradientDrawable();
            dotBg.setShape(GradientDrawable.OVAL);
            dotBg.setColor(dot);
            islandDot.setBackground(dotBg);
            islandLabel.setText(label == null ? "" : label);
            islandPct.setText(percent >= 0 ? Math.max(0, Math.min(100, percent)) + "%" : "");
            islandPct.setVisibility(percent >= 0 ? View.VISIBLE : View.GONE);
            if (island.getVisibility() != View.VISIBLE) {
                island.setVisibility(View.VISIBLE);
                island.setAlpha(0f);
                island.setScaleX(0.85f);
                island.animate().alpha(1f).scaleX(1f).setDuration(240).start();
            }
            if (islandHide != null) uiHandler.removeCallbacks(islandHide);
            if (!sticky) {
                islandHide = () -> island.animate().alpha(0f).setDuration(240)
                        .withEndAction(() -> island.setVisibility(View.GONE)).start();
                uiHandler.postDelayed(islandHide, 4200);
            }
        });
    }

    /** Ponte do painel (WebView) para a island nativa: estados reais. */
    public class IslandBridge {
        @android.webkit.JavascriptInterface
        public void set(String state, String label, double percent, boolean sticky) {
            islandSet(state, label, percent < 0 ? -1 : (int) Math.round(percent), sticky);
        }
    }

    private TextView iconButton(String glyph, String desc, View.OnClickListener click) {
        TextView b = new TextView(this);
        b.setText(glyph);
        b.setContentDescription(desc);
        b.setTextColor(Color.parseColor("#171512"));
        b.setTextSize(18);
        b.setGravity(Gravity.CENTER);
        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.OVAL);
        bg.setColor(Color.WHITE);
        bg.setStroke(dp(1), Color.parseColor("#E8E6E1"));
        b.setBackground(bg);
        b.setOnClickListener(click);
        b.setLayoutParams(new LinearLayout.LayoutParams(dp(40), dp(40)));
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
        // Painel e local (localhost): sem cache, atualizacao aplicada
        // aparece na hora em vez de HTML velho da WebView.
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false); // trava de zoom da interface
        s.setBuiltInZoomControls(false);
        s.setTextZoom(100);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setMediaPlaybackRequiresUserGesture(false);

        web.addJavascriptInterface(new IslandBridge(), "MoraisIsland");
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
                islandSet("offline", "Painel offline", -1, true);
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
        islandSet("projeto", "VPS online", -1, false);
        statusScroll.setVisibility(View.GONE);
        waitView.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        web.loadUrl(url);
    }

    /** Uma linha so: status atual + barra com o % real quando houver. */
    private void updateWaitLine() {
        String status = BootLog.readStatus(this);
        if (status.isEmpty()) status = "Ligando a VPS…";
        if (status.equals(lastWaitLine)) return;
        lastWaitLine = status;
        waitLine.setText(status);
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(\\d{1,3})%").matcher(status);
        if (m.find()) {
            waitBar.setIndeterminate(false);
            waitBar.setProgress(Integer.parseInt(m.group(1)));
        } else {
            waitBar.setIndeterminate(true);
        }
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
        waitView.setVisibility(View.GONE);
        statusScroll.setVisibility(View.VISIBLE);
        statusText.setText(logScreenText());
    }

    /** Tela de ligando com log ao vivo; abre o painel quando responder. */
    private void loadPanelWhenReady(String url) {
        islandSet("ligando", "Ligando a VPS\u2026", -1, true);
        final int gen = ++waitGeneration;
        panelUp = false;
        web.setVisibility(View.GONE);
        statusScroll.setVisibility(View.GONE);
        waitView.setVisibility(View.VISIBLE);
        lastWaitLine = "";
        updateWaitLine();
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
                    if (gen == waitGeneration && !panelUp) updateWaitLine();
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
                            // NAO dispensa no Agora: se a atualizacao
                            // falhar, o aviso precisa voltar. Depois de
                            // aplicar, o commit aplicado cala o alerta.
                            if (apkAssetUrl != null) {
                                // APK novo: baixa dentro do app e abre o
                                // instalador do Android. Nada de caçar arquivo.
                                Toast.makeText(MainActivity.this,
                                        "Baixando atualização…", Toast.LENGTH_LONG).show();
                                UpdateChecker.downloadApk(MainActivity.this, apkAssetUrl,
                                        new UpdateChecker.DownloadCallback() {
                                            public void onProgress(String m) {
                                                int pct = -1;
                                                java.util.regex.Matcher mm = java.util.regex.Pattern.compile("(\\d{1,3})%").matcher(m == null ? "" : m);
                                                if (mm.find()) pct = Integer.parseInt(mm.group(1));
                                                islandSet("atualizando", "Baixando atualização", pct, true);
                                            }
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
                                                islandSet("erro", "Atualização falhou", -1, true);
                                                runOnUiThread(() -> Toast.makeText(
                                                        MainActivity.this, m, Toast.LENGTH_LONG).show());
                                            }
                                        });
                            } else {
                                // Só código novo: o painel aplica pelo banner,
                                // dentro do app e com os dados preservados.
                                // O toque em "Agora" aqui JA e o consentimento:
                                // o script espera o painel carregar/logar (ate
                                // 60s, aparelho fraco demora), clica em Agora
                                // no banner e confirma o dialogo sozinho.
                                // Antes era um clique unico aos 4s: painel
                                // lento = clique no vazio = nada acontecia.
                                if (web != null) {
                                    web.loadUrl(prefs.getString("panel_url", DEFAULT_URL));
                                    String js = "(function(){var n=0;"
                                            + "var t=setInterval(function(){n++;"
                                            + "var yes=document.getElementById('confirmYes');"
                                            + "var dlg=document.getElementById('confirmDlg');"
                                            + "if(dlg&&dlg.open&&yes){yes.click();clearInterval(t);return}"
                                            + "var b=document.getElementById('updateNow');"
                                            + "var bar=document.getElementById('updateBar');"
                                            + "var app=document.getElementById('app');"
                                            + "var logged=app&&app.style.display!=='none';"
                                            + "if(b&&logged&&!b.disabled){"
                                            + "if(bar)bar.classList.add('show');b.click();}"
                                            + "if(n>120)clearInterval(t);"
                                            + "},500);})()";
                                    web.postDelayed(() -> web.evaluateJavascript(js, null), 1500);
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
