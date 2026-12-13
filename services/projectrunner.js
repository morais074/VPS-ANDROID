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
  const { PROJECTS_DIR, LOGS_DIR, VPS_DIR, DATA_DIR, PANEL_PORT } = ctx;
  const running = new Map(); // name -> { cancelled: boolean }

  const pidFile = (name) => path.join(VPS_DIR, name + '.pid');
  const stateFile = (name) => path.join(VPS_DIR, name + '.state.json');
  const logFile = (name) => path.join(LOGS_DIR, name + '.log');

  function readState(name) {
    try { return JSON.parse(fs.readFileSync(stateFile(name), 'utf8')); }
    catch (e) { return null; }
  }
  function writeState(name, state) {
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
  function lastErrorLine(name) {
    const lines = logTail(name, 8000).split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/error|erro|falha|exception|not found|ENOENT|EADDRINUSE/i.test(lines[i])) {
        return lines[i].slice(0, 300);
      }
    }
    return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
  }

  // Binários do prefixo embutido (APK) ou do PATH (Termux/PC).
  function prefixBin(bin) {
    const prefix = process.env.PREFIX;
    if (prefix) {
      const p = path.join(prefix, 'bin', bin);
      if (fs.existsSync(p)) return p;
    }
    return bin;
  }
  // npm NUNCA pelo shebang: node + npm-cli.js direto.
  function npmCmd(args) {
    const prefix = process.env.PREFIX;
    if (prefix) {
      const cli = path.join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (fs.existsSync(cli)) return { cmd: process.execPath, args: [cli, ...args] };
    }
    // Fora do APK (Termux/PC): npm do PATH, mas ainda sem depender de
    // shebang quebrado quando o npm-cli.js é achável ao lado do node.
    const beside = path.join(path.dirname(process.execPath),
      '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(beside)) return { cmd: process.execPath, args: [beside, ...args] };
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      try {
        const real = fs.realpathSync(path.join(dir, 'npm'));
        if (real.endsWith('npm-cli.js')) return { cmd: process.execPath, args: [real, ...args] };
      } catch (e) {}
    }
    return { cmd: 'npm', args };
  }

  function plan(dir) {
    const has = (f) => fs.existsSync(path.join(dir, f));
    let pkg = null;
    if (has('package.json')) {
      try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); }
      catch (e) { return { error: 'package.json inválido: ' + e.message }; }
    }
    const steps = [];
    if (pkg) {
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (Object.keys(deps).length && !has('node_modules')) {
        steps.push({ phase: 'instalando', label: 'Instalando dependências (npm install)',
          ...npmCmd(['install', '--no-audit', '--no-fund']) });
      }
      if (pkg.scripts && pkg.scripts.build && !has('dist')) {
        steps.push({ phase: 'compilando', label: 'Compilando (npm run build)',
          ...npmCmd(['run', 'build']) });
      }
    }
    let start = null;
    if (has('start.sh')) start = { cmd: prefixBin('bash'), args: ['start.sh'] };
    else if (pkg && pkg.scripts && pkg.scripts.start) start = npmCmd(['start']);
    else if (has('server-app.js')) start = { cmd: process.execPath, args: ['server-app.js'] };
    else if (has('server.js')) start = { cmd: process.execPath, args: ['server.js'] };
    else if (has('index.js')) start = { cmd: process.execPath, args: ['index.js'] };
    else if (has('main.py')) start = { cmd: prefixBin('python3'), args: ['main.py'] };
    else if (has('app.py')) start = { cmd: prefixBin('python3'), args: ['app.py'] };
    if (!start) {
      return { error: 'Não sei como iniciar este projeto (sem start.sh, package.json com start, server-app.js ou main.py)' };
    }
    return { steps, start };
  }

  // Roda um passo (install/build) até o fim. Nunca lança.
  function runStep(name, dir, step, token) {
    return new Promise((resolve) => {
      appendLog(name, '\n[' + new Date().toISOString() + '] ' + step.label + '...\n');
      let child;
      try {
        const logFd = fs.openSync(logFile(name), 'a');
        child = spawn(step.cmd, step.args, {
          cwd: dir, stdio: ['ignore', logFd, logFd],
          env: { ...terminalSvc.termuxEnv(process.env), CI: '1' },
        });
        fs.closeSync(logFd);
      } catch (e) {
        appendLog(name, 'Falha ao rodar ' + step.label + ': ' + e.message + '\n');
        return resolve({ error: step.label + ' falhou: ' + e.message });
      }
      token.child = child;
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
      }, 30 * 60 * 1000);
      child.on('error', (e) => {
        clearTimeout(timer);
        appendLog(name, 'Erro em ' + step.label + ': ' + e.message + '\n');
        resolve({ error: step.label + ' falhou: ' + e.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (token.cancelled) return resolve({ cancelled: true });
        if (code !== 0) {
          const why = lastErrorLine(name);
          appendLog(name, step.label + ' saiu com código ' + code + '\n');
          return resolve({ error: step.label + ' falhou (código ' + code + ')' + (why ? ': ' + why : '') });
        }
        resolve({ ok: true });
      });
    });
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

  function spawnStart(name, dir, start, port, token) {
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
      writeState(name, { phase: 'online', pid: child.pid, port, error: null });
      appendLog(name, '\n[' + new Date().toISOString() + '] ' + name +
        ' iniciado (pid ' + child.pid + ', porta ' + port + ')\n');
      child.unref();
      // Confirma que continua vivo; se morrer na largada, o 'exit' acima
      // resolve com o motivo em vez de fingir que ligou.
      setTimeout(() => done({ ok: true, pid: child.pid, port, phase: 'online' }), 3000).unref();
    });
  }

  // Porta livre a partir de 3000 (painel fica no 8080).
  function pickPort(name) {
    const used = new Set();
    try {
      for (const f of fs.readdirSync(VPS_DIR)) {
        if (f.endsWith('.state.json') && f !== name + '.state.json') {
          try {
            const st = JSON.parse(fs.readFileSync(path.join(VPS_DIR, f), 'utf8'));
            if (st && st.port && st.phase === 'online') used.add(st.port);
          } catch (e) {}
        }
      }
    } catch (e) {}
    let port = 3000;
    while (used.has(port) || port === Number(process.env.PORT || 8080)) port++;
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
    const port = pickPort(name);
    const pipeline = (async () => {
      try {
        for (const step of p.steps) {
          writeState(name, { phase: step.phase, error: null, port });
          const r = await runStep(name, dir, step, token);
          if (r.cancelled || token.cancelled) {
            writeState(name, { phase: 'parado', error: null, port });
            return { cancelled: true };
          }
          if (r.error) {
            writeState(name, { phase: 'erro', error: r.error, port });
            return r;
          }
        }
        writeState(name, { phase: 'ligando', error: null, port });
        return await spawnStart(name, dir, p.start, port, token);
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
      if (token.child) { try { token.child.kill('SIGTERM'); } catch (e) {} }
    }
    writeState(name, { phase: 'parado', error: null });
  }

  return { start, cancel, readState, logTail, plan, npmCmd };
}

module.exports = { createProjectRunner };
