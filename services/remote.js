// services/remote.js — acesso remoto à VPS de qualquer lugar do mundo.
//
// Principal: Cloudflare Quick Tunnel (grátis, sem conta/domínio, HTTPS
// público trycloudflare.com, sem abrir porta no roteador — funciona atrás
// de NAT e dados móveis). O link muda a cada reinício do túnel; para link
// fixo, modo "nomeado" com token + hostname do painel da Cloudflare.
// Alternativa privada: Tailscale (app nos aparelhos, rede privada, link
// estável, sem exposição pública) — configurado/guiado no painel.
//
// Segurança: o túnel expõe SOMENTE a porta do painel (127.0.0.1:PORT).
// Quem abre o link cai no login normal; opcionalmente um PIN extra é
// exigido antes de qualquer tela/API remota. Rate limit, auditoria de
// login remoto e desligamento imediato. Segredos (PIN hash, token do
// túnel nomeado, segredo de cookie) em data/remote.json chmod 600 e
// nunca devolvidos em resposta.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { qrSvg } = require('./qrcode');

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const MAX_SHARES = 5;

function parseTunnelUrl(text) {
  const matches = String(text || '').match(new RegExp(URL_RE.source, 'gi')) || [];
  for (const match of matches) {
    const url = match.toLowerCase();
    const host = url.replace('https://', '');
    // api.trycloudflare.com aparece nas mensagens de erro do cloudflared,
    // não é o link do túnel.
    if (host === 'api.trycloudflare.com' || host === 'www.trycloudflare.com') continue;
    return url;
  }
  return null;
}
function isLoopback(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return s === '127.0.0.1' || s === '::1' || s === 'localhost' || s.startsWith('127.');
}
function validHostname(host) {
  return typeof host === 'string' && host.length <= 253 &&
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host);
}
function validTailscaleHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (/\.ts\.net$/.test(h)) return validHostname(h);
  const m = h.match(/^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}
function installCommandFor(env = process.env, platform = process.platform) {
  // APK embutido: PREFIX e filesDir/usr de outro app (nao com.termux).
  // O binario Linux oficial nao roda no Android (linker/glibc) — era por
  // isso que o tunel nunca subia no Redmi. O certo e o pacote do repo
  // Termux (arm/aarch64), instalado pelo nosso gerenciador com relocacao.
  if (env.PREFIX && String(env.PREFIX) !== '/usr') {
    return { label: 'App: instalar cloudflared do repositório Termux (certo pro aparelho)', argv: ['pkg', ['install', '-y', 'cloudflared']], embedded: true };
  }
  if (platform === 'linux') {
    return { label: 'Linux: baixar binário oficial da Cloudflare', script: 'scripts/install-cloudflared.sh' };
  }
  if (platform === 'darwin') {
    return { label: 'macOS: brew install cloudflared', argv: ['brew', ['install', 'cloudflared']] };
  }
  return { label: 'instale o cloudflared manualmente', argv: null };
}

// Erro do cloudflared em portugues curto, sem despejar ingles na tela.
function friendlyTunnelError(line) {
  const s = String(line || '');
  if (/exec format|syntax error|linker|cannot execute|permission denied/i.test(s)) {
    return 'O túnel instalado não serve pra este aparelho — toque em Subir túnel de novo que ele troca pelo certo.';
  }
  if (/no such host|dial tcp|i\/o timeout|connection refused|network is unreachable/i.test(s)) {
    return 'Sem rede pra falar com a Cloudflare agora — confira o Wi-Fi/dados e tente de novo.';
  }
  if (/tls|certificate|x509/i.test(s)) {
    return 'Falha de certificado ao ligar o túnel — confira a data/hora do aparelho e tente de novo.';
  }
  if (/429|too many|rate/i.test(s)) {
    return 'A Cloudflare pediu pra esperar um pouco — tente de novo em 1 minuto.';
  }
  return s.replace(/^\S+\s+(ERR|INF|WRN)\s+/i, '').trim().slice(0, 220);
}

function createRemote(ctx, opts = {}) {
  const PORT = Number(ctx.PORT || 8080);
  const configFile = path.join(ctx.DATA_DIR, 'remote.json');
  const stateFile = path.join(ctx.DATA_DIR, 'remote-state.json');
  const logFile = path.join(ctx.LOGS_DIR, 'remote.log');
  const binDir = path.join(ctx.ROOT, '.vps', 'bin');
  const spawnImpl = opts.spawnImpl || spawn;
  const execFileImpl = opts.execFileImpl || execFile;
  const fetchImpl = opts.fetchImpl || fetch;
  const env = opts.env || process.env;

  const tunnels = new Map(); // key -> runtime
  const pinAttempts = new Map(); // ip -> [timestamps]
  let installing = false;
  let installError = null;
  let versionCache = { at: 0, value: null };

  function defaultConfig() {
    return {
      enabled: false,
      autostart: true,
      mode: 'quick', // quick | named
      hostname: '',
      tunnelToken: '',
      requirePin: false,
      pinHash: '',
      cookieSecret: '',
      tailscaleHost: '',
      shares: [], // {project, port, enabled}
    };
  }
  function readConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return { ...defaultConfig(), ...raw, shares: Array.isArray(raw.shares) ? raw.shares : [] };
    } catch (e) { return defaultConfig(); }
  }
  function writeConfig(cfg) {
    fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
    if (!cfg.cookieSecret) cfg.cookieSecret = crypto.randomBytes(32).toString('hex');
    require('./atomicjson').writeJsonAtomic(configFile, cfg, 0o600);
    return cfg;
  }
  function log(line) {
    try {
      fs.mkdirSync(ctx.LOGS_DIR, { recursive: true });
      fs.appendFileSync(logFile, new Date().toISOString() + ' ' + String(line).slice(0, 500) + '\n');
    } catch (e) {}
  }
  function saveState() {
    const state = {};
    for (const [key, t] of tunnels.entries()) {
      state[key] = { url: t.url, pid: t.child ? t.child.pid : null, startedAt: t.startedAt, target: t.target };
    }
    try {
      fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
      require('./atomicjson').writeJsonAtomic(stateFile, state, 0o600);
    } catch (e) {}
  }

  // ---------- detecção de origem / IP real ----------
  function socketIp(req) {
    return String((req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
  }
  function clientIp(req) {
    const sock = socketIp(req);
    // Nosso túnel: só confiamos no IP encaminhado com prova HMAC do token.
    if (isLoopback(sock) && opts.verifyOwnProof && opts.verifyOwnProof(req)) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim().slice(0, 64);
    }
    // cloudflared conecta via loopback e injeta CF-Connecting-IP. Só
    // confiamos no header nesse caso — direto da LAN ele é forjável.
    if (isLoopback(sock)) {
      const cf = req.headers['cf-connecting-ip'];
      if (typeof cf === 'string' && cf.trim()) return cf.trim().slice(0, 64);
      // X-Forwarded-For sem prova do nosso túnel e sem CF: NÃO confiar —
      // era forjável por qualquer cliente local e furava teto de anúncio
      // e rate limit de login rotacionando o header.
    }
    return sock;
  }
  function isRemote(req) {
    if (opts.verifyOwnProof && opts.verifyOwnProof(req)) return true;
    if (req.headers['cf-ray'] || req.headers['cf-connecting-ip']) return true;
    return !isLoopback(socketIp(req));
  }
  function isHttps(req) {
    if (opts.verifyOwnProof && opts.verifyOwnProof(req)) return req.headers['x-forwarded-proto'] === 'https';
    return req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-ray']);
  }
  function describeRequest(req) {
    return (isRemote(req) ? 'remoto' : 'local') + ' ip=' + clientIp(req);
  }

  // ---------- PIN extra para acesso remoto ----------
  function pinCookieValue(cfg) {
    const exp = Date.now() + 12 * 3600 * 1000;
    const payload = String(exp);
    const sig = crypto.createHmac('sha256', cfg.cookieSecret || 'sem-segredo').update(payload).digest('hex');
    return payload + '.' + sig;
  }
  function hasValidPinCookie(req, cfg) {
    const cookie = String(req.headers['cookie'] || '');
    const m = cookie.match(/(?:^|;\s*)vps_remote_pin=([^;]+)/);
    if (!m) return false;
    const [exp, sig] = decodeURIComponent(m[1]).split('.');
    if (!exp || !sig || Number(exp) <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', cfg.cookieSecret || 'sem-segredo').update(exp).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function pinPage(res) {
    const html = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Acesso remoto — VPS</title>' +
      '<style>body{font-family:system-ui,sans-serif;background:#f5f3ef;color:#171512;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px;box-sizing:border-box}' +
      '.card{background:#fff;border:1px solid #e8e6e1;border-radius:16px;padding:28px;max-width:380px;width:100%;box-shadow:0 12px 32px rgba(23,21,18,.08)}' +
      'h1{font-size:22px;margin:0 0 8px}p{color:#55504a;line-height:1.5}input{width:100%;height:48px;font-size:20px;letter-spacing:.35em;text-align:center;border:1px solid #d8d3ca;border-radius:10px;box-sizing:border-box}' +
      'button{width:100%;height:48px;margin-top:12px;border:0;border-radius:10px;background:#171512;color:#fff;font-weight:700;font-size:16px;cursor:pointer}' +
      '#err{color:#b42318;min-height:22px}</style></head><body><main class="card">' +
      '<h1>Acesso remoto protegido</h1><p>Digite o PIN extra da VPS para continuar. Depois dele, o painel pede seu usuário e senha normais.</p>' +
      '<form id="f"><input id="pin" inputmode="numeric" autocomplete="one-time-code" maxlength="12" aria-label="PIN" autofocus>' +
      '<button type="submit">Continuar</button><p id="err" role="alert"></p></form></main>' +
      '<script>document.getElementById("f").addEventListener("submit",async function(e){e.preventDefault();' +
      'var r=await fetch("/api/remote/pin/verify",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({pin:document.getElementById("pin").value})});' +
      'if(r.ok){location.reload()}else{var j=await r.json().catch(function(){return{}});document.getElementById("err").textContent=j.error||"PIN incorreto."}});</script>' +
      '</body></html>';
    res.writeHead(401, {
      'Content-Type': 'text/html; charset=utf-8',
      // Mesmo conjunto do painel (inclui Permissions-Policy e HSTS);
      // só o CSP é mais estrito que o do painel nesta tela.
      ...((ctx.sec && ctx.sec.SECURITY_HEADERS) || {}),
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'",
      'Cache-Control': 'no-store',
    });
    res.end(html);
  }
  // Retorna true se a requisição foi barrada pelo PIN.
  function gate(req, res, url) {
    const cfg = readConfig();
    if (url.pathname === '/api/remote/pin/verify') return false;
    if (url.pathname === '/api/stripe/webhook') return false; // assinatura HMAC própria
    // CSRF: requisição que muda estado com Origin de outro site é barrada,
    // na LAN e no remoto (antes só no remoto).
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers.origin) {
      try {
        if (new URL(req.headers.origin).host !== req.headers.host) {
          ctx.send(res, 403, { error: 'origem não permitida' });
          return true;
        }
      } catch (e) {
        ctx.send(res, 403, { error: 'origem inválida' });
        return true;
      }
    }
    if (!isRemote(req)) return false;
    if (!cfg.requirePin || !cfg.pinHash) return false;
    if (hasValidPinCookie(req, cfg)) return false;
    if (url.pathname.startsWith('/api/')) {
      ctx.send(res, 401, { error: 'remote_pin_required', message: 'Digite o PIN extra de acesso remoto.' });
    } else {
      pinPage(res);
    }
    return true;
  }
  async function pinVerify(req, res) {
    const cfg = readConfig();
    if (!cfg.requirePin || !cfg.pinHash) return ctx.send(res, 400, { error: 'PIN remoto não está ativado.' });
    const ip = clientIp(req);
    const now = Date.now();
    const recent = (pinAttempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
    if (recent.length >= 5) {
      ctx.audit(null, 'remote_pin_bloqueado', null, 'denied', describeRequest(req));
      return ctx.send(res, 429, { error: 'Muitas tentativas. Tente novamente em 15 minutos.' });
    }
    const body = await ctx.readBody(req);
    const pin = String(body.pin || '');
    if (!ctx.sec.verifyPassword(pin, cfg.pinHash)) {
      recent.push(now);
      pinAttempts.set(ip, recent);
      ctx.audit(null, 'remote_pin', null, 'fail', describeRequest(req));
      return ctx.send(res, 401, { error: 'PIN incorreto.' });
    }
    pinAttempts.delete(ip);
    if (!cfg.cookieSecret) writeConfig(cfg);
    ctx.audit(null, 'remote_pin', null, 'ok', describeRequest(req));
    const secure = isHttps(req) ? '; Secure' : '';
    return ctx.send(res, 200, { ok: true }, {
      'Set-Cookie': 'vps_remote_pin=' + encodeURIComponent(pinCookieValue(cfg)) +
        '; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200' + secure,
    });
  }

  // ---------- cloudflared: localizar, instalar, supervisionar ----------
  function findBinary() {
    const candidates = [];
    if (env.CLOUDFLARED_BIN) candidates.push(env.CLOUDFLARED_BIN);
    candidates.push(path.join(binDir, 'cloudflared'));
    if (env.PREFIX) candidates.push(path.join(env.PREFIX, 'bin', 'cloudflared'));
    candidates.push('cloudflared');
    for (const c of candidates) {
      if (c === 'cloudflared') {
        // Resolve pelo PATH sem shell.
        for (const dir of String(env.PATH || '').split(path.delimiter)) {
          const p = path.join(dir, 'cloudflared');
          try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (e) {}
        }
      } else {
        try { fs.accessSync(c, fs.constants.X_OK); return c; } catch (e) {}
      }
    }
    return null;
  }
  function binaryVersion(bin) {
    return new Promise((resolve) => {
      if (!bin) return resolve(null);
      if (Date.now() - versionCache.at < 60000) return resolve(versionCache.value);
      execFileImpl(bin, ['--version'], { timeout: 8000 }, (err, stdout) => {
        const value = err ? null : String(stdout || '').trim().split('\n')[0].slice(0, 120);
        versionCache = { at: Date.now(), value };
        resolve(value);
      });
    });
  }
  function tunnelRuntime(key) {
    if (!tunnels.has(key)) {
      tunnels.set(key, {
        key, child: null, url: null, target: null, startedAt: null,
        restarts: 0, lastError: null, stopping: false, restartTimer: null, buffer: '',
      });
    }
    return tunnels.get(key);
  }
  function startTunnel(key, target, cfg) {
    const t = tunnelRuntime(key);
    if (t.child) return t;
    const bin = findBinary();
    if (!bin) {
      t.lastError = 'cloudflared não instalado — toque em Instalar cloudflared.';
      return t;
    }
    const isPanel = key === 'panel';
    let args;
    const childEnv = { ...env };
    // Ambiente do APK: Go precisa de HOME/TMPDIR gravaveis e do CA bundle
    // do prefixo (sem isso o TLS pra Cloudflare falha no Android).
    if (env.PREFIX && String(env.PREFIX) !== '/usr') {
      const prefix = String(env.PREFIX);
      if (!childEnv.HOME) childEnv.HOME = path.join(prefix, '..', 'home');
      childEnv.TMPDIR = path.join(prefix, 'tmp');
      try { fs.mkdirSync(childEnv.TMPDIR, { recursive: true }); } catch (e) {}
      const ca = path.join(prefix, 'etc', 'tls', 'cert.pem');
      if (!childEnv.SSL_CERT_FILE && fs.existsSync(ca)) childEnv.SSL_CERT_FILE = ca;
    }
    // http2 em vez de QUIC/UDP: rede movel/NAT do Redmi derruba UDP e o
    // tunel ficava ligando pra sempre sem gerar link.
    if (isPanel && cfg.mode === 'named') {
      if (!cfg.tunnelToken || !validHostname(cfg.hostname)) {
        t.lastError = 'Modo nomeado precisa de token e hostname configurados.';
        return t;
      }
      args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run'];
      childEnv.TUNNEL_TOKEN = cfg.tunnelToken; // nunca no argv/log
      t.url = 'https://' + cfg.hostname.toLowerCase();
    } else {
      args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', target];
      t.url = null;
    }
    t.target = target;
    t.stopping = false;
    t.buffer = '';
    log('ligando túnel ' + key + ' -> ' + target + (isPanel && cfg.mode === 'named' ? ' (nomeado)' : ' (quick)'));
    let child;
    try {
      child = spawnImpl(bin, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      t.lastError = 'falha ao iniciar cloudflared: ' + e.message;
      scheduleRestart(key, target);
      return t;
    }
    t.child = child;
    t.startedAt = Date.now();
    const onData = (chunk) => {
      const text = String(chunk);
      t.buffer = (t.buffer + text).slice(-8000);
      if (!t.url) {
        const found = parseTunnelUrl(t.buffer);
        if (found) {
          t.url = found;
          t.lastError = null;
          log('túnel ' + key + ' online: ' + found);
          saveState();
        }
      }
      const errLine = text.split('\n').find((l) => /\b(ERR|error|failed)\b/i.test(l));
      if (errLine && !t.url) t.lastError = friendlyTunnelError(errLine);
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (e) => { t.lastError = 'cloudflared: ' + e.message; });
    child.on('exit', (code, signal) => {
      const wasStopping = t.stopping;
      t.child = null;
      t.url = isPanel && cfg.mode === 'named' ? t.url : null;
      t.startedAt = null;
      saveState();
      log('túnel ' + key + ' parou (code=' + code + ' signal=' + signal + (wasStopping ? ', desligamento pedido' : '') + ')');
      if (!wasStopping) {
        if (!t.lastError) t.lastError = 'cloudflared caiu (código ' + code + ') — reiniciando sozinho.';
        else if (!/reiniciando/.test(t.lastError)) t.lastError += ' — reiniciando sozinho.';
        scheduleRestart(key, target);
      }
    });
    saveState();
    return t;
  }
  function scheduleRestart(key, target) {
    const t = tunnelRuntime(key);
    if (t.restartTimer || t.stopping) return;
    const cfg = readConfig();
    const stillWanted = key === 'panel'
      ? cfg.enabled
      : cfg.shares.some((s) => 'project:' + s.project === key && s.enabled);
    if (!stillWanted) return;
    t.restarts += 1;
    const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(4, t.restarts - 1)));
    t.restartTimer = setTimeout(() => {
      t.restartTimer = null;
      const fresh = readConfig();
      const wanted = key === 'panel'
        ? fresh.enabled
        : fresh.shares.some((s) => 'project:' + s.project === key && s.enabled);
      if (wanted && !t.child) startTunnel(key, target, fresh);
    }, delay);
    if (t.restartTimer.unref) t.restartTimer.unref();
  }
  function stopTunnel(key) {
    const t = tunnelRuntime(key);
    t.stopping = true;
    if (t.restartTimer) { clearTimeout(t.restartTimer); t.restartTimer = null; }
    if (t.child) {
      try { t.child.kill('SIGTERM'); } catch (e) {}
      const child = t.child;
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 4000).unref?.();
    }
    t.url = null;
    t.startedAt = null;
    saveState();
    log('túnel ' + key + ' desligado');
  }
  function stopAll() {
    for (const key of Array.from(tunnels.keys())) stopTunnel(key);
  }
  function syncTunnels() {
    const cfg = readConfig();
    if (cfg.enabled) startTunnel('panel', 'http://127.0.0.1:' + PORT, cfg);
    else stopTunnel('panel');
    const wanted = new Set();
    for (const share of cfg.shares) {
      if (!share.enabled) continue;
      const key = 'project:' + share.project;
      wanted.add(key);
      startTunnel(key, 'http://127.0.0.1:' + share.port, cfg);
    }
    for (const key of Array.from(tunnels.keys())) {
      if (key.startsWith('project:') && !wanted.has(key)) stopTunnel(key);
    }
  }
  function autostart() {
    const cfg = readConfig();
    if (cfg.enabled && cfg.autostart) {
      log('autostart do acesso remoto (vps start / boot do servidor)');
      syncTunnels();
    }
  }

  async function install(user) {
    if (installing) return { ok: false, error: 'Instalação já em andamento.' };
    const existing = findBinary();
    if (existing) {
      versionCache = { at: 0, value: null };
      if (await binaryVersion(existing)) return { ok: true, already: true };
      // Binario presente mas nao roda (Linux glibc baixado no Android,
      // arch errada, arquivo cortado): apaga o nosso e instala o certo.
      log('cloudflared presente mas nao executa (' + existing + ') — trocando');
      if (existing.startsWith(binDir)) { try { fs.unlinkSync(existing); } catch (e) {} }
    }
    const cmd = installCommandFor(env);
    installing = true;
    installError = null;
    log('instalando cloudflared: ' + cmd.label);
    try {
      if (cmd.embedded) {
        // Direto pelo gerenciador proprio (reloca o .deb do Termux pro
        // prefixo do APK) — sem depender de shim/PATH.
        const termuxpkg = opts.termuxpkg || require('./termuxpkg');
        await termuxpkg.installPackages(['cloudflared'], env, (m) => log('pkg: ' + m), { reinstall: true });
      } else await new Promise((resolve, reject) => {
        const done = (err, stdout, stderr) => {
          if (err) reject(new Error(String(stderr || stdout || err.message).slice(-500)));
          else resolve();
        };
        if (cmd.script) {
          execFileImpl('bash', [path.join(ctx.ROOT, cmd.script)], { timeout: 300000, env }, done);
        } else if (cmd.argv) {
          execFileImpl(cmd.argv[0], cmd.argv[1], { timeout: 300000, env }, done);
        } else {
          reject(new Error(cmd.label));
        }
      });
      versionCache = { at: 0, value: null };
      const bin = findBinary();
      if (!bin) throw new Error('instalador terminou, mas o cloudflared não foi encontrado');
      if (!(await binaryVersion(bin))) throw new Error('cloudflared instalou mas não executa neste aparelho (' + bin + ')');
      ctx.audit(user, 'remote_install', 'cloudflared', 'ok', cmd.label);
      log('cloudflared instalado');
      syncTunnels();
      return { ok: true };
    } catch (e) {
      installError = e.message;
      ctx.audit(user, 'remote_install', 'cloudflared', 'fail', e.message.slice(0, 300));
      log('falha ao instalar cloudflared: ' + e.message);
      return { ok: false, error: 'Não consegui instalar: ' + e.message };
    } finally {
      installing = false;
    }
  }

  function tunnelStatus(t, cfg) {
    const running = Boolean(t && t.child);
    return {
      running,
      online: Boolean(running && t.url),
      url: running ? t.url : null,
      qrSvg: running && t.url ? safeQr(t.url) : null,
      target: t ? t.target : null,
      pid: t && t.child ? t.child.pid : null,
      startedAt: t && t.startedAt ? new Date(t.startedAt).toISOString() : null,
      uptimeSec: t && t.startedAt ? Math.floor((Date.now() - t.startedAt) / 1000) : null,
      restarts: t ? t.restarts : 0,
      lastError: t ? t.lastError : null,
      mode: cfg.mode,
    };
  }
  function safeQr(url) {
    try { return qrSvg(url); } catch (e) { return null; }
  }
  async function status() {
    const cfg = readConfig();
    const bin = findBinary();
    const panel = tunnelStatus(tunnels.get('panel'), cfg);
    const shares = cfg.shares.map((s) => ({
      project: s.project,
      port: s.port,
      enabled: Boolean(s.enabled),
      ...tunnelStatus(tunnels.get('project:' + s.project), cfg),
    }));
    const tailscaleUrl = cfg.tailscaleHost ? 'http://' + cfg.tailscaleHost + ':' + PORT : null;
    const version = await binaryVersion(bin);
    return {
      provider: 'cloudflare',
      // Presente mas nao executa = nao instalado (painel reinstala).
      installed: Boolean(bin && version),
      broken: Boolean(bin && !version),
      binary: bin,
      version,
      installing,
      installError,
      installHint: installCommandFor(env).label,
      enabled: Boolean(cfg.enabled),
      autostart: Boolean(cfg.autostart),
      mode: cfg.mode,
      hostname: cfg.hostname || '',
      namedConfigured: Boolean(cfg.tunnelToken && cfg.hostname),
      requirePin: Boolean(cfg.requirePin),
      pinConfigured: Boolean(cfg.pinHash),
      panel,
      shares,
      tailscale: {
        host: cfg.tailscaleHost || '',
        url: tailscaleUrl,
        qrSvg: tailscaleUrl ? safeQr(tailscaleUrl) : null,
      },
      comparison: [
        { name: 'Cloudflare Tunnel', price: 'grátis', access: 'link HTTPS público (login + PIN protegem)', stableUrl: 'quick: muda a cada reinício; nomeado: fixo com seu domínio', needs: 'nada no aparelho de quem acessa' },
        { name: 'Tailscale', price: 'grátis (plano pessoal)', access: 'rede privada, só seus aparelhos', stableUrl: 'fixo (IP 100.x / MagicDNS)', needs: 'app + conta em cada aparelho; no Android usa a VPN do sistema' },
      ],
      warnings: [
        'Quem tiver o link público chega na tela de login — nunca compartilhe o link nem a senha.',
        'Link quick muda quando o túnel reinicia; copie o link novo no painel.',
        'Desligar aqui corta o acesso na hora.',
      ],
    };
  }

  function validateShare(body, cfg) {
    const project = String(body.project || '').trim();
    const port = Number(body.port);
    if (!ctx.validName(project)) return { error: 'Projeto inválido.' };
    const exists = ctx.listProjects().some((p) => p.name === project);
    if (!exists) return { error: 'Projeto não encontrado: ' + project };
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return { error: 'Porta inválida (1024 a 65535).' };
    if (port === PORT) return { error: 'Essa é a porta do painel — ela já é o túnel principal.' };
    const others = cfg.shares.filter((s) => s.project !== project);
    if (others.length >= MAX_SHARES) return { error: 'Limite de ' + MAX_SHARES + ' projetos compartilhados.' };
    if (others.some((s) => Number(s.port) === port)) return { error: 'Já existe um compartilhamento nessa porta.' };
    return { share: { project, port, enabled: body.enabled !== false } };
  }

  async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/remote/')) return false;
    if (!ctx.requireAdmin(authUser, res, pathname)) return true;

    if (pathname === '/api/remote/status' && req.method === 'GET') {
      ctx.send(res, 200, await status());
      return true;
    }
    if (pathname === '/api/remote/install' && req.method === 'POST') {
      const result = await install(authUser);
      ctx.send(res, result.ok ? 200 : 400, { ...result, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/enable' && req.method === 'POST') {
      const cfg = readConfig();
      if (cfg.mode === 'named' && (!cfg.tunnelToken || !validHostname(cfg.hostname))) {
        ctx.send(res, 400, { error: 'Modo nomeado: configure hostname e token antes de ligar.' });
        return true;
      }
      cfg.enabled = true;
      writeConfig(cfg);
      syncTunnels();
      ctx.audit(authUser, 'remote_enable', cfg.mode, 'ok', describeRequest(req));
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/disable' && req.method === 'POST') {
      const cfg = readConfig();
      cfg.enabled = false;
      writeConfig(cfg);
      stopTunnel('panel');
      ctx.audit(authUser, 'remote_disable', null, 'ok', describeRequest(req));
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/config' && req.method === 'POST') {
      const body = await ctx.readBody(req);
      const cfg = readConfig();
      if (typeof body.autostart === 'boolean') cfg.autostart = body.autostart;
      if (body.mode != null) {
        if (!['quick', 'named'].includes(body.mode)) { ctx.send(res, 400, { error: 'Modo inválido (quick ou named).' }); return true; }
        cfg.mode = body.mode;
      }
      if (body.hostname != null) {
        const host = String(body.hostname).trim().toLowerCase();
        if (host && !validHostname(host)) { ctx.send(res, 400, { error: 'Hostname inválido (ex: vps.seudominio.com).' }); return true; }
        cfg.hostname = host;
      }
      if (typeof body.tunnelToken === 'string' && body.tunnelToken.trim()) {
        cfg.tunnelToken = body.tunnelToken.trim();
      }
      if (body.clearTunnelToken === true) cfg.tunnelToken = '';
      if (body.tailscaleHost != null) {
        const host = String(body.tailscaleHost).trim().toLowerCase();
        if (host && !validTailscaleHost(host)) {
          ctx.send(res, 400, { error: 'Host Tailscale inválido (IP 100.x ou nome .ts.net).' });
          return true;
        }
        cfg.tailscaleHost = host;
      }
      writeConfig(cfg);
      if (cfg.enabled) { stopTunnel('panel'); syncTunnels(); }
      ctx.audit(authUser, 'remote_config', cfg.mode, 'ok', 'autostart=' + cfg.autostart);
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/pin' && req.method === 'POST') {
      const body = await ctx.readBody(req);
      const cfg = readConfig();
      if (body.requirePin === false) {
        cfg.requirePin = false;
        writeConfig(cfg);
        ctx.audit(authUser, 'remote_pin_config', null, 'ok', 'PIN extra desligado');
        ctx.send(res, 200, { ok: true, status: await status() });
        return true;
      }
      const pin = String(body.pin || '');
      if (!/^\d{6,12}$/.test(pin)) {
        ctx.send(res, 400, { error: 'PIN precisa ter de 6 a 12 dígitos.' });
        return true;
      }
      cfg.pinHash = ctx.sec.hashPassword(pin);
      cfg.requirePin = true;
      cfg.cookieSecret = crypto.randomBytes(32).toString('hex'); // invalida cookies antigos
      writeConfig(cfg);
      ctx.audit(authUser, 'remote_pin_config', null, 'ok', 'PIN extra ligado/atualizado');
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/shares' && req.method === 'POST') {
      const body = await ctx.readBody(req);
      const cfg = readConfig();
      const { share, error } = validateShare(body, cfg);
      if (error) { ctx.send(res, 400, { error }); return true; }
      cfg.shares = cfg.shares.filter((s) => s.project !== share.project);
      cfg.shares.push(share);
      writeConfig(cfg);
      syncTunnels();
      ctx.audit(authUser, 'remote_share', share.project, 'ok', 'porta ' + share.port + ' enabled=' + share.enabled);
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    const shareMatch = pathname.match(/^\/api\/remote\/shares\/([^/]+)$/);
    if (shareMatch && req.method === 'DELETE') {
      const project = decodeURIComponent(shareMatch[1]);
      const cfg = readConfig();
      cfg.shares = cfg.shares.filter((s) => s.project !== project);
      writeConfig(cfg);
      stopTunnel('project:' + project);
      ctx.audit(authUser, 'remote_share_delete', project, 'ok');
      ctx.send(res, 200, { ok: true, status: await status() });
      return true;
    }
    if (pathname === '/api/remote/tailscale/check' && req.method === 'POST') {
      const cfg = readConfig();
      if (!cfg.tailscaleHost) { ctx.send(res, 400, { error: 'Configure o host Tailscale primeiro.' }); return true; }
      const target = 'http://' + cfg.tailscaleHost + ':' + PORT + '/api/auth/status';
      try {
        const r = await fetchImpl(target, { signal: AbortSignal.timeout(6000) });
        const j = await r.json().catch(() => ({}));
        const ok = r.ok && typeof j.authenticated === 'boolean';
        ctx.send(res, 200, {
          ok,
          url: 'http://' + cfg.tailscaleHost + ':' + PORT,
          message: ok
            ? 'Painel respondeu pelo endereço Tailscale.'
            : 'Algo respondeu, mas não parece o painel (HTTP ' + r.status + ').',
        });
      } catch (e) {
        ctx.send(res, 200, {
          ok: false,
          url: 'http://' + cfg.tailscaleHost + ':' + PORT,
          message: 'Não consegui alcançar esse endereço a partir da VPS: ' + e.message +
            '. Confira se o app Tailscale está ligado no aparelho e se o host está certo.',
        });
      }
      return true;
    }
    ctx.send(res, 404, { error: 'Rota remota não encontrada: ' + pathname });
    return true;
  }

  return {
    handler,
    gate,
    pinVerify,
    status,
    autostart,
    stopAll,
    syncTunnels,
    clientIp,
    isRemote,
    isHttps,
    describeRequest,
    readConfig,
    _tunnels: tunnels,
  };
}

module.exports = { createRemote, parseTunnelUrl, validHostname, validTailscaleHost, installCommandFor, isLoopback, friendlyTunnelError };
