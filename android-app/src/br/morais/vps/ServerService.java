package br.morais.vps;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.Map;

/**
 * Servidor da VPS rodando DENTRO do app: foreground service + wake lock,
 * processo Node (prefixo embutido, ver Bootstrap) executando server.js.
 * Sobe sozinho ao abrir o app; reinicia se cair; para pelo botao da notificacao.
 */
public class ServerService extends Service {
    public static final String ACTION_STOP = "br.morais.vps.STOP_SERVER";
    public static final String ACTION_RESTART = "br.morais.vps.RESTART_SERVER";
    private static final String TAG = "VpsServer";
    private static final String CHANNEL = "vps_morais_server";
    private static final int NOTIF_ID = 43;
    public static final int PORT = 8080;

    private volatile Process process;
    private volatile boolean stopping;
    private Thread worker;
    private PowerManager.WakeLock wakeLock;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopping = true;
            killProcess();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(NOTIF_ID, notification("Ligando o servidor da VPS..."));
        acquireWakeLock();
        if (ACTION_RESTART.equals(action)) {
            stopping = false;
            // Restart manual tambem e limpo: marcador faz o loop religar
            // na hora sem contar como queda.
            try {
                File mark = new File(Bootstrap.serverDir(this),
                        "data/.restart-requested");
                mark.getParentFile().mkdirs();
                java.nio.file.Files.write(mark.toPath(),
                        "manual\n".getBytes("UTF-8"));
            } catch (Exception ignored) {}
            killProcess(); // worker percebe a saida e sobe de novo
        }
        if (worker == null || !worker.isAlive()) {
            stopping = false;
            worker = new Thread(this::runLoop, "vps-server");
            worker.start();
        }
        return START_STICKY;
    }

    private void runLoop() {
        int failures = 0;
        boolean repairTried = false;
        while (!stopping) {
            try {
                BootLog.status(this, "Ligando a VPS (arquitetura "
                        + Bootstrap.arch(this) + ")...");
                Bootstrap.ensure(this, msg -> {
                    updateNotification(msg);
                    if (msg.contains("%")) BootLog.progress(this, msg);
                    else BootLog.status(this, msg);
                });
                try {
                    selfTestNode();
                } catch (Exception testFail) {
                    // Node invalido (arch errada/corrompido): repara UMA
                    // vez reextraindo o bootstrap certo; sem loop.
                    if (repairTried) throw testFail;
                    repairTried = true;
                    BootLog.status(this, "Ambiente invalido, reparando uma vez...");
                    Bootstrap.invalidateEnv(this);
                    Bootstrap.ensure(this, msg -> BootLog.status(this, msg));
                    selfTestNode();
                }
                BootLog.status(this, "Ambiente OK. Subindo o servidor...");
                startNode();
                updateNotification("VPS rodando neste aparelho — painel em localhost:" + PORT);
                BootLog.status(this, "Servidor subindo, painel em localhost:" + PORT);
                long startedAt = System.currentTimeMillis();
                int code = process.waitFor();
                long livedMs = System.currentTimeMillis() - startedAt;
                if (livedMs > 60000) failures = 0; // rodou bem: zera o contador
                // Restart pedido pelo painel (atualizacao aplicada): o
                // servidor marca data/.restart-requested e sai. Isso NAO
                // e queda: religa na hora, sem contador de falha, sem
                // mensagem de "caiu" e sem rollback.
                File restartMark = new File(Bootstrap.serverDir(this),
                        "data/.restart-requested");
                if (!stopping && restartMark.exists()) {
                    restartMark.delete();
                    failures = 0;
                    BootLog.status(this, "Reiniciando o servidor (atualizacao)...");
                    continue;
                }
                // Rollback automatico: atualizou pelo painel (pendingHealth)
                // e o servidor novo cai em loop -> restaura o backup de
                // codigo anterior. Dados/projetos/conexoes nao sao tocados.
                if (!stopping && code != 137 && livedMs < 30000 && failures >= 3 && rollbackIfPending()) {
                    failures = 0;
                    BootLog.status(this, "Atualizacao quebrou o servidor: codigo anterior restaurado (rollback). Religando...");
                    continue;
                }
                Log.w(TAG, "node saiu com codigo " + code);
                BootLog.status(this, "Servidor caiu (codigo " + code
                        + "). Veja o log do servidor abaixo; religando...");
                if (stopping) break;
                failures++;
                updateNotification("Servidor caiu (codigo " + code + "), religando...");
                Thread.sleep(Math.min(10000, 1000L * failures)); // volta rápido; teto 10s
            } catch (Exception e) {
                Log.e(TAG, "falha ao subir servidor", e);
                failures++;
                // Uma linha curta na tela; stack completo so na 1a falha.
                BootLog.status(this, "Erro ao ligar a VPS: " + shortMsg(e)
                        + " (tentativa " + failures + ", tentando de novo…)");
                if (failures == 1) {
                    java.io.StringWriter sw = new java.io.StringWriter();
                    e.printStackTrace(new java.io.PrintWriter(sw));
                    BootLog.append(this, sw.toString());
                }
                if (stopping) break;
                updateNotification("Erro ao ligar a VPS: " + shortMsg(e));
                try { Thread.sleep(Math.min(60000, 5000L * failures)); }
                catch (InterruptedException ie) { break; }
            }
        }
    }


    /** Restaura data/code-backups/<mais novo> sobre o codigo, se houver
     *  atualizacao pendente de saude. Retorna true se restaurou. */
    private boolean rollbackIfPending() {
        try {
            File vps = Bootstrap.serverDir(this);
            File state = new File(vps, "data/selfupdate.json");
            if (!state.isFile()) return false;
            String text = new String(java.nio.file.Files.readAllBytes(state.toPath()), "UTF-8");
            if (!text.contains("\"pendingHealth\": true")
                    && !text.contains("\"pendingHealth\":true")) return false;
            File base = new File(vps, "data/code-backups");
            File[] dirs = base.listFiles();
            if (dirs == null || dirs.length == 0) return false;
            // Mais novo de verdade = maior mtime. Ordenar pelo nome
            // errava quando dois backups caiam no mesmo segundo
            // (sufixo aleatorio) e restaurava a versao errada.
            java.util.Arrays.sort(dirs,
                    (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
            File backup = dirs[0];
            String[] entries = {"server.js", "services", "panel", "scripts",
                    "supabase", "tests", "install.sh", "vps.sh",
                    "supabase-public.json"};
            for (String e : entries) {
                File src = new File(backup, e);
                if (!src.exists()) continue;
                File dest = new File(vps, e);
                Bootstrap.deleteTree(dest);
                copyTree(src, dest);
            }
            // Carimbos voltam junto: sem isso o check achava que ainda
            // estava no commit novo e nunca oferecia atualizar de novo.
            try {
                File meta = new File(backup, ".backup.json");
                String metaText = meta.isFile() ? new String(
                        java.nio.file.Files.readAllBytes(meta.toPath()), "UTF-8") : "";
                java.util.regex.Matcher m = java.util.regex.Pattern
                        .compile("\"commit\"\\s*:\\s*\"([0-9a-f]{40})\"").matcher(metaText);
                if (m.find()) {
                    java.nio.file.Files.write(new File(vps, ".code-commit").toPath(),
                            (m.group(1) + "\n").getBytes("UTF-8"));
                    java.nio.file.Files.write(new File(vps, ".code-version").toPath(),
                            ("panel:" + m.group(1).substring(0, 12) + "\n").getBytes("UTF-8"));
                }
            } catch (Exception ignored) {}
            java.nio.file.Files.write(state.toPath(),
                    text.replace("\"pendingHealth\": true", "\"pendingHealth\": false")
                        .replace("\"pendingHealth\":true", "\"pendingHealth\":false")
                        .getBytes("UTF-8"));
            Bootstrap.deleteTree(backup);
            Log.w(TAG, "rollback automatico aplicado de " + backup.getName());
            return true;
        } catch (Exception e) {
            Log.e(TAG, "rollback automatico falhou", e);
            return false;
        }
    }

    private static void copyTree(File src, File dest) throws java.io.IOException {
        if (src.isDirectory()) {
            dest.mkdirs();
            File[] kids = src.listFiles();
            if (kids != null) for (File k : kids) copyTree(k, new File(dest, k.getName()));
        } else {
            dest.getParentFile().mkdirs();
            java.nio.file.Files.copy(src.toPath(), dest.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void applyEnv(ProcessBuilder pb) {
        File usr = Bootstrap.prefix(this);
        File home = Bootstrap.home(this);
        Map<String, String> env = pb.environment();
        String prefix = usr.getAbsolutePath();
        env.put("PREFIX", prefix);
        env.put("HOME", home.getAbsolutePath());
        env.put("TMPDIR", new File(getFilesDir(), "tmp").getAbsolutePath());
        env.put("PATH", prefix + "/bin:/system/bin:/system/xbin");
        env.put("LD_LIBRARY_PATH", prefix + "/lib");
        env.put("PORT", String.valueOf(PORT));
        env.put("SHELL", prefix + "/bin/bash");
        env.put("TERM", "xterm-256color");
        env.put("LANG", "pt_BR.UTF-8");
        // Binarios do repositorio Termux trazem o prefixo /data/data/com.termux
        // gravado (OpenSSL, git, python, curl...). Sem estas variaveis o Node
        // sobe no autoteste mas cai (codigo 13) ao usar crypto/TLS:
        // "OpenSSL configuration error: fopen(/data/data/com.termux/.../openssl.cnf)
        // Permission denied". Tudo aponta para o NOSSO prefixo; os filhos do
        // servidor (terminal, projetos, git) herdam via process.env.
        env.put("OPENSSL_CONF", prefix + "/etc/tls/openssl.cnf");
        env.put("OPENSSL_MODULES", prefix + "/lib/ossl-modules");
        env.put("SSL_CERT_FILE", prefix + "/etc/tls/cert.pem");
        env.put("SSL_CERT_DIR", prefix + "/etc/tls/certs");
        env.put("NODE_EXTRA_CA_CERTS", prefix + "/etc/tls/cert.pem");
        env.put("CURL_CA_BUNDLE", prefix + "/etc/tls/cert.pem");
        env.put("REQUESTS_CA_BUNDLE", prefix + "/etc/tls/cert.pem");
        env.put("GIT_SSL_CAINFO", prefix + "/etc/tls/cert.pem");
        env.put("GIT_EXEC_PATH", prefix + "/libexec/git-core");
        env.put("GIT_TEMPLATE_DIR", prefix + "/share/git-core/templates");
        env.put("GIT_CONFIG_SYSTEM", prefix + "/etc/gitconfig");
        env.put("GIT_CONFIG_GLOBAL", home.getAbsolutePath() + "/.gitconfig");
        env.put("PYTHONHOME", prefix);
        env.put("TERMINFO", prefix + "/share/terminfo");
        env.put("npm_config_prefix", prefix);
        env.put("npm_config_cache", home.getAbsolutePath() + "/.npm");
        env.put("XDG_CONFIG_HOME", home.getAbsolutePath() + "/.config");
        env.put("XDG_CACHE_HOME", home.getAbsolutePath() + "/.cache");
        env.put("XDG_DATA_HOME", home.getAbsolutePath() + "/.local/share");
        env.put("DEBIAN_FRONTEND", "noninteractive");
        env.put("TERMUX_APP_PACKAGE_MANAGER", "apt");
        env.put("PIP_BREAK_SYSTEM_PACKAGES", "1");
        env.put("VPS_APK", "1");
        env.put("UV_THREADPOOL_SIZE", "2");
    }

    /**
     * Autoteste antes de subir: se o Node nao executa neste aparelho
     * (arquitetura errada, biblioteca faltando, exec bloqueado), o erro
     * exato aparece na tela de log em vez de "Painel nao respondeu".
     */
    private void selfTestNode() throws Exception {
        File node = new File(Bootstrap.prefix(this), "bin/node");
        // --version sozinho nao carrega o OpenSSL: o servidor caia depois,
        // no primeiro crypto/TLS. O autoteste exercita crypto + https.
        ProcessBuilder pb = new ProcessBuilder(node.getAbsolutePath(), "-e",
                "const c=require('crypto');"
                + "c.createHash('sha256').update('morais').digest('hex');"
                + "require('https');require('node:sqlite');"
                + "console.log(process.version+' crypto-ok')");
        pb.redirectErrorStream(true);
        applyEnv(pb);
        Process p = pb.start();
        StringBuilder out = new StringBuilder();
        Thread reader = new Thread(() -> {
            try (InputStream in = p.getInputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    synchronized (out) { out.append(new String(buf, 0, n, "UTF-8")); }
                }
            } catch (Exception ignored) {}
        });
        reader.start();
        if (!p.waitFor(20, java.util.concurrent.TimeUnit.SECONDS)) {
            p.destroyForcibly();
            throw new java.io.IOException("node --version travou (20s sem responder)");
        }
        reader.join(2000);
        String text;
        synchronized (out) { text = out.toString().trim(); }
        if (p.exitValue() != 0) {
            throw new java.io.IOException("Node nao executou (codigo "
                    + p.exitValue() + "): " + text);
        }
        BootLog.append(this, "Autoteste OK: node " + text);
    }

    private static String shortMsg(Exception e) {
        String m = e.getMessage() == null ? e.toString() : e.getMessage();
        m = m.replaceAll("\\s+", " ").trim();
        return m.length() > 160 ? m.substring(0, 160) + "…" : m;
    }

    private void startNode() throws Exception {
        File usr = Bootstrap.prefix(this);
        File home = Bootstrap.home(this);
        File vps = Bootstrap.serverDir(this);
        File logDir = new File(vps, "logs");
        logDir.mkdirs();
        File log = new File(logDir, "apk-server.log");

        ProcessBuilder pb = new ProcessBuilder(
                new File(usr, "bin/node").getAbsolutePath(),
                "--max-old-space-size=256",
                new File(vps, "server.js").getAbsolutePath());
        pb.directory(vps);
        pb.redirectErrorStream(true);
        applyEnv(pb);
        process = pb.start();

        // Log do servidor em arquivo (Config > ver no painel/arquivos).
        Thread logger = new Thread(() -> {
            FileOutputStream out = null;
            try (InputStream in = process.getInputStream()) {
                out = new FileOutputStream(log, true);
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                    if (log.length() > 2_000_000) { /* rotacao simples, sem parar o log */
                        out.close();
                        new File(logDir, "apk-server.old.log").delete();
                        log.renameTo(new File(logDir, "apk-server.old.log"));
                        out = new FileOutputStream(log, true);
                    }
                }
            } catch (Exception ignored) {
            } finally {
                try { if (out != null) out.close(); } catch (Exception ignored) {}
            }
        }, "vps-log");
        logger.setDaemon(true);
        logger.start();
        Log.i(TAG, "node iniciado, painel localhost:" + PORT);
    }

    private void killProcess() {
        Process p = process;
        if (p != null) {
            p.destroy();
            new Thread(() -> {
                try { Thread.sleep(3000); } catch (InterruptedException ignored) {}
                if (p.isAlive()) p.destroyForcibly();
            }).start();
        }
    }

    private void acquireWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "morais:vps-server");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
    }

    private Notification notification(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(new NotificationChannel(
                    CHANNEL, "Servidor VPS MORAIS", NotificationManager.IMPORTANCE_LOW));
        }
        Intent open = new Intent(this, MainActivity.class);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, ServerService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent restart = new Intent(this, ServerService.class).setAction(ACTION_RESTART);
        PendingIntent restartPi = PendingIntent.getService(this, 2, restart,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        return b.setContentTitle("VPS Android v1.1.1")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentIntent(openPi)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "Reiniciar", restartPi).build())
                .addAction(new Notification.Action.Builder(null, "Parar", stopPi).build())
                .build();
    }

    private void updateNotification(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.notify(NOTIF_ID, notification(text));
    }

    @Override
    public void onDestroy() {
        stopping = true;
        killProcess();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
