package br.morais.vps;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Log de inicializacao visivel NO APP (botao Log / tela de espera).
 * Antes, se o servidor nao subia, a tela mostrava so "Painel nao respondeu"
 * e o motivo ficava escondido na notificacao. Agora cada etapa e cada erro
 * vao para filesDir/boot.log + status atual em filesDir/boot-status.txt,
 * e a MainActivity mostra isso ao vivo.
 */
public final class BootLog {
    private BootLog() {}

    public static File logFile(Context ctx) { return new File(ctx.getFilesDir(), "boot.log"); }
    public static File statusFile(Context ctx) { return new File(ctx.getFilesDir(), "boot-status.txt"); }

    public static synchronized void status(Context ctx, String msg) {
        append(ctx, msg);
        try {
            java.nio.file.Files.write(statusFile(ctx).toPath(),
                    msg.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }

    public static synchronized void append(Context ctx, String msg) {
        try {
            File f = logFile(ctx);
            if (f.length() > 512_000) { // rotacao simples
                File old = new File(ctx.getFilesDir(), "boot.old.log");
                old.delete();
                f.renameTo(old);
            }
            String ts = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
            try (FileOutputStream out = new FileOutputStream(f, true)) {
                out.write((ts + " " + msg + "\n").getBytes(StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {}
    }

    public static String readStatus(Context ctx) {
        try {
            return new String(java.nio.file.Files.readAllBytes(statusFile(ctx).toPath()),
                    StandardCharsets.UTF_8).trim();
        } catch (Exception e) { return ""; }
    }

    /** Ultimas N linhas de um arquivo de log (para a tela de log). */
    public static String tail(File f, int lines) {
        try {
            byte[] all = java.nio.file.Files.readAllBytes(f.toPath());
            int start = Math.max(0, all.length - 64_000);
            String text = new String(all, start, all.length - start, StandardCharsets.UTF_8);
            String[] parts = text.split("\n");
            StringBuilder sb = new StringBuilder();
            for (int i = Math.max(0, parts.length - lines); i < parts.length; i++) {
                sb.append(parts[i]).append('\n');
            }
            return sb.toString().trim();
        } catch (Exception e) { return ""; }
    }
}
