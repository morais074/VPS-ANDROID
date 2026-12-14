'use strict';
// Entrar em outro aparelho: Supabase (mock) + pareamento local.
// Garante: segredo nunca volta na API, config 600, sync sem material de
// senha, código uso único/expira/queima, rate limit por IP, revogar
// derruba a sessão.
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const sec = require('../services/security');
const { createAccountSync } = require('../services/accountsync');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const jwt = (role) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ role, iss: 'supabase' }) + '.assinatura-fake';
};
const ANON = jwt('anon');
const SERVICE = jwt('service_role');

function makeSvc(fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-sync-'));
  let nowMs = Date.now();
  const users = { wenderson: { id: 1, username: 'wenderson', role: 'admin', password_hash: sec.hashPassword('Senha123') } };
  const sessions = new Map();
  const audits = [];
  let last = null;
  const ctx = {
    send: (res, code, obj, extra) => { last = { code, obj, extra }; },
    readBody: async (req) => req._body || {},
    requireAdmin: (u, res, what) => {
      if (u && u.role === 'admin') return true;
      ctx.send(res, 403, { error: 'acesso negado pela política' });
      return false;
    },
    audit: (u, action, target, result, detail) => audits.push({ action, target, result, detail }),
    DATA_DIR: dir,
    db: {
      getUserByUsername: (name) => users[name] || null,
      createSession: (hash, userId, expiresAt) => sessions.set(hash, { userId, expiresAt }),
      deleteSession: (hash) => sessions.delete(hash),
    },
    sec,
    getClientIp: (req) => req._ip || '203.0.113.9',
    sessionCookie: (req, token) => 'vps_session=' + token + '; HttpOnly; Path=/',
    getTunnelUrl: () => 'https://vps.exemplo.com',
  };
  const svc = createAccountSync(ctx, { fetchImpl, now: () => nowMs });
  const admin = { id: 1, username: 'wenderson', role: 'admin' };
  const call = async (method, pathname, body, user, ip) => {
    last = null;
    const req = { method, headers: {}, _body: body, _ip: ip, socket: {} };
    const handled = await svc.handler(req, {}, new URL('http://x' + pathname), user === undefined ? admin : user);
    return { handled, ...last };
  };
  return { svc, dir, call, sessions, audits, advance: (ms) => { nowMs += ms; } };
}

(async () => {
  const calls = [];
  const fetchOk = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 201, json: async () => [] };
  };
  const t = makeSvc(fetchOk);

  // guarda admin: comum e anônimo não veem status/config
  let r = await t.call('GET', '/api/accountsync/status', null, { id: 2, username: 'comum', role: 'user' });
  ok(r.code === 403, 'status exige admin');
  r = await t.call('POST', '/api/accountsync/pairing', {}, null);
  ok(r.code === 403, 'gerar código exige admin');

  // validação: URL interna/http e chaves trocadas são recusadas
  r = await t.call('POST', '/api/accountsync/config', { url: 'http://169.254.169.254', anonKey: ANON });
  ok(r.code === 400, 'URL fora de https://*.supabase.co recusada (anti-SSRF)');
  r = await t.call('POST', '/api/accountsync/config', { url: 'https://abc.supabase.co', anonKey: SERVICE });
  ok(r.code === 400 && /service_role/.test(r.obj.error), 'service_role no campo anon recusada');
  r = await t.call('POST', '/api/accountsync/config', { url: 'https://abc.supabase.co', anonKey: ANON, serviceKey: ANON });
  ok(r.code === 400, 'anon no campo service_role recusada');

  // conectar (anon + service): sync + ping acontecem, segredo não volta
  r = await t.call('POST', '/api/accountsync/config',
    { url: 'https://abc.supabase.co/', anonKey: ANON, serviceKey: SERVICE, label: 'VPS do Wenderson' });
  ok(r.code === 200 && r.obj.sync.ok && r.obj.ping.ok, 'conectar sincroniza registro e pinga');
  const statusText = JSON.stringify(r.obj);
  ok(!statusText.includes(ANON) && !statusText.includes(SERVICE), 'chaves não voltam na resposta de config/status');
  ok(r.obj.status.hasAnonKey && r.obj.status.hasServiceKey && r.obj.status.syncMode === 'service',
    'status só devolve booleanos das chaves');
  const mode = (fs.statSync(path.join(t.dir, 'accountsync.json')).mode & 0o777).toString(8);
  ok(mode === '600', 'accountsync.json em modo 600');

  // payload do sync: só identidade pública, zero material de senha
  const upsert = calls.find((c) => c.url.includes('/rest/v1/vps_devices?on_conflict=device_id'));
  ok(Boolean(upsert), 'sync usa PostgREST upsert em vps_devices');
  ok(upsert.init.headers.apikey === SERVICE, 'escrita usa service_role (RLS default-deny barra anon)');
  const payload = JSON.parse(upsert.init.body);
  ok(!/password|senha|hash/i.test(JSON.stringify(payload)), 'payload sem senha/hash');
  ok(payload.tunnel_url === 'https://vps.exemplo.com' && payload.admin_username === 'wenderson'
    && /^[0-9a-f]{64}$/.test(payload.public_key_fingerprint) && payload.label === 'VPS do Wenderson',
    'payload tem link, admin, fingerprint e nome');
  const keepalive = calls.find((c) => c.url.includes('/rest/v1/vps_keepalive'));
  ok(Boolean(keepalive) && keepalive.init.method === 'POST', 'keepalive grava ping com service_role');

  // pareamento: gerar -> código/QR/link; metadados na nuvem sem código
  calls.length = 0;
  r = await t.call('POST', '/api/accountsync/pairing', { label: 'Celular novo' });
  ok(r.code === 201 && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(r.obj.code), 'código gerado no formato XXXXX-XXXXX');
  ok(r.obj.qrSvg && r.obj.qrSvg.includes('<svg') && r.obj.pairUrl.includes('/?parear=' + r.obj.code),
    'QR e link de pareamento gerados');
  const pairMeta = calls.find((c) => c.url.includes('/rest/v1/vps_pairing'));
  ok(Boolean(pairMeta) && !pairMeta.init.body.includes(r.obj.code.replace('-', ''))
    && !/code/i.test(pairMeta.init.body), 'nuvem recebe só metadados, sem código/hash do código');
  const code = r.obj.code;

  // senha errada não entra nem queima de primeira; certa entra e emite sessão
  r = await t.call('POST', '/api/accountsync/pair', { code, username: 'wenderson', password: 'Errada123' }, null);
  ok(r.code === 401 && t.sessions.size === 0, 'senha errada não pareia');
  r = await t.call('POST', '/api/accountsync/pair', { code, username: 'wenderson', password: 'Senha123', label: 'Celular novo' }, null);
  ok(r.code === 200 && r.obj.token && t.sessions.size === 1, 'código + senha do admin emite sessão');
  ok(r.extra && /vps_session=/.test(r.extra['Set-Cookie']), 'sessão vai em cookie HttpOnly');
  const pairedId = r.obj.device.id;
  const tokenHash = sec.sha256hex(r.obj.token);
  ok(t.sessions.has(tokenHash), 'sessão guardada só pelo hash');

  // uso único: mesmo código de novo falha
  r = await t.call('POST', '/api/accountsync/pair', { code, username: 'wenderson', password: 'Senha123' }, null, '203.0.113.10');
  ok(r.code === 401, 'código é uso único');

  // lista + revogar derruba a sessão do aparelho pareado
  r = await t.call('GET', '/api/accountsync/devices');
  ok(r.obj.devices.some((d) => d.id === pairedId && d.source === 'pareado')
    && r.obj.devices.some((d) => d.source === 'este'), 'lista mostra este aparelho e o pareado');
  ok(!JSON.stringify(r.obj).includes(SERVICE) && !JSON.stringify(r.obj).includes('PRIVATE KEY'),
    'lista de aparelhos sem segredo');
  r = await t.call('POST', '/api/accountsync/devices/' + pairedId + '/revoke', {});
  ok(r.code === 200 && !t.sessions.has(tokenHash), 'revogar derruba a sessão na hora');
  ok(t.audits.some((a) => a.action === 'accountsync_pair' && a.result === 'ok')
    && t.audits.some((a) => a.action === 'accountsync_revoke'), 'pareamento e revogação auditados');

  // expiração: 10 minutos
  r = await t.call('POST', '/api/accountsync/pairing', {});
  const expiring = r.obj.code;
  t.advance(10 * 60 * 1000 + 1000);
  r = await t.call('POST', '/api/accountsync/pair', { code: expiring, username: 'wenderson', password: 'Senha123' }, null, '203.0.113.11');
  ok(r.code === 401 && /expirado/.test(r.obj.error), 'código expira em 10 minutos');

  // 5 erros queimam o código (mesmo a tentativa certa depois falha)
  r = await t.call('POST', '/api/accountsync/pairing', {});
  const burn = r.obj.code;
  for (let i = 0; i < 5; i++) {
    r = await t.call('POST', '/api/accountsync/pair',
      { code: burn, username: 'wenderson', password: 'Errada123' }, null, '198.51.100.' + i);
  }
  r = await t.call('POST', '/api/accountsync/pair', { code: burn, username: 'wenderson', password: 'Senha123' }, null, '198.51.100.99');
  ok(r.code === 401, '5 erros queimam o código');

  // rate limit por IP: 5 falhas -> 429
  const t2 = makeSvc(fetchOk);
  for (let i = 0; i < 5; i++) {
    r = await t2.call('POST', '/api/accountsync/pair', { code: 'AAAAA-AAAAA', password: 'Senha123' }, null, '192.0.2.7');
    assert(r.code === 401, 'falha ' + i + ' deveria ser 401, foi ' + r.code);
  }
  r = await t2.call('POST', '/api/accountsync/pair', { code: 'AAAAA-AAAAA', password: 'Senha123' }, null, '192.0.2.7');
  ok(r.code === 429, 'rate limit por IP no pareamento (429)');

  // só anon: sync falha honestamente (RLS), aviso aparece, pareamento segue
  const fetchRlsDeny = async (url, init) => {
    if (init.method === 'GET') return { ok: true, status: 200, json: async () => [] };
    return { ok: false, status: 401, json: async () => ({ message: 'new row violates row-level security policy' }) };
  };
  const t3 = makeSvc(fetchRlsDeny);
  r = await t3.call('POST', '/api/accountsync/config', { url: 'https://abc.supabase.co', anonKey: ANON });
  ok(r.code === 200 && r.obj.sync.ok === false && r.obj.ping.ok === true,
    'só anon: registro barrado pelo RLS é declarado, ping passa');
  ok(Boolean(r.obj.status.syncWarning) && r.obj.status.syncMode === 'anon', 'aviso honesto sem service_role');
  r = await t3.call('POST', '/api/accountsync/pairing', {});
  const code3 = r.obj.code;
  r = await t3.call('POST', '/api/accountsync/pair', { code: code3, username: 'wenderson', password: 'Senha123' }, null);
  ok(r.code === 200, 'pareamento pelo túnel funciona sem sync no Supabase (fallback)');

  // desconectar apaga as chaves do arquivo
  r = await t3.call('POST', '/api/accountsync/disconnect', {});
  const saved = fs.readFileSync(path.join(t3.dir, 'accountsync.json'), 'utf8');
  ok(r.code === 200 && !saved.includes(ANON) && r.obj.status.configured === false,
    'desconectar apaga as chaves guardadas');

  // schema: RLS ligado, nenhuma policy ativa liberando anon
  const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
  ok(/enable row level security/.test(schema) && !/^create policy/im.test(schema),
    'schema com RLS default-deny e sem policy liberando anon');
  ok(!/password(?!_hash)/i.test(schema.replace(/--.*$/gm, '').replace(/[pv]_password/g, ''))
    && /password_hash/.test(schema),
    'schema: senha só como hash bcrypt (password_hash), nunca texto puro');

  console.log('\naccountsync: ' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
