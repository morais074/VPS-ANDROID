// Start de projetos sem derrubar o painel.
//
// Causa do "Backend offline" ao ligar a Fábrica (2026-12-12): o start
// fazia spawn('npm', ['start']) sem handler de 'error'. No APK, bin/npm é
// symlink para lib/node_modules/npm/bin/npm-cli.js, cujo shebang aponta
// para /data/data/com.termux/... (inexistente no nosso app) -> ENOENT ->
// exceção não tratada -> o processo do painel morria junto.
//
// Correções aqui:
// - npm roda via node + npm-cli.js do prefixo (shebang nunca é usado);
// - node é process.execPath; bash/python resolvidos no prefixo;
// - TODO spawn tem handler de error/exit: projeto que falha vira erro
//   honesto no log/estado, nunca derruba o backend;
// - projeto clonado sem node_modules instala dependências (e compila,
//   se tem script build e não tem dist) antes de ligar, com fase
//   visível no painel: instalando -> compilando -> ligando -> online;
// - se o processo morre nos primeiros segundos, o estado guarda o
//   motivo (últimas linhas do log) para o painel mostrar.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const terminalSvc = require('./terminal');

function createProjectRunner(ctx) {
  const { PROJECTS_DIR, LOGS_DIR, VPS_DIR, DATA_DIR, PANEL_PORT, onProjectError } = ctx;
  const running = new Map(); // name -> { cancelled: boolean }

  const pidFile = (name) => path.join(VPS_DIR, name + '.pid');
  const stateFile = (name) => path.join(VPS_DIR, name + '.state.json');
  const logFile = (name) => path.join(LOGS_DIR, name + '.log');

  function readState(name) {
    try { return JSON.parse(fs.readFileSync(stateFile(name), 'utf8')); }
    catch (e) { return null; }
  }
  function writeState(name, state) {
    // Erro de projeto (build/start) vira relatório opt-in sanitizado.
    try { if (state && state.phase === 'erro' && state.error && onProjectError) onProjectError(name, state.error); } catch (e) {}
    try {
      fs.mkdirSync(VPS_DIR, { recursive: true });
      fs.writeFileSync(stateFile(name),
        JSON.stringify({ ...state, updatedAt: new Date().toISOString() }), 'utf8');
    } catch (e) {}
  }
  function appendLog(name, text) {
    try {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      fs.appendFileSync(logFile(name), text);
    } catch (e) {}
  }
  function logTail(name, maxChars) {
    try {
      const data = fs.readFileSync(logFile(name), 'utf8');
      return data.slice(-(maxChars || 4000));
    } catch (e) { return ''; }
  }
  // Erro limpo e completo: vite/npm despejam ANSI (foto 2026-12-14
  // 23:35: "[31merror during build:" truncado, sem o motivo). Remove
  // escape, junta o bloco do erro (a linha do erro + as seguintes,
  // onde mora o motivo de verdade) até 600 chars.
  function stripAnsi(text) {
    return String(text || '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
      .replace(/\[\d{1,3}(;\d{1,3})*m/g, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  }
  function lastErrorLine(name) {
    const lines = stripAnsi(logTail(name, 16000)).split('\n')
      .map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/error|erro|falha|exception|not found|ENOENT|EADDRINUSE/i.test(lines[i])) {
        const block = [lines[i]];
        for (let j = i + 1; j < lines.length && block.join(' ').length < 600; j++) {
          if (/^npm (notice|error)|saiu com código/.test(lines[j])) break;
          block.push(lines[j]);
        }
        return block.join(' ').slice(0, 600);
      }
    }
    return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
  }

  // Binários do prefixo embutido (APK) ou do PATH (Termux/PC).
  // O prefixo vem do ambiente OU é derivado do node em execução
  // (<prefix>/bin/node): no APK o PREFIX nem sempre chega ao processo
  // do painel, e era aí que o spawn caía no binário pelado (EACCES).
  function prefixDir() {
    try { return terminalSvc.prefixOf(terminalSvc.termuxEnv(process.env)); }
    catch (e) { return process.env.PREFIX || null; }
  }
  function prefixBin(bin) {
    const prefix = prefixDir();
    if (prefix) {
      const p = path.join(prefix, 'bin', bin);
      if (fs.existsSync(p)) return p;
    }
    return bin;
  }
  // npm NUNCA pelo shebang nem pelo nome pelado: sempre
  // <prefix>/bin/node + <prefix>/lib/node_modules/npm/bin/npm-cli.js.
  // O bootstrap arm32/i686 veio SEM npm (só node): spawn('npm') achava
  // um shim sem permissão/shebang do Termux e morria EACCES (2026-12-14).
  // Sem npm-cli.js de verdade, erro curto — nunca spawn cego.
  function npmCliPath() {
    const candidates = [];
    const prefix = prefixDir();
    if (prefix) {
      candidates.push(path.join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    }
    candidates.push(path.join(path.dirname(process.execPath),
      '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    const env = terminalSvc.termuxEnv(process.env);
    for (const dir of (env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      candidates.push(path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
      try {
        const real = fs.realpathSync(path.join(dir, 'npm'));
        if (real.endsWith('npm-cli.js')) candidates.push(real);
      } catch (e) {}
    }
    for (const cli of candidates) {
      try {
        if (fs.statSync(cli).isFile()) {
          // Permissão/shebang reparados na hora: rodando via node o
          // shebang nem é lido, mas bin/npm direto no terminal também
          // passa a funcionar.
          try { fs.chmodSync(cli, 0o755); } catch (e) {}
          return path.resolve(cli);
        }
      } catch (e) {}
    }
    return null;
  }
  function npmCmd(args) {
    const cli = npmCliPath();
    if (!cli) {
      return { error: 'npm não encontrado no ambiente. Atualize o app e tente de novo.',
        code: 'NPM_AUSENTE' };
    }
    return { cmd: process.execPath, args: [cli, ...args] };
  }


  // node_modules/.bin no Android: o alvo do symlink (ex.: vite/bin/vite.js)
  // vem sem +x e com shebang #!/usr/bin/env node — /usr/bin/env não existe
  // no aparelho, o sh responde "vite: Permission denied" (código 126, foto
  // 2026-12-14). Repara na hora: chmod 755 no alvo e shebang apontando pro
  // binário real do prefixo (node = process.execPath).
  function fixBins(root) {
    let fixed = 0;
    const binDir = path.join(root, 'node_modules', '.bin');
    let entries = [];
    try { entries = fs.readdirSync(binDir); } catch (e) { return 0; }
    for (const entry of entries) {
      try {
        const target = fs.realpathSync(path.join(binDir, entry));
        if (!fs.statSync(target).isFile()) continue;
        try { fs.chmodSync(target, 0o755); } catch (e) {}
        const fd = fs.openSync(target, 'r');
        const buf = Buffer.alloc(160);
        const n = fs.readSync(fd, buf, 0, 160, 0);
        fs.closeSync(fd);
        const head = buf.slice(0, n).toString('utf8');
        const m = head.match(/^#!\s*(?:\/usr\/bin\/env\s+|\/usr\/bin\/|\/bin\/)([\w.-]+)/);
        if (m) {
          const interp = m[1] === 'node' ? process.execPath : prefixBin(m[1]);
          if (interp && interp !== m[1] && fs.existsSync(interp)) {
            const rest = fs.readFileSync(target, 'utf8').replace(/^#![^\n]*/, '#!' + interp);
            fs.writeFileSync(target, rest);
            try { fs.chmodSync(target, 0o755); } catch (e) {}
            fixed++;
          }
        }
      } catch (e) {}
    }
    return fixed;
  }

  // Dependência nativa sem binário pra plataforma (foto 2026-12-14:
  // Fábrica no Redmi arm32 -> "Cannot find module
  // '../lightningcss.android-arm.node'"). lightningcss e
  // @tailwindcss/oxide (Tailwind v4) NÃO publicam binário android-arm
  // (32-bit), só android-arm64 — npm install "passa" pulando o optional
  // e o build morre. Saída real: versão WASM dos dois (lightningcss-wasm
  // roda síncrono no Node; oxide já cai pro oxide-wasm32-wasi sozinho
  // quando o pacote está presente). Onde o binário nativo existe
  // (android-arm64 etc.) mas o npm pulou, instala o pacote da plataforma.
  function pkgVersion(root, name) {
    try {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version || null;
    } catch (e) { return null; }
  }
  function nativeSuffix(platform, arch) {
    if (platform === 'linux') return arch === 'arm' ? 'linux-arm-gnueabihf' : 'linux-' + arch + '-gnu';
    if (platform === 'win32') return 'win32-' + arch + '-msvc';
    return platform + '-' + arch;
  }
  // Plataformas com binário nativo publicado (lightningcss/oxide).
  const NATIVE_OK = new Set(['android-arm64', 'darwin-arm64', 'darwin-x64',
    'linux-arm64-gnu', 'linux-x64-gnu', 'linux-arm-gnueabihf',
    'win32-arm64-msvc', 'win32-x64-msvc', 'freebsd-x64']);
  function nativeNeeds(root, platform, arch) {
    platform = platform || process.platform;
    arch = arch || process.arch;
    const suffix = nativeSuffix(platform, arch);
    const nm = path.join(root, 'node_modules');
    const has = (p) => fs.existsSync(path.join(nm, p));
    const needs = { suffix, nativeOk: NATIVE_OK.has(suffix), lightning: null, oxide: null };
    const lcVer = pkgVersion(root, 'lightningcss');
    if (lcVer) {
      let shimmed = false;
      try {
        shimmed = /lightningcss-wasm/.test(fs.readFileSync(
          path.join(nm, 'lightningcss', 'node', 'index.js'), 'utf8'));
      } catch (e) {}
      const present = has('lightningcss-' + suffix) ||
        has(path.join('lightningcss', 'lightningcss.' + suffix + '.node')) ||
        (shimmed && has('lightningcss-wasm'));
      if (!present) needs.lightning = { version: lcVer, shimmed };
    }
    const oxVer = pkgVersion(root, '@tailwindcss/oxide');
    if (oxVer) {
      const present = has(path.join('@tailwindcss', 'oxide-' + suffix)) ||
        has('@tailwindcss/oxide-wasm32-wasi');
      if (!present) needs.oxide = { version: oxVer };
    }
    // esbuild (Go) e rollup tambem sao binario por plataforma: se o
    // pacote da plataforma nao veio no install, o vite morre no build
    // (esbuild sem binario / rollup native binding). android-arm existe
    // pros dois (@esbuild/android-arm, @rollup/rollup-android-arm-eabi).
    needs.extra = [];
    const esbVer = pkgVersion(root, 'esbuild');
    if (esbVer && !has(path.join('@esbuild', platform + '-' + arch))) {
      needs.extra.push('@esbuild/' + platform + '-' + arch + '@' + esbVer);
    }
    const rollVer = pkgVersion(root, 'rollup');
    if (rollVer) {
      const rollSuffix = suffix === 'android-arm' ? 'android-arm-eabi' : suffix;
      if (!has(path.join('@rollup', 'rollup-' + rollSuffix))) {
        needs.extra.push('@rollup/rollup-' + rollSuffix + '@' + rollVer);
      }
    }
    needs.any = !!(needs.lightning || needs.oxide || needs.extra.length);
    return needs;
  }
  // Aponta o lightningcss pro pacote WASM (mesma API: transform/Features).
  function applyLightningWasmShim(root) {
    const dir = path.join(root, 'node_modules', 'lightningcss', 'node');
    if (!fs.existsSync(dir)) return false;
    const cjs = path.join(dir, 'index.js');
    try {
      const cur = fs.readFileSync(cjs, 'utf8');
      if (!/lightningcss-wasm/.test(cur) && !fs.existsSync(cjs + '.orig')) {
        fs.writeFileSync(cjs + '.orig', cur);
      }
    } catch (e) {}
    fs.writeFileSync(cjs,
      '// Shim VPS: sem binário nativo nesta plataforma, usa a versão WASM.\n' +
      "module.exports = require('lightningcss-wasm');\n");
    try {
      fs.writeFileSync(path.join(dir, 'index.mjs'),
        "export * from 'lightningcss-wasm';\n" +
        "import def from 'lightningcss-wasm';\nexport default def;\n");
    } catch (e) {}
    return true;
  }
  function validDist(root) {
    try {
      const f = path.join(root, 'dist', 'index.html');
      if (fs.statSync(f).size <= 0) return false;
      // dist cortado (clone parcial) referencia asset que nao veio:
      // ligar assim abre tela branca — compila de verdade.
      const html = fs.readFileSync(f, 'utf8');
      const refs = [...html.matchAll(/(?:src|href)="\/?(assets\/[^"]+)"/g)]
        .map((m) => m[1]);
      return refs.every((r) => {
        try { return fs.statSync(path.join(root, 'dist', r)).size > 0; }
        catch (e) { return false; }
      });
    } catch (e) { return false; }
  }

  // Progresso REAL da instalação: pacotes presentes em node_modules
  // sobre o total do package-lock (ou das dependências diretas).
  function lockTotal(root) {
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
      if (lock.packages) {
        const n = Object.keys(lock.packages).filter((k) => k).length;
        if (n) return n;
      }
      if (lock.dependencies) return Object.keys(lock.dependencies).length;
    } catch (e) {}
    return null;
  }
  function countInstalled(root) {
    const nm = path.join(root, 'node_modules');
    let count = 0;
    let entries = [];
    try { entries = fs.readdirSync(nm, { withFileTypes: true }); } catch (e) { return 0; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.name.startsWith('@')) {
        try { count += fs.readdirSync(path.join(nm, e.name)).filter((x) => !x.startsWith('.')).length; }
        catch (err) {}
      } else count++;
    }
    return count;
  }
  function missingDeps(root, pkg) {
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    return Object.keys(deps).filter(
      (d) => !fs.existsSync(path.join(root, 'node_modules', d, 'package.json')));
  }

  // Progresso REAL do git clone --progress: Receiving objects é a parte
  // pesada (0-75), Resolving deltas (75-90), Updating files (90-100).
  // O detalhe mostra a contagem verdadeira de cada sub-etapa.
  function parseGitProgress(text) {
    const t = String(text || '');
    let m = t.match(/Receiving objects:\s*(\d+)% \((\d+)\/(\d+)\)/);
    if (m) return { percent: Math.round(Number(m[1]) * 0.75),
      stageLabel: 'Baixando', detail: 'recebendo ' + m[2] + ' de ' + m[3] + ' objetos' };
    m = t.match(/Resolving deltas:\s*(\d+)% \((\d+)\/(\d+)\)/);
    if (m) return { percent: 75 + Math.round(Number(m[1]) * 0.15),
      stageLabel: 'Baixando', detail: 'resolvendo ' + m[2] + ' de ' + m[3] };
    m = t.match(/Updating files:\s*(\d+)% \((\d+)\/(\d+)\)/);
    if (m) return { percent: 90 + Math.round(Number(m[1]) * 0.1),
      stageLabel: 'Baixando', detail: 'gravando ' + m[2] + ' de ' + m[3] + ' arquivos' };
    if (/Counting objects|Compressing objects/.test(t)) {
      return { percent: null, stageLabel: 'Baixando', detail: 'preparando objetos…' };
    }
    if (/remote: Enumerating/.test(t)) {
      return { percent: null, stageLabel: 'Baixando', detail: 'conectando…' };
    }
    return null;
  }

  // Marcos REAIS da saída do build (vite e genérico): a % só anda quando
  // a ferramenta anuncia a sub-etapa; detalhe traz a contagem dela.
  function parseBuildLine(line) {
    const t = String(line || '').trim();
    let m = t.match(/(\d+) modules transformed/);
    // Sem total conhecido nao ha % real: detalhe medido, barra indeterminada.
    if (m) return { percent: null, detail: m[1] + ' módulos transformados' };
    if (/transforming/.test(t)) return { percent: null, detail: 'transformando módulos…' };
    if (/rendering chunks/.test(t)) return { percent: null, detail: 'montando os arquivos…' };
    if (/computing gzip size/.test(t)) return { percent: null, detail: 'comprimindo…' };
    m = t.match(/built in ([\d.]+\s?m?s)/);
    if (m) return { percent: 100, detail: 'compilado em ' + m[1] };
    m = t.match(/(\d{1,3})\s?%/);
    if (m && Number(m[1]) <= 100) return { percent: Number(m[1]), detail: t.slice(0, 80) };
    return null;
  }

  // Um diretório é "rodável" se tem como ligar: start.sh, package.json
  // com script start, server-app.js/server.js/index.js ou main.py/app.py.
  function runnableAt(dir) {
    const has = (f) => fs.existsSync(path.join(dir, f));
    if (has('start.sh') || has('server-app.js') || has('server.js') ||
        has('index.js') || has('main.py') || has('app.py')) return true;
    if (has('package.json')) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.scripts && pkg.scripts.start) return true;
      } catch (e) { return false; }
    }
    return false;
  }

  // Clone que caiu numa pasta dentro da pasta (ex.: FABRICS/Fabrica-de-videos/)
  // ou zip extraído com raiz aninhada: procura a raiz rodável até 3 níveis
  // abaixo, ignorando .git/node_modules. A mais rasa ganha; empate, a de
  // nome mais parecido com a pasta do projeto.
  function findNestedRoot(dir) {
    const skip = new Set(['.git', 'node_modules', '.vps', 'data', 'logs']);
    let frontier = [dir];
    for (let depth = 1; depth <= 3; depth++) {
      const next = [];
      const found = [];
      for (const parent of frontier) {
        let entries = [];
        try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch (e) {}
        for (const e of entries) {
          if (!e.isDirectory() || skip.has(e.name) || e.name.startsWith('.')) continue;
          const child = path.join(parent, e.name);
          if (runnableAt(child)) found.push(child);
          else next.push(child);
        }
      }
      if (found.length) {
        const base = path.basename(dir).toLowerCase();
        found.sort((a, b) => {
          const score = (p) => {
            const n = path.basename(p).toLowerCase();
            return (n === base ? 0 : (n.includes(base) || base.includes(n) ? 1 : 2));
          };
          return score(a) - score(b) || a.length - b.length;
        });
        return found[0];
      }
      frontier = next;
      if (!frontier.length) break;
    }
    return null;
  }

  // Estado do projeto pro painel: rodável na raiz, rodável aninhado ou
  // incompleto (clone cortado: 1 MB, sem nada que ligue). Incompleto é
  // reparável baixando o repositório de novo — o painel mostra Reparar.
  function inspect(dir) {
    if (!fs.existsSync(dir)) return { exists: false, incomplete: true, root: null, nested: null };
    if (runnableAt(dir)) return { exists: true, incomplete: false, root: dir, nested: null };
    const nested = findNestedRoot(dir);
    if (nested) {
      return { exists: true, incomplete: false, root: nested,
        nested: path.relative(dir, nested).replace(/\\/g, '/') };
    }
    return { exists: true, incomplete: true, root: null, nested: null };
  }

  function plan(dir) {
    const info = inspect(dir);
    if (info.incomplete) {
      return { error: 'Projeto incompleto. Toque em Reparar para baixar de novo.',
        code: 'PROJETO_INCOMPLETO', incomplete: true };
    }
    const root = info.root;
    const has = (f) => fs.existsSync(path.join(root, f));
    let pkg = null;
    if (has('package.json')) {
      try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); }
      catch (e) { return { error: 'package.json inválido. Toque em Reparar.', code: 'PKG_INVALIDO' }; }
    }
    const steps = [];
    // dist pré-compilado válido = caminho definitivo em aparelho fraco:
    // a Fábrica compila aqui (PC/VM), o dist sobe no repo e o Redmi só
    // instala dependência de produção e liga — nunca compila no aparelho.
    const prebuilt = !!(pkg && pkg.scripts && pkg.scripts.build && validDist(root));
    if (pkg) {
      const deps = prebuilt ? { ...(pkg.dependencies || {}) }
        : { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const missing = Object.keys(deps).filter(
        (d) => !fs.existsSync(path.join(root, 'node_modules', d, 'package.json')));
      if (Object.keys(deps).length && missing.length) {
        const npm = npmCmd(prebuilt
          ? ['install', '--omit=dev', '--no-audit', '--no-fund']
          : ['install', '--no-audit', '--no-fund']);
        if (npm.error) return npm;
        steps.push({ phase: 'instalando', label: 'Instalando dependências (npm install)', ...npm });
      }
      // Pasta dist vazia/cortada não conta — compila.
      if (pkg.scripts && pkg.scripts.build && !prebuilt) {
        const npm = npmCmd(['run', 'build']);
        if (npm.error) return npm;
        const step = { phase: 'compilando', label: 'Compilando (npm run build)', ...npm };
        if (/vite/.test(pkg.scripts.build)) {
          // Retry leve em aparelho fraco: sem minify (esbuild Go e a
          // parte que morre de memoria/pipe no arm32) e sem sourcemap.
          const light = npmCmd(['run', 'build', '--', '--minify', 'false',
            '--sourcemap', 'false']);
          if (!light.error) step.retry = light;
        }
        steps.push(step);
      }
    }
    let start = null;
    if (has('start.sh')) start = { cmd: prefixBin('bash'), args: ['start.sh'] };
    // Prebuilt ou start via tsx/.ts (devDependency, não instalada com
    // --omit=dev): liga direto no server-app.js com o node do prefixo.
    else if (has('server-app.js') && (prebuilt ||
        (pkg && pkg.scripts && /\btsx\b|\.ts\b/.test(pkg.scripts.start || '')))) {
      start = { cmd: process.execPath, args: ['server-app.js'] };
    }
    else if (pkg && pkg.scripts && pkg.scripts.start) {
      start = npmCmd(['start']);
      if (start.error) return start;
    }
    else if (has('server-app.js')) start = { cmd: process.execPath, args: ['server-app.js'] };
    else if (has('server.js')) start = { cmd: process.execPath, args: ['server.js'] };
    else if (has('index.js')) start = { cmd: process.execPath, args: ['index.js'] };
    else if (has('main.py')) start = { cmd: prefixBin('python3'), args: ['main.py'] };
    else if (has('app.py')) start = { cmd: prefixBin('python3'), args: ['app.py'] };
    if (!start) {
      return { error: 'Projeto incompleto. Toque em Reparar para baixar de novo.',
        code: 'PROJETO_INCOMPLETO', incomplete: true };
    }
    return { steps, start, root, nested: info.nested, prebuilt,
      needsBuild: steps.some((s) => s.phase === 'compilando') };
  }

  // Roda um passo (install/build) até o fim. Nunca lança.
  // Progresso medido, nunca inventado: instalar conta pacotes em
  // node_modules sobre o total do lock; compilar segue os marcos que a
  // ferramenta anuncia (módulos transformados etc.). Sem medida, percent
  // null + detalhe da última linha — o painel mostra barra indeterminada.
  function runStep(name, dir, step, token, prog) {
    return new Promise((resolve) => {
      appendLog(name, '\n[' + new Date().toISOString() + '] ' + step.label + '...\n');
      const stageLabel = step.phase === 'instalando' ? 'Instalando dependências'
        : step.phase === 'compilando' ? 'Compilando' : step.label;
      let percent = null;
      let detail = 'começando…';
      let lastWrite = 0;
      const report = (force) => {
        const now = Date.now();
        if (!force && now - lastWrite < 400) return;
        lastWrite = now;
        writeState(name, { phase: step.phase, error: null, port: prog.port,
          progress: { percent, stageLabel, detail,
            stepIndex: prog.stepIndex, stepTotal: prog.stepTotal } });
      };
      report(true);
      // Saida DIRETO no arquivo de log, nunca pipe do painel: build
      // pesado (vite+esbuild Go+WASM) em aparelho de 1,75 GB morria
      // "fatal error: too many writes on closed pipe" quando o pipe
      // fechava (painel reiniciando/atualizando no meio). Arquivo nao
      // fecha: o passo termina mesmo se o painel cair e voltar.
      // Memoria/threads limitadas pro aparelho fraco nao estourar.
      const totalGB = require('os').totalmem() / 1073741824;
      const heapMB = step.heapMB || (totalGB <= 2.2 ? 640 : totalGB <= 4.5 ? 1024 : 2048);
      const baseEnv = terminalSvc.termuxEnv(process.env);
      const nodeOpts = /max-old-space-size/.test(baseEnv.NODE_OPTIONS || '')
        ? baseEnv.NODE_OPTIONS
        : ((baseEnv.NODE_OPTIONS || '') + ' --max-old-space-size=' + heapMB).trim();
      let child;
      let logFd = null;
      let readPos = 0;
      try {
        fs.mkdirSync(LOGS_DIR, { recursive: true });
        readPos = fs.statSync(logFile(name)).size;
      } catch (e) { readPos = 0; }
      try {
        logFd = fs.openSync(logFile(name), 'a');
        child = spawn(step.cmd, step.args, {
          cwd: dir, stdio: ['ignore', logFd, logFd],
          env: { ...baseEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', TERM: 'dumb',
            NODE_OPTIONS: nodeOpts, GOMAXPROCS: '2',
            UV_THREADPOOL_SIZE: '2', npm_config_jobs: '2' },
        });
        fs.closeSync(logFd); logFd = null;
      } catch (e) {
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (err) {} }
        appendLog(name, 'Falha ao rodar ' + step.label + ': ' + e.message + '\n');
        return resolve({ error: step.label + ' falhou: ' + e.message });
      }
      token.child = child;
      const total = step.phase === 'instalando' ? lockTotal(dir) : null;
      const poll = step.phase === 'instalando' ? setInterval(() => {
        const count = countInstalled(dir);
        if (total) {
          percent = Math.max(percent || 0, Math.min(99, Math.round(count / total * 100)));
          detail = count + ' de ' + total + ' pacotes';
        } else if (count) {
          detail = count + ' pacotes instalados';
        }
        report(false);
      }, 800) : null;
      if (poll && poll.unref) poll.unref();
      let buf = '';
      const onData = (text) => {
        buf += text;
        const lines = buf.split(/[\r\n]+/);
        buf = lines.pop() || '';
        for (const line of lines) {
          const t = stripAnsi(line).trim();
          if (!t) continue;
          if (step.phase === 'compilando') {
            const hit = parseBuildLine(t);
            if (hit) {
              if (hit.percent != null) percent = Math.max(percent || 0, hit.percent);
              detail = hit.detail;
            } else if (!/npm notice/.test(t)) detail = t.slice(0, 80);
          } else if (step.phase === 'instalando') {
            const added = t.match(/added (\d+) packages?/);
            if (added) { percent = 100; detail = added[1] + ' pacotes instalados'; }
            else if (/npm (warn|error)/.test(t)) detail = t.slice(0, 80);
          } else detail = t.slice(0, 80);
        }
        report(false);
      };
      const tailPoll = setInterval(() => {
        try {
          const size = fs.statSync(logFile(name)).size;
          if (size > readPos) {
            const fd = fs.openSync(logFile(name), 'r');
            const b = Buffer.alloc(Math.min(size - readPos, 262144));
            const n = fs.readSync(fd, b, 0, b.length, readPos);
            fs.closeSync(fd);
            readPos += n;
            if (n > 0) onData(b.slice(0, n).toString('utf8'));
          }
        } catch (e) {}
      }, 500);
      if (tailPoll.unref) tailPoll.unref();
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
      }, 30 * 60 * 1000);
      const finish = (r) => { clearTimeout(timer); if (poll) clearInterval(poll);
        clearInterval(tailPoll); resolve(r); };
      child.on('error', (e) => {
        appendLog(name, 'Erro em ' + step.label + ': ' + e.message + '\n');
        finish({ error: step.label + ' falhou: ' + e.message });
      });
      child.on('close', (code) => {
        try {
          const size = fs.statSync(logFile(name)).size;
          if (size > readPos) {
            const fd = fs.openSync(logFile(name), 'r');
            const b = Buffer.alloc(Math.min(size - readPos, 1048576));
            const n = fs.readSync(fd, b, 0, b.length, readPos);
            fs.closeSync(fd);
            if (n > 0) onData(b.slice(0, n).toString('utf8'));
          }
        } catch (e) {}
        if (token.cancelled) return finish({ cancelled: true });
        if (code !== 0) {
          const why = lastErrorLine(name);
          appendLog(name, step.label + ' saiu com código ' + code + '\n');
          return finish({ error: step.label + ' falhou (código ' + code + ')' + (why ? ': ' + why : '') });
        }
        percent = 100;
        report(true);
        finish({ ok: true });
      });
    });
  }


  // Antes de compilar: se falta binário nativo (lightningcss/oxide),
  // instala o pacote da plataforma (quando existe) ou a versão WASM e
  // aponta o shim. Nunca lança; se o preparo falhar, o build tenta do
  // mesmo jeito e o erro dele é o que aparece.
  async function prepareNativeFallback(name, root, token, prog, force) {
    const needs = nativeNeeds(root);
    if (!needs.any && !force) return { ok: true, skipped: true };
    const pkgs = [...(needs.extra || [])];
    let useWasm = !needs.nativeOk;
    if (needs.nativeOk && !force) {
      if (needs.lightning) pkgs.push('lightningcss-' + needs.suffix + '@' + needs.lightning.version);
      if (needs.oxide) pkgs.push('@tailwindcss/oxide-' + needs.suffix + '@' + needs.oxide.version);
    } else {
      useWasm = true;
      const lcVer = pkgVersion(root, 'lightningcss');
      const oxVer = pkgVersion(root, '@tailwindcss/oxide');
      if (lcVer && (needs.lightning || force)) pkgs.push('lightningcss-wasm@' + lcVer);
      if (oxVer && (needs.oxide || force)) pkgs.push('@tailwindcss/oxide-wasm32-wasi@' + oxVer);
    }
    if (!pkgs.length) return { ok: true, skipped: true };
    appendLog(name, '\n[' + new Date().toISOString() + '] Sem binário nativo pra ' +
      needs.suffix + ' — preparando ' + (useWasm ? 'fallback WASM' : 'pacote da plataforma') +
      ': ' + pkgs.join(' ') + '\n');
    // Instala numa pasta separada e copia pra node_modules: rodar
    // npm install na raiz reifica a árvore e pode podar dependência
    // transitiva (lightningcss some) — aqui o projeto não é tocado.
    const staging = path.join(root, '.vps-native');
    const npm = npmCmd(['install', '--prefix', staging, '--no-save',
      '--no-audit', '--no-fund', '--force', ...pkgs]);
    if (npm.error) return npm;
    let r = await runStep(name, root,
      { phase: 'instalando', label: 'Preparando compilação (' + (useWasm ? 'WASM' : needs.suffix) + ')', ...npm },
      token, prog);
    if (!r.error) {
      try {
        for (const spec of pkgs) {
          const pkgName = spec.replace(/@[^@]+$/, '');
          const from = path.join(staging, 'node_modules', pkgName);
          const to = path.join(root, 'node_modules', pkgName);
          fs.rmSync(to, { recursive: true, force: true });
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.cpSync(from, to, { recursive: true });
        }
      } catch (e) {
        r = { error: 'Preparando compilação falhou ao copiar: ' + e.message };
      }
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
    }
    if ((r.error || nativeNeeds(root).any) && !useWasm && !token.cancelled) {
      // Pacote da plataforma não resolveu: cai pro WASM.
      return prepareNativeFallback(name, root, token, prog, true);
    }
    if (r.error) return r;
    if (useWasm && pkgVersion(root, 'lightningcss')) applyLightningWasmShim(root);
    fixBins(root);
    appendLog(name, 'Fallback pronto: ' + pkgs.join(' ') + '\n');
    return { ok: true, pkgs };
  }

  // Conta única: projeto que roda dentro da VPS (Fábrica) recebe endereço +
  // token do registro de usuários sozinho, sem o dono configurar nada.
  // Assim a conta criada na VPS entra na Fábrica e vice-versa.
  function unifiedAccountEnv() {
    try {
      let token = String(process.env.VPS_USERS_TOKEN || '').trim();
      if (!token && DATA_DIR) {
        const f = path.join(DATA_DIR, 'product-users-token.txt');
        try { token = fs.readFileSync(f, 'utf8').trim(); } catch (e) {}
        if (!token) {
          token = require('crypto').randomBytes(32).toString('hex');
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(f, token, { mode: 0o600 });
        }
      }
      if (!token) return {};
      return {
        VPS_USERS_URL: 'http://127.0.0.1:' + (PANEL_PORT || process.env.PORT || 8080),
        VPS_USERS_TOKEN: token,
      };
    } catch (e) { return {}; }
  }

  function spawnStart(name, dir, start, port, token, prog) {
    return new Promise((resolve) => {
      let child;
      try {
        fs.mkdirSync(LOGS_DIR, { recursive: true });
        const logFd = fs.openSync(logFile(name), 'a');
        child = spawn(start.cmd, start.args, {
          cwd: dir, detached: true, stdio: ['ignore', logFd, logFd],
          env: { ...terminalSvc.termuxEnv(process.env), ...unifiedAccountEnv(), PORT: String(port), NODE_ENV: 'production' },
        });
        fs.closeSync(logFd);
      } catch (e) {
        return resolve({ error: 'Falha ao iniciar: ' + e.message });
      }
      token.child = child;
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      child.on('error', (e) => {
        // O handler que faltava: sem ele, ENOENT derrubava o painel.
        appendLog(name, '\n[' + new Date().toISOString() + '] Erro ao iniciar ' +
          name + ': ' + e.message + '\n');
        writeState(name, { phase: 'erro', error: 'Falha ao iniciar: ' + e.message, port });
        try { fs.unlinkSync(pidFile(name)); } catch (err) {}
        done({ error: 'Falha ao iniciar ' + name + ': ' + e.message });
      });
      child.on('exit', (code, signal) => {
        appendLog(name, '\n[' + new Date().toISOString() + '] ' + name +
          ' saiu (código ' + code + (signal ? ', sinal ' + signal : '') + ')\n');
        const st = readState(name);
        if (!token.cancelled && st && st.pid === child.pid) {
          const why = lastErrorLine(name);
          writeState(name, { phase: 'erro', port,
            error: name + ' parou logo depois de ligar (código ' + code + ')' +
              (why ? ': ' + why : '. Veja o log do projeto.') });
          try { fs.unlinkSync(pidFile(name)); } catch (e) {}
        }
        done({ error: name + ' parou logo depois de ligar (código ' + code + '): ' +
          (lastErrorLine(name) || 'veja o log do projeto') });
      });
      try {
        fs.mkdirSync(VPS_DIR, { recursive: true });
        fs.writeFileSync(pidFile(name), String(child.pid), 'utf8');
      } catch (e) {}
      writeState(name, { phase: 'ligando', pid: child.pid, port, error: null,
        progress: { percent: null, stageLabel: 'Ligando', detail: 'subindo na porta ' + port,
          stepIndex: prog ? prog.stepIndex : 1, stepTotal: prog ? prog.stepTotal : 1 } });
      const t0 = Date.now();
      const tick = setInterval(() => {
        const st = readState(name);
        if (!st || st.phase !== 'ligando' || st.pid !== child.pid) { clearInterval(tick); return; }
        const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
        writeState(name, { phase: 'ligando', pid: child.pid, port, error: null,
          progress: { percent: null, stageLabel: 'Ligando',
            detail: 'confirmando que ficou de pé… ' + secs + 's',
            stepIndex: prog ? prog.stepIndex : 1, stepTotal: prog ? prog.stepTotal : 1 } });
      }, 400);
      if (tick.unref) tick.unref();
      appendLog(name, '\n[' + new Date().toISOString() + '] ' + name +
        ' iniciado (pid ' + child.pid + ', porta ' + port + ')\n');
      child.unref();
      // Confirma que continua vivo; se morrer na largada, o 'exit' acima
      // resolve com o motivo em vez de fingir que ligou.
      setTimeout(() => {
        clearInterval(tick);
        const st = readState(name);
        if (st && st.pid === child.pid && st.phase === 'ligando') {
          writeState(name, { phase: 'online', pid: child.pid, port, error: null,
            progress: { percent: 100, stageLabel: 'Online', detail: 'porta ' + port,
              stepIndex: prog ? prog.stepTotal : 1, stepTotal: prog ? prog.stepTotal : 1 } });
        }
        done({ ok: true, pid: child.pid, port, phase: 'online' });
      }, 3000).unref();
    });
  }

  // Porta livre a partir de 3000 (painel fica no 8080). Confere o estado
  // dos outros projetos E testa bind de verdade: processo orfao de uma
  // ligacao anterior segurando a 3000 fazia o projeto novo morrer
  // EADDRINUSE na largada sem ninguem entender.
  function portFree(port) {
    return new Promise((resolve) => {
      const srv = require('net').createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '0.0.0.0', () => srv.close(() => resolve(true)));
    });
  }
  async function pickPort(name) {
    const used = new Set();
    try {
      for (const f of fs.readdirSync(VPS_DIR)) {
        if (f.endsWith('.state.json') && f !== name + '.state.json') {
          try {
            const st = JSON.parse(fs.readFileSync(path.join(VPS_DIR, f), 'utf8'));
            if (st && st.port && ['online', 'ligando', 'instalando', 'compilando'].includes(st.phase)) {
              used.add(st.port);
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
    let port = 3000;
    while (port < 3100) {
      if (!used.has(port) && port !== Number(process.env.PORT || 8080) &&
          await portFree(port)) return port;
      port++;
    }
    return port;
  }

  /**
   * Liga o projeto. Resolve rápido: se precisa instalar/compilar,
   * resolve { ok, phase: 'instalando' } e continua em background
   * (o painel acompanha pela fase); senão espera confirmar que o
   * processo ficou vivo e resolve erro honesto se morreu na largada.
   */
  async function start(name) {
    const dir = path.join(PROJECTS_DIR, name);
    if (!fs.existsSync(dir)) return { error: 'Projeto não encontrado' };
    if (running.has(name)) {
      const st = readState(name);
      return { ok: true, phase: (st && st.phase) || 'ligando', alreadyRunning: true };
    }
    const p = plan(dir);
    if (p.error) {
      writeState(name, { phase: 'erro', error: p.error });
      return { error: p.error };
    }
    const token = { cancelled: false, child: null };
    running.set(name, token);
    const port = await pickPort(name);
    const stepTotal = p.steps.length + 1; // + ligando
    const pipeline = (async () => {
      try {
        fixBins(p.root || dir);
        for (let i = 0; i < p.steps.length; i++) {
          const step = p.steps[i];
          const prog = { port, stepIndex: i + 1, stepTotal };
          if (step.phase === 'compilando') {
            await prepareNativeFallback(name, p.root || dir, token, prog, false);
          }
          let r = await runStep(name, p.root || dir, step, token, prog);
          // Build morreu em binário nativo que a detecção não pegou:
          // prepara o fallback WASM e tenta compilar mais uma vez.
          if (r.error && step.phase === 'compilando' && !token.cancelled &&
              /lightningcss|oxide|native binding|\.node['")]/i.test(r.error + logTail(name, 4000))) {
            appendLog(name, 'Build falhou em binário nativo — fallback WASM e nova tentativa.\n');
            const prep = await prepareNativeFallback(name, p.root || dir, token, prog, true);
            if (!prep.error && !token.cancelled) {
              r = await runStep(name, p.root || dir, step, token, prog);
            }
          }
          // Build morreu em pipe fechado/memoria (foto 2026-12-14
          // 23:10, esbuild Go no Redmi): tenta de novo leve, sozinho.
          if (r.error && step.phase === 'compilando' && step.retry &&
              !token.cancelled &&
              /closed pipe|SIGPIPE|EPIPE|out of memory|heap|JavaScript heap|Killed|código 137|code 137/i
                .test(r.error + logTail(name, 4000))) {
            appendLog(name, 'Build pesado demais pro aparelho — nova tentativa leve (sem minify).\n');
            r = await runStep(name, p.root || dir,
              { ...step, ...step.retry, heapMB: 448,
                label: 'Compilando leve (sem minify)' }, token, prog);
          }
          fixBins(p.root || dir); // bins novos do install também reparados
          if (r.cancelled || token.cancelled) {
            writeState(name, { phase: 'parado', error: null, port });
            return { cancelled: true };
          }
          if (r.error) {
            writeState(name, { phase: 'erro', error: r.error, port });
            return r;
          }
        }
        writeState(name, { phase: 'ligando', error: null, port,
          progress: { percent: null, stageLabel: 'Ligando', detail: 'começando…',
            stepIndex: stepTotal, stepTotal } });
        return await spawnStart(name, p.root || dir, p.start, port, token,
          { stepIndex: stepTotal, stepTotal });
      } catch (e) {
        writeState(name, { phase: 'erro', error: 'Falha inesperada: ' + e.message, port });
        return { error: e.message };
      } finally {
        running.delete(name);
      }
    })();
    if (p.steps.length) {
      // Install/build pode levar minutos: não segura a requisição.
      pipeline.catch(() => {});
      const first = p.steps[0];
      return { ok: true, phase: first.phase, port,
        message: first.label + ' — acompanhe pelo estado do projeto.' };
    }
    return pipeline;
  }

  function cancel(name) {
    const token = running.get(name);
    if (token) {
      token.cancelled = true;
      if (token.child) {
        // Grupo inteiro: matar so o npm deixava o node do projeto orfao
        // segurando a porta (proxima ligacao morria EADDRINUSE).
        try { process.kill(-token.child.pid, 'SIGTERM'); }
        catch (e) { try { token.child.kill('SIGTERM'); } catch (e2) {} }
      }
    }
    writeState(name, { phase: 'parado', error: null });
  }

  return { start, cancel, readState, writeState, appendLog, logTail, plan, inspect, npmCmd, npmCliPath, fixBins, parseGitProgress, parseBuildLine, countInstalled, lockTotal, nativeNeeds, applyLightningWasmShim, validDist, prepareNativeFallback, stripAnsi, lastErrorLine };
}

module.exports = { createProjectRunner };
