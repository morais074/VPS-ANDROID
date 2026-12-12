package br.morais.vps;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Checa atualizacao no GitHub (morais074/VPS-ANDROID):
 * 1) releases/latest -> se a tag for maior que a versao instalada, oferece o APK da release.
 * 2) commits/main    -> se o SHA mudou desde a ultima checagem, avisa que ha codigo novo.
 * Sem release publicada, o botao "Agora" abre a pagina de releases/commits.
 */
public final class UpdateChecker {
    public static final String REPO = "morais074/VPS-ANDROID";
    private static final String API = "https://api.github.com/repos/" + REPO;
    public static final String RELEASES_URL = "https://github.com/" + REPO + "/releases";

    public interface Callback {
        void onUpdate(String title, String message, String downloadUrl, String seenKey);
        void onUpToDate(String message);
        void onError(String message);
    }

    private UpdateChecker() {}

    public static void check(Context ctx, boolean manual, Callback cb) {
        new Thread(() -> {
            try {
                SharedPreferences prefs = ctx.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE);
                String installed = ctx.getPackageManager()
                        .getPackageInfo(ctx.getPackageName(), 0).versionName;

                // 1) Release mais recente (pode nao existir ainda -> 404, segue p/ commit)
                try {
                    JSONObject rel = getJson(API + "/releases/latest");
                    String tag = rel.optString("tag_name", "").replaceFirst("^[vV]", "");
                    if (!tag.isEmpty() && isNewer(tag, installed)) {
                        String url = rel.optString("html_url", RELEASES_URL);
                        JSONArray assets = rel.optJSONArray("assets");
                        if (assets != null) {
                            for (int i = 0; i < assets.length(); i++) {
                                JSONObject a = assets.getJSONObject(i);
                                if (a.optString("name").toLowerCase().endsWith(".apk")) {
                                    url = a.optString("browser_download_url", url);
                                    break;
                                }
                            }
                        }
                        String key = "release:" + tag;
                        if (manual || !key.equals(prefs.getString("dismissed_update", ""))) {
                            cb.onUpdate("Nova Atualização Disponível",
                                    "Versão " + tag + " disponível (instalada: " + installed + ").\n\nDeseja atualizar?",
                                    url, key);
                            return;
                        }
                    }
                } catch (Exception ignored) { /* sem release: checa commit */ }

                // 2) Ultimo commit da main
                JSONObject commit = getJson(API + "/commits/main");
                String sha = commit.optString("sha", "");
                String shortSha = sha.length() > 7 ? sha.substring(0, 7) : sha;
                String msg = "";
                JSONObject c = commit.optJSONObject("commit");
                if (c != null) msg = c.optString("message", "").split("\n")[0];
                String known = prefs.getString("last_known_sha", "");
                if (known.isEmpty()) {
                    // Primeira checagem: grava a base sem alarmar.
                    prefs.edit().putString("last_known_sha", sha).apply();
                    if (manual) cb.onUpToDate("Você já está na versão mais recente (" + installed + ", commit " + shortSha + ").");
                    return;
                }
                if (!sha.equals(known)) {
                    String key = "commit:" + sha;
                    if (manual || !key.equals(prefs.getString("dismissed_update", ""))) {
                        cb.onUpdate("Nova Atualização Disponível",
                                "Novo código no GitHub (commit " + shortSha + ")"
                                        + (msg.isEmpty() ? "" : ":\n" + msg)
                                        + "\n\nDeseja atualizar? \"Agora\" abre a página de download; o servidor no Termux atualiza pelo painel/VPS.",
                                RELEASES_URL, key);
                        return;
                    }
                }
                if (manual) cb.onUpToDate("Você já está na versão mais recente (" + installed + ", commit " + shortSha + ").");
            } catch (Exception e) {
                if (manual) cb.onError("Não consegui checar atualização: " + e.getMessage());
            }
        }, "update-check").start();
    }

    private static JSONObject getJson(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(8000);
        conn.setRequestProperty("Accept", "application/vnd.github+json");
        conn.setRequestProperty("User-Agent", "VPS-MORAIS-Android");
        int code = conn.getResponseCode();
        if (code != 200) throw new Exception("GitHub respondeu HTTP " + code);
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
