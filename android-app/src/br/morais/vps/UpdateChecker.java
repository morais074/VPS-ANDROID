package br.morais.vps;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * Atualização dentro do app, sem reinstalar manualmente:
 * 1) Release nova no GitHub com APK da arquitetura -> "Agora" baixa o APK
 *    aqui dentro e abre o instalador do Android (1 toque de confirmação).
 * 2) Só código novo (commit) -> "Agora" manda o painel aplicar pelo
 *    banner (tarball do GitHub, dados preservados).
 * O repositório é PRIVADO: usa o token já conectado no painel
 * (filesDir/vps/data/github.json). Sem token, erro honesto.
 */
public final class UpdateChecker {
    public static final String REPO = "morais074/VPS-ANDROID";
    private static final String API = "https://api.github.com/repos/" + REPO;

    public interface Callback {
        /** apkAssetUrl != null: baixar e instalar APK. Senão: código pelo painel. */
        void onUpdate(String title, String message, String apkAssetUrl, String seenKey);
        void onUpToDate(String message);
        void onError(String message);
    }
    public interface DownloadCallback {
        void onProgress(String message);
        void onDone(File apk);
        void onError(String message);
    }

    private UpdateChecker() {}

    static String githubToken(Context ctx) {
        try {
            File f = new File(Bootstrap.serverDir(ctx), "data/github.json");
            JSONObject j = new JSONObject(new String(
                    Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
            String t = j.optString("token", "");
            return t.isEmpty() ? null : t;
        } catch (Exception e) { return null; }
    }

    public static void check(Context ctx, boolean manual, Callback cb) {
        new Thread(() -> {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
                String installed = ctx.getPackageManager()
                        .getPackageInfo(ctx.getPackageName(), 0).versionName;
                String token = githubToken(ctx);
                String arch = Bootstrap.arch(ctx);

                // 1) Release mais recente com APK desta arquitetura
                try {
                    JSONObject rel = getJson(API + "/releases/latest", token);
                    String tag = rel.optString("tag_name", "").replaceFirst("^[vV]", "");
                    if (!tag.isEmpty() && isNewer(tag, installed)) {
                        String assetUrl = null;
                        String universalUrl = null;
                        JSONArray assets = rel.optJSONArray("assets");
                        if (assets != null) {
                            for (int i = 0; i < assets.length(); i++) {
                                JSONObject a = assets.getJSONObject(i);
                                String name = a.optString("name").toLowerCase();
                                if (!name.endsWith(".apk")) continue;
                                // URL da API (autenticada) p/ repo privado.
                                if (arch != null && matchesArch(name, arch)) {
                                    assetUrl = a.optString("url", "");
                                    break;
                                }
                                // Reserva: APK universal ou sem arquitetura no
                                // nome (release com um APK só também atualiza).
                                if (name.contains("universal")
                                        || (!name.contains("aarch64") && !name.contains("arm64")
                                            && !name.contains("arm32") && !name.contains("armv7")
                                            && !name.contains("x86"))) {
                                    universalUrl = a.optString("url", "");
                                }
                            }
                        }
                        if (assetUrl == null) assetUrl = universalUrl;
                        String key = "release:" + tag;
                        if (assetUrl != null && !assetUrl.isEmpty()
                                && (manual || !key.equals(prefs.getString("dismissed_update", "")))) {
                            String body = rel.optString("body", "").trim();
                            cb.onUpdate("Nova Atualização Disponível",
                                    (body.isEmpty() ? "" : "Corrigido nesta versão:\n" + body + "\n\n")
                                            + "Versão " + tag + " do app disponível (instalada: " + installed
                                            + ").\n\nDeseja atualizar? O app baixa e abre o instalador; "
                                            + "seus dados, projetos e conexões ficam.",
                                    assetUrl, key);
                            return;
                        }
                    }
                } catch (Exception ignored) { /* sem release: checa commit */ }

                // 2) Código novo na main: quem aplica é o painel (tarball).
                JSONObject commit = getJson(API + "/commits/main", token);
                String sha = commit.optString("sha", "");
                String shortSha = sha.length() > 7 ? sha.substring(0, 7) : sha;
                String msg = "";
                JSONObject c = commit.optJSONObject("commit");
                if (c != null) msg = c.optString("message", "").split("\n")[0];
                // Commit já aplicado pelo painel não alarma de novo.
                String applied = appliedCommit(ctx);
                if (sha.equals(applied)) {
                    if (manual) cb.onUpToDate("Você já está na versão mais recente (" + installed + ").");
                    return;
                }
                // Commit da main != commit aplicado = atualizacao pronta.
                // (Antes comparava com last_known_sha e um check manual
                // depois de falhar dizia "ja esta atualizado" sem estar.)
                // Quem cala o alerta: aplicar ou tocar "Depois".
                {
                    String key = "commit:" + sha;
                    if (manual || !key.equals(prefs.getString("dismissed_update", ""))) {
                        cb.onUpdate("Nova Atualização Disponível",
                                (msg.isEmpty() ? "Uma nova versão está pronta."
                                        : "Corrigido nesta versão: " + msg)
                                        + "\n\nDeseja atualizar? Atualiza dentro do app, "
                                        + "sem reinstalar e sem perder dados.",
                                null, key);
                        return;
                    }
                }
                if (manual) cb.onUpToDate("Você já está na versão mais recente (" + installed + ").");
            } catch (Exception e) {
                if (manual) cb.onError("Não consegui checar atualização: " + friendly(e));
            }
        }, "update-check").start();
    }

    private static String appliedCommit(Context ctx) {
        try {
            File f = new File(Bootstrap.serverDir(ctx), ".code-commit");
            String s = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8).trim();
            if (s.matches("[0-9a-f]{40}")) return s;
        } catch (Exception ignored) { /* tenta o registro do atualizador */ }
        try {
            // Mesmo registro que o servidor usa (data/selfupdate.json):
            // ponte e tarball gravam aqui; sem ler, o app realarmava
            // "código novo" para um commit já aplicado.
            File f = new File(Bootstrap.serverDir(ctx), "data/selfupdate.json");
            JSONObject j = new JSONObject(new String(
                    Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
            String s = j.optString("commit", "").trim();
            return s.matches("[0-9a-f]{40}") ? s : null;
        } catch (Exception e) { return null; }
    }

    private static String friendly(Exception e) {
        String m = String.valueOf(e.getMessage());
        if (m.contains("HTTP 404") || m.contains("HTTP 401") || m.contains("HTTP 403")) {
            return "servidor de atualizações indisponível no momento. Tente de novo mais tarde.";
        }
        return "sem conexão com o servidor de atualizações. Verifique a internet e tente de novo.";
    }

    /** Baixa o APK da release (autenticado) p/ cacheDir/updates. */
    public static void downloadApk(Context ctx, String assetApiUrl, DownloadCallback cb) {
        new Thread(() -> {
            try {
                cb.onProgress("Baixando atualização…");
                HttpURLConnection conn = open(assetApiUrl, githubToken(ctx));
                conn.setRequestProperty("Accept", "application/octet-stream");
                conn.setInstanceFollowRedirects(true);
                int code = conn.getResponseCode();
                if (code != 200) throw new Exception("HTTP " + code);
                File dir = new File(ctx.getCacheDir(), "updates");
                dir.mkdirs();
                String arch = Bootstrap.arch(ctx);
                File out = new File(dir, "morais-vps-" + (arch == null ? "update" : arch) + ".apk");
                long total = 0;
                long length = conn.getContentLengthLong();
                int lastPercent = -1;
                byte[] head = new byte[2];
                try (InputStream in = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(out)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        if (total == 0 && n >= 2) { head[0] = buf[0]; head[1] = buf[1]; }
                        fos.write(buf, 0, n);
                        total += n;
                        if (length > 0) {
                            int percent = (int) (total * 100 / length);
                            if (percent != lastPercent && percent % 10 == 0) {
                                lastPercent = percent;
                                cb.onProgress("Baixando atualização… " + percent + "%");
                            }
                        }
                        if (total > 300L * 1024 * 1024) throw new Exception("APK grande demais");
                    }
                } finally { conn.disconnect(); }
                // APK é ZIP: magic PK + tamanho mínimo. Assinatura quem
                // confere é o instalador do Android (mesma chave ou recusa).
                if (total < 1024 * 1024 || head[0] != 'P' || head[1] != 'K') {
                    out.delete();
                    throw new Exception("download não parece um APK válido (" + total + " bytes)");
                }
                cb.onDone(out);
            } catch (Exception e) {
                cb.onError("Falha ao baixar atualização: " + friendly(e));
            }
        }, "update-download").start();
    }

    private static HttpURLConnection open(String url, String token) throws Exception {
        return open(url, token, "Bearer ");
    }

    private static HttpURLConnection open(String url, String token, String scheme) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(120000);
        conn.setRequestProperty("Accept", "application/vnd.github+json");
        conn.setRequestProperty("X-GitHub-Api-Version", "2022-11-28");
        conn.setRequestProperty("User-Agent", "VPS-MORAIS-Android");
        if (token != null) conn.setRequestProperty("Authorization", scheme + token);
        return conn;
    }

    private static JSONObject getJson(String url, String token) throws Exception {
        HttpURLConnection conn = open(url, token);
        int code = conn.getResponseCode();
        // Token clássico às vezes volta 403 com Bearer: tenta o esquema
        // "token" antes de desistir (era o 403 visto no aparelho).
        if ((code == 401 || code == 403) && token != null) {
            conn.disconnect();
            conn = open(url, token, "token ");
            code = conn.getResponseCode();
        }
        if (code != 200) { conn.disconnect(); throw new Exception("HTTP " + code); }
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
        } finally {
            conn.disconnect();
        }
        return new JSONObject(sb.toString());
    }

    // Nomes claros dos APKs: arm64, arm32, x86_64, x86 (legados aarch64/armv7).
    static boolean matchesArch(String name, String arch) {
        switch (arch) {
            case "aarch64": return name.contains("arm64") || name.contains("aarch64");
            case "arm": return name.contains("arm32") || name.contains("armv7");
            case "x86_64": return name.contains("x86_64");
            case "i686": return name.contains("-x86.") || name.contains("-x86-") || name.contains("i686");
            default: return name.contains(arch);
        }
    }

    static boolean isNewer(String candidate, String installed) {
        String[] a = candidate.split("[^0-9]+");
        String[] b = installed.split("[^0-9]+");
        for (int i = 0; i < Math.max(a.length, b.length); i++) {
            int x = i < a.length && !a[i].isEmpty() ? Integer.parseInt(a[i]) : 0;
            int y = i < b.length && !b[i].isEmpty() ? Integer.parseInt(b[i]) : 0;
            if (x != y) return x > y;
        }
        return false;
    }
}
