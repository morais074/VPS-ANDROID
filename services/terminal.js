// services/terminal.js — Termux dentro do app.
// Causa do EACCES (2026-12-13): child_process.exec sem `shell` usa /bin/sh,
// que NÃO existe no Android. O ambiente interno (prefixo estilo Termux)
// tem bash/pkg/git em $PREFIX/bin e o ServerService já exporta SHELL/PATH,
// mas o Node ignora $SHELL. Aqui resolvemos o shell certo e o ambiente
// completo, e automatizamos pkg/apt (install/upgrade sem perguntar).
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

function prefixOf(env) {
  if (env.PREFIX) return env.PREFIX;
  // Deriva do node em execução: <prefix>/bin/node -> <prefix>
  const bin = path.dirname(process.execPath);
  if (path.basename(bin) === 'bin') return path.dirname(bin);
  return null;
}

function resolveShell(env) {
  env = env || process.env;
  const candidates = [];
  if (env.SHELL) candidates.push(env.SHELL);
  const prefix = prefixOf(env);
  if (prefix) candidates.push(path.join(prefix, 'bin', 'bash'), path.join(prefix, 'bin', 'sh'));
  candidates.push('/bin/bash', '/bin/sh');
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch (e) {}
  }
  return candidates[0] || '/bin/sh';
}

function termuxEnv(env) {
  const base = { ...(env || process.env) };
  const prefix = prefixOf(base);
  if (prefix) {
    base.PREFIX = prefix;
    const binDir = path.join(prefix, 'bin');
    const parts = (base.PATH || '').split(':').filter(Boolean);
    if (!parts.includes(binDir)) parts.unshift(binDir);
    base.PATH = parts.join(':');
    base.SHELL = resolveShell(base);
    if (!base.TMPDIR) base.TMPDIR = path.join(prefix, '..', 'tmp');
    if (!base.HOME) base.HOME = path.join(prefix, '..', 'home');
    base.TERM = base.TERM || 'xterm-256color';
    // pkg/apt nunca param esperando resposta no painel.
    base.DEBIAN_FRONTEND = 'noninteractive';
  }
  return base;
}

// Automatiza: pkg install X -> pkg install -y X (idem upgrade/apt/npm -g
// já é silencioso). Só mexe no início do comando ou após &&/; — nunca
// reescreve argumento entre aspas no meio de outro comando.
function automateCommand(command) {
  return String(command).replace(
    /(^|&&|\|\||;)\s*(pkg|apt|apt-get)\s+(install|upgrade|update|remove|reinstall)\b(?![^;&|]*\s-y\b)/g,
    (m, sep, tool, verb) => (sep ? sep + ' ' : '') + tool + ' ' + verb + (verb === 'update' ? '' : ' -y'));
}

function run(command, opts) {
  opts = opts || {};
  const env = termuxEnv(opts.env);
  const shell = resolveShell(env);
  const cmd = automateCommand(command);
  const isInstall = /\b(pkg|apt|apt-get|npm|pip3?)\b/.test(cmd);
  return new Promise((resolve) => {
    exec(cmd, {
      shell,
      env,
      cwd: opts.cwd || env.HOME || process.cwd(),
      timeout: opts.timeout || (isInstall ? 15 * 60 * 1000 : 120 * 1000),
      maxBuffer: 8 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const out = (stdout || '') + (stderr || '');
      if (err && err.killed) {
        return resolve({ output: out + '\n[comando demorou demais e foi interrompido]', code: 124, shell });
      }
      resolve({ output: out, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, shell });
    });
  });
}

module.exports = { resolveShell, termuxEnv, automateCommand, run, prefixOf };
