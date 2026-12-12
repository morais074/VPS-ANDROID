package br.morais.vps;

import android.content.Context;
import android.os.Build;
import android.system.Os;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPInputStream;

/**
 * Ambiente estilo Termux DENTRO do app (sem baixar Termux):
 * assets/bootstrap-<arch>.tar.gz = prefixo com Node, git, python, bash e
 * ferramentas (pacotes do repositorio Termux, licencas em assets/LICENSES.txt),
 * extraido na primeira abertura para filesDir/usr.
 * assets/vps-server.tar.gz = codigo do servidor (server.js, services, panel,
 * scripts), extraido para filesDir/vps SEM apagar data/projects/.vps.
 *
 * targetSdk 28 e proposital: Android 10+ proibe executar binario em pasta
 * gravavel do app quando targetSdk >= 29 (regra W^X). Com 28 o prefixo
 * extraido executa igual ao Termux. Preco: fora da Play Store (sideload).
 */
public final class Bootstrap {
    private static final String TAG = "VpsBootstrap";
    public static final String BOOTSTRAP_VERSION = "2026.12.12-4";
    public static final String TERMUX_PREFIX = "/data/data/com.termux/files/usr";

    public interface Progress { void onProgress(String msg); }

    private Bootstrap() {}

    /**
     * Arquitetura = a do bootstrap que VEIO NESTE APK, nao a ordem de
     * Build.SUPPORTED_ABIS. Emulador x86_64 (MSI/BlueStacks) lista arm64-v8a
     * por compatibilidade/traducao; escolher pela ABI fazia o APK x86_64
     * procurar bootstrap-aarch64.tar.gz, nao achar e nunca subir o painel.
     */
    public static String arch(Context ctx) {
        for (String candidate : new String[]{"x86_64", "aarch64"}) {
            try (InputStream in = ctx.getAssets().open("bootstrap-" + candidate + ".tar.gz")) {
                return candidate;
            } catch (Exception ignored) {}
        }
        for (String abi : Build.SUPPORTED_ABIS) {
            if (abi.contains("x86_64")) return "x86_64";
            if (abi.contains("arm64")) return "aarch64";
        }
        return null;
    }

    public static File prefix(Context ctx) { return new File(ctx.getFilesDir(), "usr"); }
    public static File home(Context ctx) { return new File(ctx.getFilesDir(), "home"); }
    public static File serverDir(Context ctx) { return new File(ctx.getFilesDir(), "vps"); }

    public static synchronized void ensure(Context ctx, Progress progress) throws IOException {
        String arch = arch(ctx);
        if (arch == null) throw new IOException("Arquitetura nao suportada: "
                + java.util.Arrays.toString(Build.SUPPORTED_ABIS));
        File usr = prefix(ctx);
        File marker = new File(usr, ".bootstrap-version");
        String installed = readSmall(marker);
        if (!BOOTSTRAP_VERSION.equals(installed) || !new File(usr, "bin/node").exists()) {
            progress.onProgress("Preparando o ambiente da VPS (primeira vez, pode levar 1 minuto)...");
            File tmp = new File(ctx.getFilesDir(), "usr.tmp");
            deleteTree(tmp);
            tmp.mkdirs();
            try {
                extractTarGz(ctx.getAssets().open("bootstrap-" + arch + ".tar.gz"), tmp,
                        progress, usr.getAbsolutePath());
            } catch (java.io.FileNotFoundException e) {
                throw new IOException("APK de arquitetura errada para este aparelho (" + arch
                        + "). Instale o morais-vps-" + arch + ".apk");
            }
            fixTextConfigs(tmp, usr.getAbsolutePath());
            deleteTree(usr);
            if (!tmp.renameTo(usr)) throw new IOException("Nao consegui mover o ambiente extraido");
            writeSmall(marker, BOOTSTRAP_VERSION);
            File node = new File(usr, "bin/node");
            if (!node.exists()) throw new IOException(
                    "Ambiente extraido mas bin/node nao existe (arquitetura " + arch + ")");
            node.setExecutable(true, false);
            for (String b : new String[]{"bin/bash", "bin/python3", "bin/git", "bin/sh"}) {
                File f = new File(usr, b);
                if (f.exists()) f.setExecutable(true, false);
            }
            Log.i(TAG, "bootstrap " + arch + " instalado");
        }
        home(ctx).mkdirs();
        new File(ctx.getFilesDir(), "tmp").mkdirs();
        ensureRuntimeFiles(usr);

        // Codigo do servidor: sempre sincroniza com o APK, preservando dados.
        File vps = serverDir(ctx);
        String codeVersion = readSmall(new File(vps, ".code-version"));
        String apkVersion = apkVersion(ctx);
        // Codigo atualizado DENTRO do app pelo painel (banner Agora):
        // .code-version = "panel:<sha>". Reextrair o vps-server.tar.gz do
        // APK reverteria a atualizacao a cada restart — nunca fazer isso.
        // O painel confere o GitHub no boot e atualiza o codigo sozinho.
        boolean panelUpdated = codeVersion.startsWith("panel:")
                && new File(vps, "server.js").exists();
        if (!panelUpdated && (!apkVersion.equals(codeVersion) || !new File(vps, "server.js").exists())) {
            progress.onProgress("Atualizando o servidor da VPS...");
            vps.mkdirs();
            extractTarGz(ctx.getAssets().open("vps-server.tar.gz"), vps, null, null);
            writeSmall(new File(vps, ".code-version"), apkVersion);
            Log.i(TAG, "servidor sincronizado " + apkVersion);
        }
        for (String d : new String[]{"data", "projects", "logs", ".vps"}) {
            new File(vps, d).mkdirs();
        }
    }

    private static String apkVersion(Context ctx) {
        try {
            return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName
                    + "-" + ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionCode;
        } catch (Exception e) { return "dev"; }
    }

    /**
     * Arquivos de texto do prefixo trazem /data/data/com.termux gravado:
     * shebang dos scripts em bin/, etc/profile, etc/bash.bashrc,
     * etc/ssh/ssh_config (Include), etc. Aponta tudo para o nosso prefixo.
     * So texto pequeno sem NUL; binario nunca e tocado.
     */
    private static void fixTextConfigs(File usrTmp, String finalPrefix) {
        fixTextTree(new File(usrTmp, "bin"), finalPrefix, false);
        fixTextTree(new File(usrTmp, "etc"), finalPrefix, true);
        fixTextTree(new File(usrTmp, "libexec"), finalPrefix, false);
        // bin/npm e bin/npx sao symlinks para lib/node_modules/npm/bin/*.js,
        // cujo shebang aponta para o Termux: spawn('npm') dava ENOENT e,
        // sem handler de erro, derrubava o painel (2026-12-12).
        fixTextTree(new File(usrTmp, "lib/node_modules/npm/bin"), finalPrefix, false);
        fixTextTree(new File(usrTmp, "lib/node_modules/corepack/dist"), finalPrefix, false);
    }

    private static void fixTextTree(File dir, String finalPrefix, boolean recursive) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            try {
                if (f.isDirectory()) {
                    if (recursive && !isSymlink(f)) fixTextTree(f, finalPrefix, true);
                    continue;
                }
                if (!f.isFile() || isSymlink(f) || f.length() > 2_000_000) continue;
                byte[] bytes = java.nio.file.Files.readAllBytes(f.toPath());
                for (byte b : bytes) if (b == 0) { bytes = null; break; }
                if (bytes == null) continue;
                String text = new String(bytes, StandardCharsets.UTF_8);
                if (!text.contains(TERMUX_PREFIX)) continue;
                boolean exec = f.canExecute();
                text = text.replace(TERMUX_PREFIX, finalPrefix);
                java.nio.file.Files.write(f.toPath(), text.getBytes(StandardCharsets.UTF_8));
                if (exec) f.setExecutable(true, false);
            } catch (Exception ignored) {}
        }
    }

    /**
     * Arquivos que as variaveis de ambiente do ServerService apontam:
     * garante que existam mesmo se um bootstrap futuro vier sem eles.
     * openssl.cnf/cert.pem ja vem no bootstrap; isto e rede de seguranca.
     */
    private static void ensureRuntimeFiles(File usr) {
        try {
            File tls = new File(usr, "etc/tls");
            new File(tls, "certs").mkdirs(); // SSL_CERT_DIR
            File cnf = new File(tls, "openssl.cnf");
            if (!cnf.exists()) {
                tls.mkdirs();
                java.nio.file.Files.write(cnf.toPath(), (
                        "openssl_conf = openssl_init\n"
                        + "[openssl_init]\nproviders = provider_sect\n"
                        + "[provider_sect]\ndefault = default_sect\n"
                        + "[default_sect]\nactivate = 1\n")
                        .getBytes(StandardCharsets.UTF_8));
            }
            File gitconfig = new File(usr, "etc/gitconfig");
            if (!gitconfig.exists()) {
                gitconfig.getParentFile().mkdirs();
                java.nio.file.Files.write(gitconfig.toPath(), new byte[0]);
            }
        } catch (Exception e) {
            Log.w(TAG, "ensureRuntimeFiles: " + e);
        }
    }

    // ---------- tar.gz (ustar) minimo, com symlink/hardlink ----------
    static void extractTarGz(InputStream raw, File dest, Progress progress,
                             String finalPrefix) throws IOException {
        int entries = 0;
        dest.mkdirs();
        String destPath = dest.getCanonicalPath();
        try (InputStream in = new BufferedInputStream(new GZIPInputStream(raw), 65536)) {
            byte[] header = new byte[512];
            String longName = null;
            while (readFully(in, header) == 512) {
                if (isZero(header)) break;
                String name = str(header, 0, 100);
                String prefix = str(header, 345, 155);
                if (!prefix.isEmpty()) name = prefix + "/" + name;
                long size = octal(header, 124, 12);
                int mode = (int) octal(header, 100, 8);
                char type = (char) header[156];
                String link = str(header, 157, 100);
                if (type == 'L') { // GNU longname
                    byte[] b = readBytes(in, size);
                    longName = new String(b, StandardCharsets.UTF_8).trim();
                    skipPad(in, size);
                    continue;
                }
                if (longName != null) { name = longName; longName = null; }
                entries++;
                if (progress != null && entries % 1000 == 0) {
                    progress.onProgress("Preparando o ambiente da VPS... "
                            + entries + " arquivos extraidos");
                }
                if (type == 'x' || type == 'g') { skipFully(in, size); skipPad(in, size); continue; }
                File out = new File(dest, name);
                if (!out.getCanonicalPath().startsWith(destPath)) {
                    skipFully(in, size); skipPad(in, size); continue; // path traversal: pula
                }
                switch (type) {
                    case '5':
                        out.mkdirs();
                        break;
                    case '2': // symlink
                        out.getParentFile().mkdirs();
                        deleteQuiet(out);
                        String target = link;
                        if (finalPrefix != null && target.startsWith(TERMUX_PREFIX)) {
                            target = finalPrefix + target.substring(TERMUX_PREFIX.length());
                        }
                        try { Os.symlink(target, out.getAbsolutePath()); } catch (Exception e) {
                            Log.w(TAG, "symlink falhou " + name + " -> " + link);
                        }
                        break;
                    case '1': // hardlink: copia o alvo
                        out.getParentFile().mkdirs();
                        deleteQuiet(out);
                        copyFile(new File(dest, link), out);
                        out.setExecutable((mode & 0111) != 0, false);
                        break;
                    default: // arquivo regular
                        out.getParentFile().mkdirs();
                        // Nao segue symlink pre-existente (ex.: bin/sh) ao gravar.
                        if (isSymlink(out)) deleteQuiet(out);
                        try (BufferedOutputStream bos = new BufferedOutputStream(
                                new FileOutputStream(out), 65536)) {
                            copyN(in, bos, size);
                        }
                        if ((mode & 0111) != 0) out.setExecutable(true, false);
                        skipPad(in, size);
                        continue;
                }
                skipFully(in, size);
                skipPad(in, size);
            }
        }
    }

    private static boolean isSymlink(File f) {
        try { return !f.getCanonicalPath().equals(f.getAbsolutePath()); }
        catch (Exception e) { return false; }
    }

    private static void copyFile(File from, File to) throws IOException {
        try (InputStream in = new BufferedInputStream(new FileInputStream(from));
             BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(to))) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static void copyN(InputStream in, BufferedOutputStream out, long size) throws IOException {
        byte[] buf = new byte[65536];
        long left = size;
        while (left > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) throw new IOException("tar truncado");
            out.write(buf, 0, n);
            left -= n;
        }
    }

    private static byte[] readBytes(InputStream in, long size) throws IOException {
        byte[] b = new byte[(int) size];
        int off = 0;
        while (off < b.length) {
            int n = in.read(b, off, b.length - off);
            if (n < 0) throw new IOException("tar truncado");
            off += n;
        }
        return b;
    }

    private static int readFully(InputStream in, byte[] b) throws IOException {
        int off = 0;
        while (off < b.length) {
            int n = in.read(b, off, b.length - off);
            if (n < 0) return off;
            off += n;
        }
        return off;
    }

    private static void skipFully(InputStream in, long size) throws IOException {
        long left = size;
        byte[] buf = new byte[8192];
        while (left > 0) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) return;
            left -= n;
        }
    }

    private static void skipPad(InputStream in, long size) throws IOException {
        long pad = (512 - (size % 512)) % 512;
        skipFully(in, pad);
    }

    private static boolean isZero(byte[] b) {
        for (byte x : b) if (x != 0) return false;
        return true;
    }

    private static String str(byte[] b, int off, int len) {
        int end = off;
        while (end < off + len && b[end] != 0) end++;
        return new String(b, off, end - off, StandardCharsets.UTF_8).trim();
    }

    private static long octal(byte[] b, int off, int len) {
        String s = str(b, off, len).trim();
        if (s.isEmpty()) return 0;
        try { return Long.parseLong(s, 8); } catch (NumberFormatException e) { return 0; }
    }

    static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory() && !isSymlink(f)) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        deleteQuiet(f);
    }

    private static void deleteQuiet(File f) { try { f.delete(); } catch (Exception ignored) {} }

    private static String readSmall(File f) {
        try {
            return new String(java.nio.file.Files.readAllBytes(f.toPath()),
                    StandardCharsets.UTF_8).trim();
        } catch (Exception e) { return ""; }
    }

    private static void writeSmall(File f, String v) {
        try {
            f.getParentFile().mkdirs();
            java.nio.file.Files.write(f.toPath(), v.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }
}
