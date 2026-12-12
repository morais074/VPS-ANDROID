// services/owntunnel.js — NOSSO túnel: relay próprio, link fixo, sem mensalidade.
//
// Como funciona (física da internet, sem mágica): quem está atrás de NAT/CGNAT
// não recebe conexão de fora. Então o aparelho central disca PARA FORA até um
// relay com endereço público fixo e mantém a conexão aberta; o relay recebe o
// visitante (cliente na Bélgica, por exemplo) e devolve o pedido por essa
// conexão já aberta. O link é fixo porque o endereço do relay é fixo.
//
// O relay é software nosso (este arquivo, Node puro, zero dependência) e roda
// em qualquer lugar com IP público: VM gratuita (Oracle Always Free), um
// aparelho com IP público, etc. Sem domínio, o link fixo é IP:porta ou um
// subdomínio gratuito apontando pro relay; com domínio próprio (único custo
// opcional, ~R$40/ano .com.br) vira https://app.seudominio.com.br.
//
// Segurança: cliente autentica no relay com token (comparação em tempo
// constante); rotas só apontam para 127.0.0.1:<porta> no aparelho central;
// pedidos remotos chegam ao painel marcados com prova HMAC do token, então o
// PIN extra, o login, o rate limit e a auditoria existentes continuam valendo
// e ninguém na rede local consegue forjar "sou remoto".
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { qrSvg } = require('./qrcode');
const { SECURITY_HEADERS } = require('./security');
// Páginas de erro do relay público levam os mesmos headers do painel
// (CSP/nosniff/frame/HSTS) — antes saíam peladas (checklist Pierre).

const MAX_FRAME = 8 * 1024 * 1024;
const MAX_ROUTES = 20;

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function remoteProof(token) {
  return crypto.createHmac('sha256', String(token || '')).update('morais-remote-v1').digest('hex');
}
function validHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h || h.length > 253) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h.split('.').every((n) => Number(n) <= 255);
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) || h === 'localhost';
}
function validRoute(r) {
  if (!r || typeof r !== 'object') return null;
  const name = String(r.name || '').trim().slice(0, 60);
  const host = String(r.host || '*').trim().toLowerCase();
  const pathPrefix = String(r.pathPrefix || '/').trim() || '/';
  const port = Number(r.port);
  if (host !== '*' && !validHost(host)) return null;
  if (!pathPrefix.startsWith('/') || pathPrefix.includes('..') || pathPrefix.length > 120) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { name: name || (host + pathPrefix), host, pathPrefix, port, stripPrefix: r.stripPrefix !== false && pathPrefix !== '/' };
}
function pickRoute(routes, hostHeader, urlPath) {
  const host = String(hostHeader || '').split(':')[0].toLowerCase();
  let best = null;
  for (const r of routes || []) {
    if (r.host !== '*' && r.host !== host) continue;
    if (!urlPath.startsWith(r.pathPrefix)) continue;
    const score = (r.host === host ? 1000 : 0) + r.pathPrefix.length;
    if (!best || score > best.score) best = { route: r, score };
  }
  return best ? best.route : null;
}

// ---------- enquadramento binário multiplexado ----------
// Frame: [4B tamanho total][2B tamanho do header][header JSON][payload]
function encodeFrame(header, payload) {
  const h = Buffer.from(JSON.stringify(header), 'utf8');
  const p = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)) : Buffer.alloc(0);
  const buf = Buffer.alloc(4 + 2 + h.length + p.length);
  buf.writeUInt32BE(2 + h.length + p.length, 0);
  buf.writeUInt16BE(h.length, 4);
  h.copy(buf, 6);
  p.copy(buf, 6 + h.length);
  return buf;
}
class FrameParser {
  constructor(onFrame, onError) { this.buf = Buffer.alloc(0); this.onFrame = onFrame; this.onError = onError; }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 4) return;
      const total = this.buf.readUInt32BE(0);
      if (total > MAX_FRAME || total < 2) { this.onError(new Error('frame inválido')); return; }
      if (this.buf.length < 4 + total) return;
      const hLen = this.buf.readUInt16BE(4);
      let header;
      try { header = JSON.parse(this.buf.slice(6, 6 + hLen).toString('utf8')); }
      catch (e) { this.onError(new Error('header inválido')); return; }
      const payload = this.buf.slice(6 + hLen, 4 + total);
      this.buf = this.buf.slice(4 + total);
      this.onFrame(header, payload);
    }
  }
}

// ---------- RELAY (roda no endereço público fixo) ----------
function createRelay(opts = {}) {
  const token = String(opts.token || '');
  if (token.length < 24) throw new Error('token do relay precisa ter pelo menos 24 caracteres');
  const publicPort = Number(opts.publicPort || 443);
  const controlPort = Number(opts.controlPort || 7443);
  const tlsOpts = opts.tlsCert && opts.tlsKey
    ? { cert: fs.readFileSync(opts.tlsCert), key: fs.readFileSync(opts.tlsKey) } : null;
  const log = opts.log || ((m) => console.log('[relay]', m));
  let client = null; // {socket, routes, since, send}
  let seq = 0;
  const pending = new Map(); // id -> {res, socket(upg), timer}

  function failPending(msg) {
    for (const [id, p] of pending.entries()) {
      clearTimeout(p.timer);
      try {
        if (p.res && !p.res.headersSent) { p.res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS }); p.res.end(msg); }
        else if (p.res) p.res.destroy();
        if (p.socket) p.socket.destroy();
      } catch (e) {}
      pending.delete(id);
    }
  }

  const controlServer = (tlsOpts ? tls : net).createServer(tlsOpts || {}, (socket) => {
    socket.setNoDelay(true);
    let authed = false;
    const parser = new FrameParser((header, payload) => {
      if (!authed) {
        if (header.t !== 'hello' || !timingSafeEqualStr(header.token, token)) {
          log('cliente recusado: token inválido de ' + socket.remoteAddress);
          socket.destroy();
          return;
        }
        const routes = (Array.isArray(header.routes) ? header.routes : []).map(validRoute).filter(Boolean).slice(0, MAX_ROUTES);
        if (!routes.length) { socket.destroy(); return; }
        authed = true;
        if (client) { try { client.socket.destroy(); } catch (e) {} }
        client = {
          socket, routes, since: Date.now(),
          send: (h, p) => { try { socket.write(encodeFrame(h, p)); } catch (e) {} },
        };
        client.send({ t: 'welcome', routes: routes.map((r) => ({ host: r.host, pathPrefix: r.pathPrefix, name: r.name })) });
        log('aparelho central conectado de ' + socket.remoteAddress + ' rotas=' + routes.map((r) => r.host + r.pathPrefix + '->:' + r.port).join(', '));
        return;
      }
      const p = pending.get(header.id);
      if (header.t === 'pong') return;
      if (!p) return;
      if (header.t === 'res') {
        clearTimeout(p.timer);
        const headers = { ...(header.headers || {}) };
        delete headers['transfer-encoding'];
        delete headers['connection'];
        try { p.res.writeHead(header.status || 502, headers); } catch (e) {}
      } else if (header.t === 'data') {
        if (p.res) { try { p.res.write(payload); } catch (e) {} }
        if (p.socket) { try { p.socket.write(payload); } catch (e) {} }
      } else if (header.t === 'end') {
        clearTimeout(p.timer);
        pending.delete(header.id);
        try { if (p.res) p.res.end(); if (p.socket) p.socket.end(); } catch (e) {}
      } else if (header.t === 'err') {
        clearTimeout(p.timer);
        pending.delete(header.id);
        try {
          if (p.res && !p.res.headersSent) { p.res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS }); p.res.end('Aplicativo indisponível no aparelho central.'); }
          else if (p.res) p.res.destroy();
          if (p.socket) p.socket.destroy();
        } catch (e) {}
      }
    }, () => socket.destroy());
    socket.on('data', (c) => parser.push(c));
    socket.on('error', () => {});
    socket.on('close', () => {
      if (client && client.socket === socket) {
        client = null;
        log('aparelho central desconectou');
        failPending('Aparelho central offline. Tente novamente em instantes.');
      }
    });
  });

  function publicHandler(req, res) {
    if (!client) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '30', ...SECURITY_HEADERS });
      return res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Offline</title>' +
        '<body style="font-family:system-ui;background:#f5f3ef;color:#171512;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">' +
        '<main style="background:#fff;border:1px solid #e8e6e1;border-radius:16px;padding:28px;max-width:420px">' +
        '<h1>Servidor temporariamente offline</h1><p>O aparelho central está desligado ou sem internet. O link continua o mesmo — tente de novo em instantes.</p></main>');
    }
    const rawPath = String(req.url || '/').split('?')[0];
    const urlPath = rawPath.replace(/^\/t\/[A-Za-z0-9_-]{16,}(?=\/|$)/, '') || '/';
    const route = pickRoute(client.routes, req.headers.host, urlPath);
    if (!route) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS }); return res.end('Não encontrado'); }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (pending.delete(id)) { try { res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS }); res.end('Tempo esgotado'); } catch (e) {} }
    }, 120000);
    pending.set(id, { res, timer });
    const headers = { ...req.headers };
    headers['x-morais-remote'] = '1';
    headers['x-morais-remote-proof'] = remoteProof(token);
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';
    headers['x-forwarded-proto'] = tlsOpts ? 'https' : (req.headers['x-forwarded-proto'] || 'http');
    headers['x-forwarded-host'] = req.headers.host || '';
    client.send({ t: 'req', id, method: req.method, url: req.url, headers, route });
    req.on('data', (c) => client && client.send({ t: 'data', id }, c));
    req.on('end', () => client && client.send({ t: 'end', id }));
    req.on('error', () => client && client.send({ t: 'abort', id }));
    res.on('close', () => { if (pending.delete(id)) client && client.send({ t: 'abort', id }); });
  }
  const publicServer = tlsOpts ? https.createServer(tlsOpts, publicHandler) : http.createServer(publicHandler);
  publicServer.on('upgrade', (req, socket, head) => {
    if (!client) { socket.destroy(); return; }
    const rawPath = String(req.url || '/').split('?')[0];
    const urlPath = rawPath.replace(/^\/t\/[A-Za-z0-9_-]{16,}(?=\/|$)/, '') || '/';
    const route = pickRoute(client.routes, req.headers.host, urlPath);
    if (!route) { socket.destroy(); return; }
    const id = ++seq;
    pending.set(id, { socket, timer: setTimeout(() => {}, 0) });
    const headers = { ...req.headers, 'x-morais-remote': '1', 'x-morais-remote-proof': remoteProof(token),
      'x-forwarded-for': req.socket.remoteAddress || '', 'x-forwarded-proto': tlsOpts ? 'https' : 'http' };
    client.send({ t: 'upgrade', id, method: req.method, url: req.url, headers, route });
    if (head && head.length) client.send({ t: 'data', id }, head);
    socket.on('data', (c) => client && client.send({ t: 'data', id }, c));
    socket.on('close', () => { pending.delete(id); client && client.send({ t: 'abort', id }); });
    socket.on('error', () => {});
  });

  return {
    listen() {
      return Promise.all([
        new Promise((r) => controlServer.listen(controlPort, () => r(controlServer.address().port))),
        new Promise((r) => publicServer.listen(publicPort, () => r(publicServer.address().port))),
      ]).then(([cp, pp]) => { log('relay no ar: público :' + pp + (tlsOpts ? ' (HTTPS)' : ' (HTTP — ponha TLS/domínio para HTTPS)') + ', controle :' + cp); return { controlPort: cp, publicPort: pp }; });
    },
    close() {
      failPending('relay encerrando');
      if (client) try { client.socket.destroy(); } catch (e) {}
      return Promise.all([
        new Promise((r) => controlServer.close(() => r())),
        new Promise((r) => publicServer.close(() => r())),
      ]);
    },
    status() { return { clientConnected: Boolean(client), since: client ? client.since : null, routes: client ? client.routes : [] }; },
    _servers: { controlServer, publicServer },
  };
}

// ---------- CLIENTE (roda no aparelho central, dentro da VPS) ----------
function createOwnTunnel(ctx, opts = {}) {
  const configFile = path.join(ctx.DATA_DIR, 'owntunnel.json');
  const logFile = path.join(ctx.LOGS_DIR, 'owntunnel.log');
  let socket = null;
  let connected = false;
  let connectedSince = null;
  let lastError = null;
  let reconnectTimer = null;
  let reconnects = 0;
  let stopping = false;
  const streams = new Map(); // id -> {req} ou {socket}

  function defaultConfig() {
    return {
      enabled: false, autostart: true,
      relayHost: '', relayPort: 7443, relayTls: true,
      token: '', publicHost: '', publicScheme: 'https',
      // Link fixo só no plano mais caro; nos outros, link temporário que expira.
      gatingEnabled: true,
      tempHours: { free: 2, essencial: 24, pro: 72 },
      regenCooldownHours: { free: 24, essencial: 12, pro: 6 },
      tempLink: null, // {tokenHash, tier, createdAt, expiresAt, lastRegenAt}
      routes: [{ name: 'Painel VPS', host: '*', pathPrefix: '/painel', port: ctx.PORT, stripPrefix: true },
               { name: 'Quadro', host: '*', pathPrefix: '/quadro', port: 3000, stripPrefix: true },
               { name: 'Raiz (painel)', host: '*', pathPrefix: '/', port: ctx.PORT, stripPrefix: false }],
    };
  }
  function readConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return { ...defaultConfig(), ...raw, routes: Array.isArray(raw.routes) && raw.routes.length ? raw.routes : defaultConfig().routes };
    } catch (e) { return defaultConfig(); }
  }
  function writeConfig(cfg) {
    fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
    require('./atomicjson').writeJsonAtomic(configFile, cfg, 0o600);
    return cfg;
  }
  function log(line) {
    try { fs.mkdirSync(ctx.LOGS_DIR, { recursive: true }); fs.appendFileSync(logFile, new Date().toISOString() + ' ' + String(line).slice(0, 500) + '\n'); } catch (e) {}
  }
  function send(header, payload) { if (socket && connected) { try { socket.write(encodeFrame(header, payload)); } catch (e) {} } }

  function handleRequest(header) {
    const cfg = readConfig();
    const gate = gateRequest(cfg, header);
    if (gate.blocked) {
      const html = Buffer.from(upgradePage('Plano atual: ' + (gate.plan.name || gate.plan.tier) + '.'), 'utf8');
      send({ t: 'res', id: header.id, status: 402, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      send({ t: 'data', id: header.id }, html);
      send({ t: 'end', id: header.id });
      log('link temporário expirado/ausente — página de upgrade servida (plano ' + gate.plan.tier + ')');
      return;
    }
    header = { ...header, url: gate.url };
    const route = validRoute(header.route);
    if (!route) { send({ t: 'err', id: header.id }); return; }
    let targetPath = header.url || '/';
    if (route.stripPrefix && route.pathPrefix !== '/') {
      targetPath = targetPath.slice(route.pathPrefix.length) || '/';
      if (!targetPath.startsWith('/')) targetPath = '/' + targetPath;
    }
    const headers = { ...(header.headers || {}) };
    delete headers['transfer-encoding'];
    const req = http.request({
      host: '127.0.0.1', port: route.port, method: header.method, path: targetPath, headers,
    }, (res) => {
      send({ t: 'res', id: header.id, status: res.statusCode, headers: res.headers });
      res.on('data', (c) => send({ t: 'data', id: header.id }, c));
      res.on('end', () => { streams.delete(header.id); send({ t: 'end', id: header.id }); });
      res.on('error', () => { streams.delete(header.id); send({ t: 'err', id: header.id }); });
    });
    req.on('error', () => { streams.delete(header.id); send({ t: 'err', id: header.id }); });
    streams.set(header.id, { req });
  }
  function handleUpgrade(header) {
    const route = validRoute(header.route);
    if (!route) { send({ t: 'err', id: header.id }); return; }
    let targetPath = header.url || '/';
    if (route.stripPrefix && route.pathPrefix !== '/') {
      targetPath = targetPath.slice(route.pathPrefix.length) || '/';
      if (!targetPath.startsWith('/')) targetPath = '/' + targetPath;
    }
    const sock = net.connect(route.port, '127.0.0.1', () => {
      const lines = [header.method + ' ' + targetPath + ' HTTP/1.1'];
      for (const [k, v] of Object.entries(header.headers || {})) lines.push(k + ': ' + v);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    sock.on('data', (c) => send({ t: 'data', id: header.id }, c));
    sock.on('end', () => { streams.delete(header.id); send({ t: 'end', id: header.id }); });
    sock.on('error', () => { streams.delete(header.id); send({ t: 'err', id: header.id }); });
    streams.set(header.id, { socket: sock });
  }

  function connect() {
    const cfg = readConfig();
    if (!cfg.enabled || stopping || socket) return;
    if (!validHost(cfg.relayHost) || !cfg.token) { lastError = 'Configure o endereço do relay e o token.'; return; }
    const routes = cfg.routes.map(validRoute).filter(Boolean);
    log('conectando no relay ' + cfg.relayHost + ':' + cfg.relayPort);
    const onConnect = () => {
      socket.write(encodeFrame({ t: 'hello', token: cfg.token, routes }));
    };
    socket = cfg.relayTls
      ? tls.connect({ host: cfg.relayHost, port: cfg.relayPort, servername: cfg.relayHost }, onConnect)
      : net.connect(cfg.relayPort, cfg.relayHost, onConnect);
    socket.setNoDelay(true);
    const parser = new FrameParser((header, payload) => {
      if (header.t === 'welcome') {
        connected = true; connectedSince = Date.now(); lastError = null;
        log('nosso túnel online — link fixo: ' + publicUrl(cfg));
        return;
      }
      if (header.t === 'ping') { send({ t: 'pong' }); return; }
      if (header.t === 'req') return handleRequest(header);
      if (header.t === 'upgrade') return handleUpgrade(header);
      const s = streams.get(header.id);
      if (!s) return;
      if (header.t === 'data') { if (s.req) s.req.write(payload); if (s.socket) s.socket.write(payload); }
      else if (header.t === 'end') { if (s.req) s.req.end(); }
      else if (header.t === 'abort') {
        streams.delete(header.id);
        if (s.req) s.req.destroy();
        if (s.socket) s.socket.destroy();
      }
    }, () => { try { socket.destroy(); } catch (e) {} });
    socket.on('data', (c) => parser.push(c));
    socket.on('error', (e) => { lastError = e.message; });
    socket.on('close', () => {
      const was = connected;
      socket = null; connected = false; connectedSince = null;
      for (const s of streams.values()) { if (s.req) s.req.destroy(); if (s.socket) s.socket.destroy(); }
      streams.clear();
      if (!stopping && readConfig().enabled) {
        reconnects += 1;
        const delay = Math.min(60000, 2000 * Math.pow(2, Math.min(5, reconnects - 1)));
        log('túnel caiu' + (was ? '' : ' (não conectou)') + ' — reconectando em ' + Math.round(delay / 1000) + 's');
        reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
        if (reconnectTimer.unref) reconnectTimer.unref();
      }
    });
  }
  function disconnect() {
    stopping = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (socket) { try { socket.destroy(); } catch (e) {} socket = null; }
    connected = false; connectedSince = null;
    stopping = false;
  }
  function publicUrl(cfg) {
    if (!cfg.publicHost) return null;
    return (cfg.publicScheme || 'https') + '://' + cfg.publicHost;
  }
  // ---------- plano: link fixo só no topo; resto expira ----------
  function planState() {
    let p = null;
    try { p = ctx.getPlanState ? ctx.getPlanState() : null; } catch (e) {}
    if (!p) p = { tier: 'free', name: 'Free', amount: 0, status: 'none' };
    const fixedLink = p.tier === 'master';
    return { ...p, fixedLink };
  }
  function tempLinkInfo(cfg) {
    if (!cfg.tempLink) return null;
    const left = Math.max(0, Math.floor((cfg.tempLink.expiresAt - Date.now()) / 1000));
    return {
      tier: cfg.tempLink.tier,
      createdAt: new Date(cfg.tempLink.createdAt).toISOString(),
      expiresAt: new Date(cfg.tempLink.expiresAt).toISOString(),
      secondsLeft: left, expired: left <= 0,
      url: cfg.publicHost && cfg.tempLink.token
        ? (cfg.publicScheme || 'https') + '://' + cfg.publicHost + '/t/' + cfg.tempLink.token + '/'
        : null,
    };
  }
  function upgradePage(resInfo) {
    const html = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Link expirado</title>' +
      '<style>body{font-family:system-ui,sans-serif;background:#f5f3ef;color:#171512;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:20px;box-sizing:border-box}' +
      '.card{background:#fff;border:1px solid #e8e6e1;border-radius:16px;padding:28px;max-width:440px;width:100%}' +
      'h1{font-size:24px;margin:0 0 10px}p{color:#55504a;line-height:1.55}</style></head><body><main class="card">' +
      '<h1>Este link expirou</h1><p>Nos planos abaixo do Master, o link de acesso é temporário e expira. ' +
      'Gere um novo link no painel ou faça upgrade para o plano Master e tenha o <b>link fixo permanente</b>, que nunca muda e nunca expira.</p>' +
      (resInfo ? '<p>' + resInfo + '</p>' : '') +
      '<p><button id="adbtn" style="background:#171512;color:#fff;border:0;border-radius:10px;padding:12px 18px;font-size:15px;cursor:pointer">Assistir anúncio: +20 minutos</button></p><p id="admsg"></p>' +
      '<script>document.getElementById("adbtn").onclick=async()=>{const r=await fetch("/api/ads/claim",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({app:"vps-link"})});const d=await r.json();document.getElementById("admsg").textContent=d.message||d.error||"";if(d.link&&d.link.url)setTimeout(()=>location.href=d.link.url,900);};</script>' +
      '</main></body></html>';
    return html;
  }
  // Retorna null se pode passar (com url reescrita) ou {blocked:true} se expirou/sem link.
  function gateRequest(cfg, header) {
    if (!cfg.gatingEnabled) return { url: header.url };
    const route = validRoute(header.route);
    if (route && /painel/i.test(route.name)) return { url: header.url }; // painel do dono: login+PIN protegem
    const plan = planState();
    if (plan.fixedLink) return { url: header.url };
    const m = String(header.url || '').match(/^\/t\/([A-Za-z0-9_-]{16,})((?:\/.*)?)$/);
    const tl = cfg.tempLink;
    if (m && tl && tl.token && timingSafeEqualStr(m[1], tl.token) && tl.expiresAt > Date.now()) {
      return { url: m[2] || '/' };
    }
    return { blocked: true, plan };
  }

  function status() {
    const cfg = readConfig();
    const url = publicUrl(cfg);
    return {
      enabled: Boolean(cfg.enabled), autostart: Boolean(cfg.autostart),
      connected, connectedSince, reconnects, lastError,
      relayHost: cfg.relayHost || '', relayPort: cfg.relayPort, relayTls: Boolean(cfg.relayTls),
      tokenConfigured: Boolean(cfg.token),
      publicHost: cfg.publicHost || '', publicUrl: url,
      qrSvg: url ? (() => { try { return qrSvg(url); } catch (e) { return null; } })() : null,
      routes: cfg.routes.map(validRoute).filter(Boolean),
      gatingEnabled: Boolean(cfg.gatingEnabled),
      plan: planState(),
      tempHours: cfg.tempHours,
      regenCooldownHours: cfg.regenCooldownHours,
      tempLink: tempLinkInfo(cfg),
      fixedLink: planState().fixedLink,
      explanation: 'Link fixo: o endereço é do nosso relay e nunca muda. O aparelho central disca para fora; cliente de qualquer país entra pelo mesmo link e cai no login do aplicativo.',
    };
  }
  function verifyProof(req) {
    const cfg = readConfig();
    if (!cfg.token) return false;
    return timingSafeEqualStr(req.headers['x-morais-remote-proof'], remoteProof(cfg.token));
  }
  async function handler(req, res, url, authUser) {
    if (!url.pathname.startsWith('/api/owntunnel/')) return false;
    if (!ctx.requireAdmin(authUser, res, url.pathname)) return true;
    if (url.pathname === '/api/owntunnel/status' && req.method === 'GET') { ctx.send(res, 200, status()); return true; }
    if (url.pathname === '/api/owntunnel/config' && req.method === 'POST') {
      const body = await ctx.readBody(req);
      const cfg = readConfig();
      if (typeof body.autostart === 'boolean') cfg.autostart = body.autostart;
      if (body.relayHost != null) {
        const h = String(body.relayHost).trim().toLowerCase();
        if (h && !validHost(h)) { ctx.send(res, 400, { error: 'Endereço do relay inválido.' }); return true; }
        cfg.relayHost = h;
      }
      if (body.relayPort != null) {
        const p = Number(body.relayPort);
        if (!Number.isInteger(p) || p < 1 || p > 65535) { ctx.send(res, 400, { error: 'Porta do relay inválida.' }); return true; }
        cfg.relayPort = p;
      }
      if (typeof body.relayTls === 'boolean') cfg.relayTls = body.relayTls;
      if (typeof body.token === 'string' && body.token.trim()) {
        if (body.token.trim().length < 24) { ctx.send(res, 400, { error: 'Token precisa ter pelo menos 24 caracteres.' }); return true; }
        cfg.token = body.token.trim();
      }
      if (body.generateToken === true) cfg.token = crypto.randomBytes(32).toString('hex');
      if (body.publicHost != null) {
        const h = String(body.publicHost).trim().toLowerCase();
        if (h && !validHost(h) && !/^[a-z0-9.-]+:\d+$/.test(h)) { ctx.send(res, 400, { error: 'Link público inválido (ex: app.seudominio.com.br).' }); return true; }
        cfg.publicHost = h;
      }
      if (body.publicScheme != null) {
        if (!['https', 'http'].includes(body.publicScheme)) { ctx.send(res, 400, { error: 'Esquema inválido.' }); return true; }
        cfg.publicScheme = body.publicScheme;
      }
      if (typeof body.gatingEnabled === 'boolean') cfg.gatingEnabled = body.gatingEnabled;
      if (body.tempHours && typeof body.tempHours === 'object') {
        for (const k of ['free', 'essencial', 'pro']) {
          const v = Number(body.tempHours[k]);
          if (Number.isFinite(v) && v > 0 && v <= 24 * 365) cfg.tempHours[k] = v;
        }
      }
      if (body.regenCooldownHours && typeof body.regenCooldownHours === 'object') {
        for (const k of ['free', 'essencial', 'pro']) {
          const v = Number(body.regenCooldownHours[k]);
          if (Number.isFinite(v) && v >= 0 && v <= 24 * 30) cfg.regenCooldownHours[k] = v;
        }
      }
      if (Array.isArray(body.routes)) {
        const routes = body.routes.map(validRoute).filter(Boolean).slice(0, MAX_ROUTES);
        if (!routes.length) { ctx.send(res, 400, { error: 'Pelo menos uma rota válida é necessária.' }); return true; }
        cfg.routes = routes;
      }
      writeConfig(cfg);
      ctx.audit(authUser, 'owntunnel_config', cfg.relayHost || null, 'ok', 'rotas=' + cfg.routes.length);
      if (cfg.enabled) { disconnect(); connect(); }
      // Token gerado volta UMA vez para ele colar no relay; depois nunca mais.
      ctx.send(res, 200, { ok: true, status: status(), ...(body.generateToken ? { generatedToken: cfg.token } : {}) });
      return true;
    }
    if (url.pathname === '/api/owntunnel/enable' && req.method === 'POST') {
      const cfg = readConfig();
      if (!validHost(cfg.relayHost) || !cfg.token) { ctx.send(res, 400, { error: 'Configure relay e token antes de ligar.' }); return true; }
      cfg.enabled = true; writeConfig(cfg); connect();
      ctx.audit(authUser, 'owntunnel_enable', cfg.relayHost, 'ok');
      ctx.send(res, 200, { ok: true, status: status() });
      return true;
    }
    if (url.pathname === '/api/owntunnel/temp-link/regenerate' && req.method === 'POST') {
      const cfg = readConfig();
      const plan = planState();
      if (plan.fixedLink) { ctx.send(res, 400, { error: 'Plano Master já tem link fixo permanente — não precisa gerar link temporário.' }); return true; }
      const tier = ['free', 'essencial', 'pro'].includes(plan.tier) ? plan.tier : 'free';
      const cooldownMs = (cfg.regenCooldownHours[tier] || 0) * 3600 * 1000;
      const last = cfg.tempLink && cfg.tempLink.lastRegenAt;
      if (last && Date.now() - last < cooldownMs && cfg.tempLink.expiresAt > Date.now()) {
        const waitMin = Math.ceil((cooldownMs - (Date.now() - last)) / 60000);
        ctx.send(res, 429, { error: 'Aguarde ' + waitMin + ' min para gerar outro link neste plano, ou faça upgrade para o Master (link fixo).', retryAfterMin: waitMin });
        return true;
      }
      const hours = cfg.tempHours[tier] || 2;
      cfg.tempLink = {
        token: crypto.randomBytes(18).toString('base64url'),
        tier, createdAt: Date.now(), lastRegenAt: Date.now(),
        expiresAt: Date.now() + hours * 3600 * 1000,
      };
      writeConfig(cfg);
      ctx.audit(authUser, 'owntunnel_temp_link', tier, 'ok', 'validade ' + hours + 'h');
      ctx.send(res, 200, { ok: true, status: status() });
      return true;
    }
    if (url.pathname === '/api/owntunnel/disable' && req.method === 'POST') {
      const cfg = readConfig();
      cfg.enabled = false; writeConfig(cfg); disconnect();
      ctx.audit(authUser, 'owntunnel_disable', null, 'ok');
      ctx.send(res, 200, { ok: true, status: status() });
      return true;
    }
    ctx.send(res, 404, { error: 'Rota não encontrada: ' + url.pathname });
    return true;
  }
  function autostart() {
    const cfg = readConfig();
    if (cfg.enabled && cfg.autostart) connect();
  }
  function extendTempLink(minutes) {
    const cfg = readConfig(); const now = Date.now();
    if (!cfg.tempLink || cfg.tempLink.expiresAt <= now) {
      const plan = planState();
      cfg.tempLink = { token: crypto.randomBytes(18).toString('base64url'), tier: plan.tier, createdAt: now, lastRegenAt: cfg.tempLink ? cfg.tempLink.lastRegenAt : 0, expiresAt: now + minutes * 60e3, viaAd: true };
    } else cfg.tempLink.expiresAt += minutes * 60e3; // empilha +20 sobre +20
    writeConfig(cfg); return tempLinkInfo(cfg);
  }
  return { handler, status, autostart, stopAll: disconnect, verifyProof, readConfig, extendTempLink, _connect: connect };
}

module.exports = { createRelay, createOwnTunnel, encodeFrame, FrameParser, pickRoute, validRoute, validHost, remoteProof };
