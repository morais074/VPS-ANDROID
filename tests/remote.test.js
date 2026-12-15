// tests/remote.test.js — acesso remoto: túnel, PIN, shares, QR, segurança.
// Usa um cloudflared falso (script local) — nenhum túnel real é aberto.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const sec = require('../services/security');
const { createRemote, parseTunnelUrl, validHostname, validTailscaleHost, installCommandFor, friendlyTunnelError } = require('../services/remote');
const { qrMatrix, qrSvg } = require('../services/qrcode');

let pass = 0;
function ok(name, cond) {
  assert(cond, name);
  pass++;
  console.log('PASS', name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // ---- unidades ----
  ok('parseia URL trycloudflare', parseTunnelUrl('INF https://Quiet-Marble.trycloudflare.com pronto') === 'https://quiet-marble.trycloudflare.com');
  ok('sem URL retorna null', parseTunnelUrl('nada aqui') === null);
  ok('api.trycloudflare.com do erro não vira link', parseTunnelUrl('Post "https://api.trycloudflare.com/tunnel": tls erro') === null);
  ok('hostname válido', validHostname('vps.morais.com.br') && !validHostname('-mal.com') && !validHostname('sem-ponto'));
  ok('host Tailscale válido', validTailscaleHost('100.64.1.2') && validTailscaleHost('aparelho.tail123.ts.net'));
  ok('host Tailscale inválido recusado', !validTailscaleHost('8.8.8.8') && !validTailscaleHost('100.200.1.1'));
  ok('instalação Termux usa pkg', installCommandFor({ PREFIX: '/data/data/com.termux/files/usr' }).argv[0] === 'pkg');
  ok('APK embutido (PREFIX outro app) usa pacote Termux, nao binario Linux', (() => { const c = installCommandFor({ PREFIX: '/data/user/0/br.morais.vps/files/usr' }, 'linux'); return c.embedded === true && c.argv[0] === 'pkg' && !c.script; })());
  ok('erro exec format vira portugues curto', /não serve pra este aparelho/.test(friendlyTunnelError('ERR exec format error')));
  ok('erro de rede vira portugues curto', /Sem rede/.test(friendlyTunnelError('ERR dial tcp: lookup api: no such host')));
  const qr = qrMatrix('https://quiet-marble-otter.trycloudflare.com');
  ok('QR gera matriz da versão certa', qr.version === 4 && qr.matrix.length === 33);
  ok('QR SVG gerado localmente, sem recurso externo', qrSvg('https://x.trycloudflare.com').startsWith('<svg') && !qrSvg('https://x.trycloudflare.com').includes('href='));

  // ---- ambiente falso ----
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-remote-test-'));
  const dataDir = path.join(root, 'data');
  const logsDir = path.join(root, 'logs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  const fakeBin = path.join(root, 'cloudflared');
  fs.writeFileSync(fakeBin, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "cloudflared version 2026.1.0 (fake)"; exit 0; fi',
    'echo "INF Your quick Tunnel has been created! Visit it at https://teste-remoto.trycloudflare.com" >&2',
    'while true; do sleep 1; done',
    '',
  ].join('\n'));
  fs.chmodSync(fakeBin, 0o755);

  const audits = [];
  const ctx = {
    ROOT: root, DATA_DIR: dataDir, LOGS_DIR: logsDir, PORT: 18080, sec,
    send(res, code, obj, extra) {
      res.statusCode = code;
      res.headers = extra || {};
      res.body = typeof obj === 'string' ? obj : JSON.stringify(obj);
      res.ended = true;
    },
    async readBody(req) { return req.body || {}; },
    requireAdmin(user, res) {
      if (user && user.role === 'admin') return true;
      this.send(res, 403, { error: 'admin' });
      return false;
    },
    audit(user, action, target, result, detail) { audits.push({ action, target, result, detail }); },
    listProjects: () => [{ name: 'loja', online: true }],
    validName: (n) => /^[A-Za-z0-9._-]+$/.test(n || ''),
  };
  const remote = createRemote(ctx, { env: { ...process.env, CLOUDFLARED_BIN: fakeBin } });
  const admin = { id: 1, username: 'dono', role: 'admin' };
  function fakeReq(method, pathname, body, headers, remoteAddress) {
    return {
      method, body: body || {}, headers: headers || {},
      socket: { remoteAddress: remoteAddress || '127.0.0.1' },
      url: pathname,
    };
  }
  function fakeRes() {
    return {
      statusCode: null, headers: {}, body: '', ended: false,
      writeHead(code, headers) { this.statusCode = code; this.headers = headers || {}; },
      end(body) { this.body = body || ''; this.ended = true; },
    };
  }
  async function call(method, pathname, body, user) {
    const req = fakeReq(method, pathname, body);
    const res = fakeRes();
    await remote.handler(req, res, new URL('http://localhost' + pathname), user || admin);
    return { res, json: JSON.parse(res.body || '{}') };
  }

  let r = await call('GET', '/api/remote/status', {}, { id: 2, username: 'comum', role: 'user' });
  ok('status exige admin', r.res.statusCode === 403);

  r = await call('GET', '/api/remote/status');
  ok('status inicial honesto (instalado, desligado)', r.json.installed && !r.json.enabled && !r.json.panel.online);

  r = await call('POST', '/api/remote/enable');
  ok('ligar túnel aceito', r.res.statusCode === 200 && r.json.status.enabled);
  await sleep(300);
  r = await call('GET', '/api/remote/status');
  ok('URL pública capturada do cloudflared', r.json.panel.url === 'https://teste-remoto.trycloudflare.com');
  ok('QR do link gerado localmente', typeof r.json.panel.qrSvg === 'string' && r.json.panel.qrSvg.includes('<svg'));
  ok('alvo é só o painel em loopback', r.json.panel.target === 'http://127.0.0.1:18080');
  ok('status não vaza segredos', !JSON.stringify(r.json).includes('cookieSecret') && !JSON.stringify(r.json).includes('pinHash'));

  // PIN extra
  r = await call('POST', '/api/remote/pin', { pin: '123' });
  ok('PIN curto recusado', r.res.statusCode === 400);
  r = await call('POST', '/api/remote/pin', { pin: '123456' });
  ok('PIN definido', r.res.statusCode === 200 && r.json.status.requirePin);
  const cfgMode = (fs.statSync(path.join(dataDir, 'remote.json')).mode & 0o777).toString(8);
  ok('remote.json em modo 600', cfgMode === '600');

  const remoteHeaders = { 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.9', host: 'teste-remoto.trycloudflare.com' };
  let gateRes = fakeRes();
  let blocked = remote.gate(fakeReq('GET', '/', {}, remoteHeaders), gateRes, new URL('http://x/'));
  ok('remoto sem PIN cai na tela do PIN', blocked && gateRes.statusCode === 401 && gateRes.body.includes('PIN extra'));
  gateRes = fakeRes();
  blocked = remote.gate(fakeReq('GET', '/api/projects', {}, remoteHeaders), gateRes, new URL('http://x/api/projects'));
  ok('API remota sem PIN retorna 401', blocked && JSON.parse(gateRes.body).error === 'remote_pin_required');
  gateRes = fakeRes();
  blocked = remote.gate(fakeReq('GET', '/', {}, {}), gateRes, new URL('http://x/'));
  ok('acesso local não pede PIN', !blocked);
  gateRes = fakeRes();
  blocked = remote.gate(
    fakeReq('POST', '/api/projects', {}, { ...remoteHeaders, origin: 'https://site-malicioso.example' }),
    gateRes, new URL('http://x/api/projects'));
  ok('POST remoto com Origin estranho é barrado (CSRF)', blocked && gateRes.statusCode === 403);

  let pinRes = fakeRes();
  await remote.pinVerify(fakeReq('POST', '/api/remote/pin/verify', { pin: '000000' }, remoteHeaders), pinRes);
  ok('PIN errado recusado', pinRes.statusCode === 401);
  pinRes = fakeRes();
  await remote.pinVerify(fakeReq('POST', '/api/remote/pin/verify', { pin: '123456' }, remoteHeaders), pinRes);
  ok('PIN certo libera com cookie seguro', pinRes.statusCode === 200 && String(pinRes.headers['Set-Cookie']).includes('HttpOnly'));
  const cookie = String(pinRes.headers['Set-Cookie']).split(';')[0];
  gateRes = fakeRes();
  blocked = remote.gate(fakeReq('GET', '/', {}, { ...remoteHeaders, cookie }), gateRes, new URL('http://x/'));
  ok('cookie do PIN passa pelo gate', !blocked);
  ok('auditoria registra PIN remoto', audits.some((a) => a.action === 'remote_pin' && a.result === 'ok' && /remoto/.test(a.detail || '')));

  // Shares por projeto
  r = await call('POST', '/api/remote/shares', { project: 'loja', port: 18080 });
  ok('share na porta do painel recusado', r.res.statusCode === 400);
  r = await call('POST', '/api/remote/shares', { project: 'inexistente', port: 3000 });
  ok('share de projeto inexistente recusado', r.res.statusCode === 400);
  r = await call('POST', '/api/remote/shares', { project: 'loja', port: 3000, enabled: true });
  ok('share criado', r.res.statusCode === 200 && r.json.status.shares.length === 1);
  await sleep(300);
  r = await call('GET', '/api/remote/status');
  ok('share ganha o próprio link', r.json.shares[0].url === 'https://teste-remoto.trycloudflare.com' && r.json.shares[0].target === 'http://127.0.0.1:3000');

  // Tailscale
  r = await call('POST', '/api/remote/config', { tailscaleHost: '8.8.8.8' });
  ok('host Tailscale público recusado', r.res.statusCode === 400);
  r = await call('POST', '/api/remote/config', { tailscaleHost: '100.64.1.2' });
  ok('link privado Tailscale montado', r.json.status.tailscale.url === 'http://100.64.1.2:18080');

  // Desligar corta na hora
  r = await call('POST', '/api/remote/disable');
  ok('desligar painel remoto', r.res.statusCode === 200 && !r.json.status.enabled && !r.json.status.panel.url);
  remote.stopAll();
  await sleep(200);
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n' + pass + ' PASS, 0 FAIL');
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
