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
            killProcess(); // worker percebe a queda e sobe de novo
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
        while (!stopping) {
            try {
                Bootstrap.ensure(this, msg -> updateNotification(msg));
                startNode();
                updateNotification("VPS rodando neste aparelho — painel em localhost:" + PORT);
                int code = process.waitFor();
                Log.w(TAG, "node saiu com codigo " + code);
                if (stopping) break;
                failures++;
                updateNotification("Servidor caiu (codigo " + code + "), religando...");
                Thread.sleep(Math.min(30000, 2000L * failures));
            } catch (Exception e) {
                Log.e(TAG, "falha ao subir servidor", e);
                if (stopping) break;
                failures++;
                updateNotification("Erro ao ligar a VPS: " + e.getMessage());
                try { Thread.sleep(Math.min(30000, 3000L * failures)); }
                catch (InterruptedException ie) { break; }
            }
        }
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
                new File(vps, "server.js").getAbsolutePath());
        pb.directory(vps);
        pb.redirectErrorStream(true);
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
        env.put("SSL_CERT_FILE", prefix + "/etc/tls/cert.pem");
        env.put("CURL_CA_BUNDLE", prefix + "/etc/tls/cert.pem");
        env.put("GIT_EXEC_PATH", prefix + "/libexec/git-core");
        env.put("GIT_TEMPLATE_DIR", prefix + "/share/git-core/templates");
        env.put("PYTHONHOME", prefix);
        env.put("VPS_APK", "1");
        process = pb.start();

        // Log do servidor em arquivo (Config > ver no painel/arquivos).
        Thread logger = new Thread(() -> {
            try (InputStream in = process.getInputStream();
                 FileOutputStream out = new FileOutputStream(log, true)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                    if (log.length() > 2_000_000) { /* rotacao simples */
                        out.close();
                        new File(logDir, "apk-server.old.log").delete();
                        log.renameTo(new File(logDir, "apk-server.old.log"));
                        return;
                    }
                }
            } catch (Exception ignored) {}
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
        return b.setContentTitle("VPS MORAIS")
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
