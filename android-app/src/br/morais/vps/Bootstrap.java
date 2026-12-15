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
    public static final String BOOTSTRAP_VERSION = "2026.12.14-6";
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
        for (String candidate : new String[]{"x86_64", "i686", "aarch64", "arm"}) {
            try (InputStream in = ctx.getAssets().open("bootstrap-" + candidate + ".tar.gz")) {
                return candidate;
            } catch (Exception ignored) {}
        }
        for (String abi : Build.SUPPORTED_ABIS) {
            if (abi.contains("x86_64")) return "x86_64";
            if (abi.equals("x86")) return "i686";
            if (abi.contains("arm64")) return "aarch64";
            if (abi.contains("armeabi")) return "arm";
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
        // Marcador antigo nao guardava a arquitetura: APK arm64 instalado
        // por cima de ambiente arm32 (ou vice-versa) era aceito e o node
        // morria "linker64 inaccessible / syntax error" em loop. Valida
        // o ELF de verdade (magic + e_machine da arch deste APK).
        boolean envOk = envValid(usr, arch);
        boolean markerOk = (BOOTSTRAP_VERSION + ":" + arch).equals(installed)
                || (BOOTSTRAP_VERSION.equals(installed) && envOk);
        if (!markerOk || !envOk) {
            if (!envOk) progress.onProgress("Ambiente invalido, reparando...");
            File tmp = new File(ctx.getFilesDir(), "usr.tmp");
            // Reaproveita extracao completa de uma tentativa anterior:
            // se a troca falhou, o proximo boot NAO reextrai 9 mil arquivos.
            boolean tmpReady = (BOOTSTRAP_VERSION + ":" + arch).equals(
                    readSmall(new File(tmp, ".bootstrap-version")))
                    && envValid(tmp, arch);
            if (!tmpReady) {
                progress.onProgress("Preparando o ambiente… 0%");
                deleteTree(tmp);
                tmp.mkdirs();
                try {
                    long total = -1;
                    try (android.content.res.AssetFileDescriptor fd = ctx.getAssets()
                            .openFd("bootstrap-" + arch + ".tar.gz")) {
                        total = fd.getLength();
                    } catch (Exception ignored) {}
                    extractTarGz(ctx.getAssets().open("bootstrap-" + arch + ".tar.gz"), tmp,
                            progress, usr.getAbsolutePath(), total);
                } catch (java.io.FileNotFoundException e) {
                    throw new IOException("APK de arquitetura errada para este aparelho (" + arch
                            + "). Instale o morais-vps-" + arch + ".apk");
                }
                fixTextConfigs(tmp, usr.getAbsolutePath());
                // Marcador DENTRO do tmp, antes da troca: se o app morrer
                // no meio, o proximo boot reaproveita ou reextrai limpo.
                writeSmall(new File(tmp, ".bootstrap-version"), BOOTSTRAP_VERSION + ":" + arch);
            }
            progress.onProgress("Preparando o ambiente… 100%");
            swapPrefix(ctx, tmp, usr);
            File node = new File(usr, "bin/node");
            if (!envValid(usr, arch)) throw new IOException(
                    "Ambiente reparado mas node invalido para " + arch
                    + ". Instale o morais-vps-" + arch + ".apk");
            node.setExecutable(true, false);
            for (String b : new String[]{"bin/bash", "bin/python3", "bin/git", "bin/sh"}) {
                File f = new File(usr, b);
                if (f.exists()) f.setExecutable(true, false);
            }
            Log.i(TAG, "bootstrap " + arch + " instalado");
        }
        home(ctx).mkdirs();
        new File(ctx.getFilesDir(), "tmp").mkdirs();
        ensureRuntimeFiles(ctx, usr);

        // Codigo do servidor: sincroniza com o APK, preservando dados.
        File vps = serverDir(ctx);
        String codeVersion = readSmall(new File(vps, ".code-version"));
        String apkVersion = apkVersion(ctx);
        // Codigo atualizado DENTRO do app pelo painel (banner Agora):
        // .code-version = "panel:<sha>". Reextrair o vps-server.tar.gz do
        // MESMO APK reverteria a atualizacao a cada restart — nunca.
        // MAS instalar um APK NOVO por cima e intencional: o codigo dele
        // vence o panel: antigo. Antes, panel: travava o codigo para
        // sempre e APK novo rodava servidor velho ("nunca atualiza").
        // .apk-seen guarda a ultima versao de APK ja sincronizada.
        String apkSeen = readSmall(new File(vps, ".apk-seen"));
        boolean apkNovo = !apkVersion.equals(apkSeen);
        boolean panelUpdated = codeVersion.startsWith("panel:")
                && new File(vps, "server.js").exists();
        if (apkNovo || !panelUpdated && (!apkVersion.equals(codeVersion)
                || !new File(vps, "server.js").exists())) {
            progress.onProgress("Atualizando o servidor da VPS...");
            vps.mkdirs();
            // Limpa as entradas de codigo antes de extrair: arquivo
            // removido na versao nova nao fica orfao rodando.
            for (String e : new String[]{"server.js", "services", "panel",
                    "scripts", "supabase", "tests", "install.sh", "vps.sh",
                    "supabase-public.json", ".code-commit"}) {
                deleteTree(new File(vps, e));
            }
            extractTarGz(ctx.getAssets().open("vps-server.tar.gz"), vps, null, null);
            writeSmall(new File(vps, ".code-version"), apkVersion);
            writeSmall(new File(vps, ".apk-seen"), apkVersion);
            Log.i(TAG, "servidor sincronizado " + apkVersion);
        }
        for (String d : new String[]{"data", "projects", "logs", ".vps"}) {
            new File(vps, d).mkdirs();
        }
    }

    /** Node/bash sao ELF da arquitetura esperada? Script, binario de
     *  outra arch ou arquivo cortado = invalido (reextrai). */
    static boolean envValid(File usr, String arch) {
        return elfValid(new File(usr, "bin/node"), arch, 5_000_000)
                && elfValid(new File(usr, "bin/bash"), arch, 100_000);
    }

    private static boolean elfValid(File f, String arch, long minSize) {
        try {
            File real = f.getCanonicalFile();
            if (!real.isFile() || real.length() < minSize) return false;
            byte[] h = new byte[20];
            try (InputStream in = new FileInputStream(real)) {
                if (in.read(h) < 20) return false;
            }
            if (h[0] != 0x7f || h[1] != 'E' || h[2] != 'L' || h[3] != 'F') return false;
            int machine = (h[18] & 0xff) | ((h[19] & 0xff) << 8);
            int expected = "aarch64".equals(arch) ? 183
                    : "arm".equals(arch) ? 40
                    : "x86_64".equals(arch) ? 62 : 3;
            return machine == expected;
        } catch (Exception e) { return false; }
    }

    /** Forca reextracao no proximo ensure (autoteste falhou). */
    public static void invalidateEnv(Context ctx) {
        deleteQuiet(new File(prefix(ctx), ".bootstrap-version"));
        deleteTree(new File(ctx.getFilesDir(), "usr.tmp"));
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
     * pkg/apt/dpkg do bootstrap NAO funcionam relocados (apt/dpkg nem
     * vem no bootstrap; o pkg original chama apt no caminho do Termux).
     * Shims apontam para services/termuxpkg.js, que baixa do repo oficial
     * do Termux e instala relocando para o nosso prefixo. Escritos em
     * todo boot (sem reextrair o bootstrap): pkg/apt/apt-get/dpkg sempre;
     * pip/pip3/wget so enquanto o pacote real nao estiver instalado.
     * Mesmo conteudo/marcador do ensureShims em termuxpkg.js.
     */
    private static void ensureShims(Context ctx, File usr) {
        try {
            File bin = new File(usr, "bin");
            if (!new File(bin, "node").exists()) return;
            bin.mkdirs();
            String prefix = usr.getAbsolutePath();
            String server = serverDir(ctx).getAbsolutePath();
            for (String tool : new String[]{"pkg", "apt", "apt-get", "dpkg"}) {
                writeShim(new File(bin, tool),
                        "#!" + prefix + "/bin/bash\n# morais-shim v1\n"
                        + "exec \"" + prefix + "/bin/node\" \"" + server
                        + "/services/termuxpkg.js\" " + tool + " \"$@\"\n");
            }
            for (String name : new String[]{"pip", "pip3"}) {
                File f = new File(bin, name);
                if (!f.exists() || isShim(f)) {
                    writeShim(f, "#!" + prefix + "/bin/bash\n# morais-shim v1\n"
                            + "if ! \"" + prefix + "/bin/python3\" -m pip --version >/dev/null 2>&1; then\n"
                            + "  echo \"Instalando pip (primeira vez)...\" >&2\n"
                            + "  \"" + prefix + "/bin/pkg\" install -y python-pip || exit 1\n"
                            + "fi\n"
                            + "exec \"" + prefix + "/bin/python3\" -m pip \"$@\"\n");
                }
            }
            // npm/npx: o bootstrap arm32/i686 veio SEM npm (so node) e o
            // spawn('npm') morria EACCES. Com o npm-cli.js presente, shim
            // executavel chama node + cli direto (shebang nunca manda) e
            // o shebang do cli e apontado pro nosso prefixo com chmod.
            for (String[] pair : new String[][]{
                    {"npm", "lib/node_modules/npm/bin/npm-cli.js"},
                    {"npx", "lib/node_modules/npm/bin/npx-cli.js"}}) {
                File cli = new File(usr, pair[1]);
                if (!cli.isFile()) continue;
                fixShebang(cli, prefix);
                cli.setExecutable(true, false);
                writeShim(new File(bin, pair[0]),
                        "#!" + prefix + "/bin/bash\n# morais-shim v1\n"
                        + "exec \"" + prefix + "/bin/node\" \"" + cli.getAbsolutePath()
                        + "\" \"$@\"\n");
            }
            File wget = new File(bin, "wget");
            if (!wget.exists() || isShim(wget)) {
                writeShim(wget, "#!" + prefix + "/bin/bash\n"
                        + "# morais-shim v1 (via curl; pkg install wget traz o real)\n"
                        + "out=\"\"; dir=\"\"; quiet=\"\"; resume=\"\"; insecure=\"\"; urls=()\n"
                        + "while [ $# -gt 0 ]; do case \"$1\" in\n"
                        + "  -O) out=\"$2\"; shift 2;; -O*) out=\"${1#-O}\"; shift;;\n"
                        + "  -P) dir=\"$2\"; shift 2;; -q|--quiet) quiet=\"-sS\"; shift;;\n"
                        + "  -c|--continue) resume=\"-C -\"; shift;;\n"
                        + "  --no-check-certificate) insecure=\"-k\"; shift;;\n"
                        + "  -*) shift;; *) urls+=(\"$1\"); shift;;\n"
                        + "esac; done\n"
                        + "for u in \"${urls[@]}\"; do\n"
                        + "  f=\"$out\"; [ -z \"$f\" ] && f=\"$(basename \"${u%%\\?*}\")\"\n"
                        + "  [ -n \"$dir\" ] && f=\"$dir/$f\"\n"
                        + "  if [ \"$f\" = \"-\" ]; then curl -L --fail $insecure $quiet \"$u\" || exit 1\n"
                        + "  else curl -L --fail $insecure $quiet $resume -o \"$f\" \"$u\" || exit 1; fi\n"
                        + "done\n");
            }
        } catch (Exception e) {
            Log.w(TAG, "ensureShims: " + e);
        }
    }

    /** Shebang gravado do Termux -> nosso prefixo, mantendo executavel. */
    private static void fixShebang(File f, String prefix) {
        try {
            String text = new String(java.nio.file.Files.readAllBytes(f.toPath()),
                    StandardCharsets.UTF_8);
            String fixed = text.replace(TERMUX_PREFIX, prefix);
            if (!fixed.equals(text)) {
                java.nio.file.Files.write(f.toPath(), fixed.getBytes(StandardCharsets.UTF_8));
            }
            f.setExecutable(true, false);
        } catch (Exception ignored) {}
    }

    private static boolean isShim(File f) {
        try {
            return new String(java.nio.file.Files.readAllBytes(f.toPath()),
                    StandardCharsets.UTF_8).contains("# morais-shim");
        } catch (Exception e) { return false; }
    }

    private static void writeShim(File f, String content) throws IOException {
        if (isSymlink(f)) deleteQuiet(f);
        java.nio.file.Files.write(f.toPath(), content.getBytes(StandardCharsets.UTF_8));
        f.setExecutable(true, false);
    }

    /** .bashrc/.profile do home (so cria se nao existir; nao sobrescreve). */
    private static void ensureShellRc(Context ctx, File usr) {
        try {
            File home = home(ctx);
            home.mkdirs();
            String prefix = usr.getAbsolutePath();
            String rc = "# VPS MORAIS — Termux dentro do app\n"
                    + "export PREFIX=\"" + prefix + "\"\n"
                    + "export PATH=\"$PREFIX/bin:$PATH\"\n"
                    + "export LD_LIBRARY_PATH=\"$PREFIX/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}\"\n"
                    + "export TMPDIR=\"" + new File(ctx.getFilesDir(), "tmp").getAbsolutePath() + "\"\n"
                    + "alias ll='ls -la'\n"
                    + "alias projetos='cd " + serverDir(ctx).getAbsolutePath() + "/projects'\n";
            for (String name : new String[]{".bashrc", ".profile"}) {
                File f = new File(home, name);
                if (!f.exists()) {
                    java.nio.file.Files.write(f.toPath(), rc.getBytes(StandardCharsets.UTF_8));
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "ensureShellRc: " + e);
        }
    }

    /**
     * Arquivos que as variaveis de ambiente do ServerService apontam:
     * garante que existam mesmo se um bootstrap futuro vier sem eles.
     * openssl.cnf/cert.pem ja vem no bootstrap; isto e rede de seguranca.
     */
    private static void ensureRuntimeFiles(Context ctx, File usr) {
        try {
            ensureShims(ctx, usr);
            ensureShellRc(ctx, usr);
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

    /**
     * Troca usr.tmp -> usr sem loop: mata processos velhos rodando do
     * prefixo (node/projetos travavam a exclusao e o rename falhava com
     * usr nao-vazio), renomeia o usr velho pra usr.old, renomeia o novo
     * pra usr; se rename falhar, copia preservando symlink/executavel e
     * apaga a origem. usr.old que nao apaga fica pra limpeza do proximo
     * boot — nunca bloqueia a troca.
     */
    private static void swapPrefix(Context ctx, File tmp, File usr) throws IOException {
        killPrefixProcesses(ctx);
        File old = new File(ctx.getFilesDir(), "usr.old");
        deleteTree(old);
        if (usr.exists() && !usr.renameTo(old)) {
            // Rename do velho falhou: tenta apagar direto (com retries).
            if (!deleteTree(usr) && usr.exists()) {
                throw new IOException("Nao consegui liberar o ambiente antigo");
            }
        }
        if (!tmp.renameTo(usr)) {
            Log.w(TAG, "rename usr.tmp falhou, copiando");
            copyTreePreserve(tmp, usr);
            deleteTree(tmp);
        }
        if (!new File(usr, "bin/node").exists()) {
            // Troca quebrou: volta o ambiente antigo se ele ainda existe.
            if (old.exists()) {
                deleteTree(usr);
                if (!old.renameTo(usr)) copyTreePreserve(old, usr);
            }
            throw new IOException("Ambiente novo incompleto, antigo restaurado");
        }
        new Thread(() -> deleteTree(old), "usr-old-clean").start();
    }

    /** Mata filhos/velhos processos executando de dentro do app (usr/vps). */
    static void killPrefixProcesses(Context ctx) {
        String base = ctx.getFilesDir().getAbsolutePath();
        int me = android.os.Process.myPid();
        File[] procs = new File("/proc").listFiles();
        if (procs == null) return;
        for (File p : procs) {
            try {
                int pid = Integer.parseInt(p.getName());
                if (pid == me) continue;
                String cmd = new String(java.nio.file.Files.readAllBytes(
                        new File(p, "cmdline").toPath()), StandardCharsets.UTF_8);
                if (cmd.contains(base + "/usr/") || cmd.contains(base + "/vps/")) {
                    android.os.Process.killProcess(pid);
                    Log.i(TAG, "processo velho morto pid=" + pid);
                }
            } catch (Exception ignored) {}
        }
        try { Thread.sleep(400); } catch (InterruptedException ignored) {}
    }

    /** Copia arvore preservando symlink e bit executavel (fallback do rename). */
    private static void copyTreePreserve(File src, File dest) throws IOException {
        if (isSymlink(src)) {
            dest.getParentFile().mkdirs();
            deleteQuiet(dest);
            try {
                Os.symlink(Os.readlink(src.getAbsolutePath()), dest.getAbsolutePath());
            } catch (android.system.ErrnoException e) {
                throw new IOException("symlink " + src + ": " + e.getMessage());
            }
            return;
        }
        if (src.isDirectory()) {
            dest.mkdirs();
            File[] kids = src.listFiles();
            if (kids != null) for (File k : kids) {
                copyTreePreserve(k, new File(dest, k.getName()));
            }
            return;
        }
        dest.getParentFile().mkdirs();
        copyFile(src, dest);
        if (src.canExecute()) dest.setExecutable(true, false);
    }

    // ---------- tar.gz (ustar) minimo, com symlink/hardlink ----------
    static void extractTarGz(InputStream raw, File dest, Progress progress,
                             String finalPrefix) throws IOException {
        extractTarGz(raw, dest, progress, finalPrefix, -1);
    }

    static void extractTarGz(InputStream raw, File dest, Progress progress,
                             String finalPrefix, long totalBytes) throws IOException {
        int entries = 0;
        int lastPct = -1;
        dest.mkdirs();
        String destPath = dest.getCanonicalPath();
        CountingInputStream counting = new CountingInputStream(raw);
        try (InputStream in = new BufferedInputStream(new GZIPInputStream(counting), 65536)) {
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
                if (progress != null && totalBytes > 0) {
                    int pct = (int) Math.min(99, counting.count * 100 / totalBytes);
                    if (pct != lastPct) {
                        lastPct = pct;
                        progress.onProgress("Preparando o ambiente… " + pct + "%");
                    }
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

    private static final class CountingInputStream extends java.io.FilterInputStream {
        long count;
        CountingInputStream(InputStream in) { super(in); }
        @Override public int read() throws IOException {
            int b = super.read();
            if (b >= 0) count++;
            return b;
        }
        @Override public int read(byte[] b, int off, int len) throws IOException {
            int n = super.read(b, off, len);
            if (n > 0) count += n;
            return n;
        }
    }

    /** Apaga arvore com chmod + retries (arquivo travado/sem permissao). */
    static boolean deleteTree(File f) {
        if (f == null || !f.exists()) return true;
        for (int attempt = 0; attempt < 3; attempt++) {
            deleteTreeOnce(f);
            if (!f.exists()) return true;
            try { Thread.sleep(300); } catch (InterruptedException ignored) {}
        }
        return !f.exists();
    }

    private static void deleteTreeOnce(File f) {
        if (f.isDirectory() && !isSymlink(f)) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTreeOnce(k);
        }
        f.setWritable(true, false);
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
