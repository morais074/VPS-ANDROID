// services/terminal.js — Termux dentro do app.
// Causa do EACCES (2026-12-13): child_process.exec sem `shell` usa /bin/sh,
// que NÃO existe no Android. O ambiente interno (prefixo estilo Termux)
// tem bash/pkg/git em $PREFIX/bin e o ServerService já exporta SHELL/PATH,
// mas o Node ignora $SHELL. Aqui resolvemos o shell certo e o ambiente
// completo, e automatizamos pkg/apt (install/upgrade sem perguntar).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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

// Ambiente completo do prefixo: sem isto, binarios instalados pelo pkg
// (ffmpeg, wget...) nao acham as libs e git/python/curl apontam para o
// prefixo gravado do Termux (/data/data/com.termux) e quebram.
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
    base.TERMUX_APP_PACKAGE_MANAGER = 'apt';
    // pip no aparelho de um dono so: sem trava de externally-managed.
    base.PIP_BREAK_SYSTEM_PACKAGES = '1';
    const libDir = path.join(prefix, 'lib');
    const ld = (base.LD_LIBRARY_PATH || '').split(':').filter(Boolean);
    if (!ld.includes(libDir)) ld.unshift(libDir);
    base.LD_LIBRARY_PATH = ld.join(':');
    const cert = path.join(prefix, 'etc', 'tls', 'cert.pem');
    if (fs.existsSync(cert)) {
      base.SSL_CERT_FILE = base.SSL_CERT_FILE || cert;
      base.CURL_CA_BUNDLE = base.CURL_CA_BUNDLE || cert;
      base.REQUESTS_CA_BUNDLE = base.REQUESTS_CA_BUNDLE || cert;
      base.GIT_SSL_CAINFO = base.GIT_SSL_CAINFO || cert;
      base.NODE_EXTRA_CA_CERTS = base.NODE_EXTRA_CA_CERTS || cert;
    }
    const opensslConf = path.join(prefix, 'etc', 'tls', 'openssl.cnf');
    if (fs.existsSync(opensslConf)) base.OPENSSL_CONF = base.OPENSSL_CONF || opensslConf;
    if (fs.existsSync(path.join(prefix, 'libexec', 'git-core'))) {
      base.GIT_EXEC_PATH = base.GIT_EXEC_PATH || path.join(prefix, 'libexec', 'git-core');
    }
    if (fs.existsSync(path.join(prefix, 'share', 'git-core', 'templates'))) {
      base.GIT_TEMPLATE_DIR = base.GIT_TEMPLATE_DIR || path.join(prefix, 'share', 'git-core', 'templates');
    }
    if (fs.existsSync(path.join(prefix, 'lib', 'python3.14'))) {
      base.PYTHONHOME = base.PYTHONHOME || prefix;
    }
    base.npm_config_prefix = base.npm_config_prefix || prefix;
    base.npm_config_cache = base.npm_config_cache || path.join(base.HOME, '.npm');
    base.XDG_CONFIG_HOME = base.XDG_CONFIG_HOME || path.join(base.HOME, '.config');
    base.XDG_CACHE_HOME = base.XDG_CACHE_HOME || path.join(base.HOME, '.cache');
    base.XDG_DATA_HOME = base.XDG_DATA_HOME || path.join(base.HOME, '.local', 'share');
  }
  return base;
}

// Automatiza: pkg install X -> pkg install -y X (idem upgrade/apt).
// So mexe no inicio do comando ou apos &&/;/| — nunca reescreve
// argumento entre aspas no meio de outro comando. `sudo` nao existe no
// Termux (ja e o dono do aparelho): sai fora em vez de dar not found.
function automateCommand(command) {
  return String(command)
    .replace(/(^|&&|\|\||;|\|)\s*sudo\s+/g, (m, sep) => (sep ? sep + ' ' : ''))
    .replace(
      /(^|&&|\|\||;)\s*(pkg|apt|apt-get)\s+(install|upgrade|update|remove|uninstall|reinstall|full-upgrade)\b(?![^;&|]*\s-y\b)/g,
      (m, sep, tool, verb) => (sep ? sep + ' ' : '') + tool + ' ' + verb + (verb === 'update' ? '' : ' -y'));
}

// Matriz de comandos do ambiente (prova honesta do que existe).
const COMMAND_MATRIX = [
  'bash', 'sh', 'ls', 'cp', 'mv', 'rm', 'cat', 'grep', 'sed', 'awk',
  'find', 'tar', 'gzip', 'zip', 'unzip', 'xz', 'zstd', 'curl', 'wget',
  'git', 'node', 'npm', 'npx', 'python3', 'pip', 'pip3', 'ssh', 'scp',
  'sftp', 'nano', 'less', 'ps', 'top', 'df', 'du', 'ping', 'pkg', 'apt',
  'apt-get', 'dpkg', 'ffmpeg', 'ffprobe',
];

function commandMatrix(env) {
  const e = termuxEnv(env);
  const dirs = (e.PATH || '').split(':').filter(Boolean);
  return COMMAND_MATRIX.map((name) => {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        let shim = false;
        try { shim = fs.readFileSync(candidate, 'utf8').includes('# morais-shim'); } catch (err) {}
        return { name, ok: true, path: candidate, shim };
      } catch (err) {}
    }
    return { name, ok: false, path: null, shim: false };
  });
}

function run(command, opts) {
  opts = opts || {};
  const env = termuxEnv(opts.env);
  const shell = resolveShell(env);
  const cmd = automateCommand(command);
  const isInstall = /\b(pkg|apt|apt-get|npm|pip3?)\b/.test(cmd);
  const timeout = opts.timeout || (isInstall ? 15 * 60 * 1000 : 120 * 1000);
  return new Promise((resolve) => {
    // stdin fechado: comando que pede resposta recebe EOF em vez de
    // travar ate o timeout (o painel nao tem como responder).
    const child = spawn(shell, ['-c', cmd], {
      env,
      cwd: opts.cwd || env.HOME || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let out = '';
    const cap = 2 * 1024 * 1024;
    const collect = (d) => {
      out += d;
      if (out.length > cap) out = out.slice(-cap);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
        try { child.kill('SIGKILL'); } catch (e2) {}
      }
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ output: out + '\n[falha ao rodar: ' + err.message + ']', code: 1, shell });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return resolve({ output: out + '\n[comando demorou demais e foi interrompido]', code: 124, shell });
      }
      resolve({ output: out, code: typeof code === 'number' ? code : 1, shell });
    });
  });
}

module.exports = { resolveShell, termuxEnv, automateCommand, run, prefixOf, commandMatrix, COMMAND_MATRIX };
