'use strict';
// services/accountsync.js — "Entrar em outro aparelho".
//
// Dois caminhos, declarados sem maquiagem:
//  1) SEM Supabase (já funcionava): abrir o link do nosso túnel / acesso
//     remoto no outro aparelho e logar com usuário+senha. O pareamento por
//     código/QR abaixo também funciona só com o túnel — o código é conferido
//     AQUI, localmente, junto com a senha do admin (scrypt). Supabase não
//     participa da autenticação e NUNCA recebe senha nem hash de senha.
//  2) COM Supabase (grátis): registro público dos aparelhos (device_id,
//     nome, link do túnel, usuário admin, fingerprint da chave pública,
//     último visto) para ele achar o link atual de qualquer lugar e o
//     projeto gratuito não pausar por inatividade (ping periódico).
//
// Segredos: URL/chaves ficam em data/accountsync.json (modo 600, escrita
// atômica) e NUNCA voltam para a tela — a API só devolve booleanos
// (hasAnonKey/hasServiceKey). A chave service_role, se ele colar, só é
// usada por este servidor (nunca vai para app/navegador); sem ela, com o
// RLS default-deny do supabase/schema.sql, a anon key NÃO consegue gravar
// o registro — o status diz isso honestamente em vez de fingir sync.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic, readJsonWithBak } = require('./atomicjson');
const { qrSvg } = require('./qrcode');

const PAIR_TTL_MS = 10 * 60 * 1000; // código vale 10 minutos
const PAIR_MAX_ATTEMPTS = 5; // erros no mesmo código queimam o código
const PAIR_IP_MAX_FAILURES = 5; // por IP, janela de 15 min (igual ao login)
const PAIR_IP_WINDOW_MS = 15 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L

function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 200); }

// Papel embutido numa chave JWT do Supabase (anon/service_role) ou nos
// formatos novos sb_publishable_/sb_secret_. null = não deu para saber.
function keyRole(key) {
  const k = String(key || '');
  if (k.startsWith('sb_secret_')) return 'service_role';
  if (k.startsWith('sb_publishable_')) return 'anon';
  const parts = k.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof payload.role === 'string' ? payload.role : null;
  } catch (e) { return null; }
}

function validateSupabaseUrl(raw) {
  const v = clean(raw, 300).replace(/\/+$/, '');
  if (!v) return { error: 'Cole a URL do projeto Supabase (ex.: https://abcdefgh.supabase.co)' };
  let u;
  try { u = new URL(v); } catch (e) { return { error: 'URL do Supabase inválida' }; }
  // Só https em *.supabase.co: nada de apontar a VPS para endereço interno
  // (SSRF) nem mandar chave em texto puro.
  if (u.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/i.test(u.hostname)
    || u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) {
    return { error: 'Use a URL do projeto no formato https://SEU-PROJETO.supabase.co (Settings > API > Project URL)' };
  }
  return { url: 'https://' + u.hostname.toLowerCase() };
}

function validateKey(raw, field) {
  const k = clean(raw, 2000);
  if (!k) return { error: field === 'anon' ? 'Cole a chave anon/public do Supabase' : 'Chave vazia' };
  if (k.length < 20 || /\s/.test(k)) return { error: 'Chave do Supabase com formato inválido — copie de novo de Settings > API' };
  const role = keyRole(k);
  if (field === 'anon' && role === 'service_role') {
    return { error: 'Essa é a chave service_role (secreta). No campo anon vai a chave anon/public. A secreta só entra no campo opcional dela, aqui no servidor da VPS — nunca em app.' };
  }
  if (field === 'service' && role === 'anon') {
    return { error: 'Essa é a chave anon/public, não a service_role. Confira em Settings > API.' };
  }
  return { key: k };
}

function createAccountSync(ctx, opts) {
  opts = opts || {};
  const { send, readBody, requireAdmin, audit, DATA_DIR, db, sec } = ctx;
  const FILE = path.join(DATA_DIR, 'accountsync.json');
  const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
  const now = opts.now || (() => Date.now());
  const pairTtlMs = opts.pairTtlMs || PAIR_TTL_MS;
  const failuresByIp = new Map(); // ip -> [timestamps de falha]

  function load() {
    const d = readJsonWithBak(FILE, null);
    const base = { supabase: null, device: null, pairing: null, pairedDevices: [], lastSync: null, lastPing: null };
    if (!d || typeof d !== 'object') return base;
    return {
      supabase: d.supabase && typeof d.supabase === 'object' ? d.supabase : null,
      device: d.device && typeof d.device === 'object' ? d.device : null,
      pairing: d.pairing && typeof d.pairing === 'object' ? d.pairing : null,
      pairedDevices: Array.isArray(d.pairedDevices) ? d.pairedDevices : [],
      lastSync: d.lastSync || null,
      lastPing: d.lastPing || null,
    };
  }
  function save(state) { writeJsonAtomic(FILE, state, 0o600); }

  // Identidade pública deste aparelho: par Ed25519 gerado uma vez. A chave
  // privada fica só neste arquivo 600; para fora vai só o fingerprint.
  function ensureDevice(state) {
    if (state.device && state.device.deviceId && state.device.fingerprint) return state.device;
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    state.device = {
      deviceId: 'vps_' + crypto.randomBytes(9).toString('hex'),
      label: (state.device && state.device.label) || 'VPS (este aparelho)',
      fingerprint: crypto.createHash('sha256').update(spki).digest('hex'),
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      createdAt: now(),
    };
    save(state);
    return state.device;
  }

  function tunnelUrl() {
    try {
      const u = ctx.getTunnelUrl && ctx.getTunnelUrl();
      return typeof u === 'string' && /^https?:\/\//.test(u) ? u.replace(/\/+$/, '') : null;
    } catch (e) { return null; }
  }
  function clientIp(req) {
    try { if (ctx.getClientIp) return ctx.getClientIp(req); } catch (e) {}
    return (req.socket && req.socket.remoteAddress) || 'desconhecido';
  }
  function scrub(text, state) {
    let out = String(text || '');
    const sb = state && state.supabase;
    for (const secret of [sb && sb.anonKey, sb && sb.serviceKey, state && state.device && state.device.privateKeyPem]) {
      if (secret) out = out.split(secret).join('***');
    }
    return out.replace(/(sb_secret_|sb_publishable_)[A-Za-z0-9_-]+/g, '***').slice(0, 240);
  }

  function publicStatus(state) {
    const sb = state.supabase;
    const dev = ensureDevice(state);
    const p = state.pairing;
    const pairingActive = Boolean(p && !p.usedAt && p.expiresAt > now());
    return {
      configured: Boolean(sb && sb.url && sb.anonKey),
      supabaseUrl: sb ? sb.url : null, // URL do projeto não é segredo
      hasAnonKey: Boolean(sb && sb.anonKey),
      hasServiceKey: Boolean(sb && sb.serviceKey),
      // Sem service_role o RLS default-deny barra a gravação com a anon:
      // declarado, não fingido.
      syncMode: !sb ? 'off' : (sb.serviceKey ? 'service' : 'anon'),
      syncWarning: sb && !sb.serviceKey
        ? 'Só com a chave anon, o RLS (default-deny) não deixa gravar o registro de aparelhos. Para sincronizar de verdade, cole a service_role no campo opcional — ela fica só neste servidor (arquivo 600) e nunca volta para a tela nem vai para app. Sem ela, o pareamento pelo túnel continua funcionando.'
        : null,
      device: { deviceId: dev.deviceId, label: dev.label, fingerprint: dev.fingerprint },
      tunnelUrl: tunnelUrl(),
      lastSync: state.lastSync,
      lastPing: state.lastPing,
      pairing: pairingActive
        ? { active: true, expiresAt: p.expiresAt, attemptsLeft: Math.max(0, PAIR_MAX_ATTEMPTS - (p.attempts || 0)) }
        : { active: false },
      pairedCount: state.pairedDevices.filter((d) => !d.revokedAt).length,
      fallback: 'Sem Supabase já dá para entrar de outro aparelho: abra o link do nosso túnel (Ajustes > Nosso túnel) e logue com usuário e senha — ou gere o código de pareamento aqui e digite código + senha do admin no outro aparelho.',
    };
  }

  // ---------- Supabase REST (PostgREST) ----------
  async function supabaseFetch(state, method, restPath, body, prefer) {
    const sb = state.supabase;
    if (!sb || !sb.url || !sb.anonKey) throw new Error('Supabase não configurado');
    const key = sb.serviceKey || sb.anonKey;
    const init = {
      method,
      headers: {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        ...(prefer ? { Prefer: prefer } : {}),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(10000);
    const r = await fetchImpl(sb.url + '/rest/v1/' + restPath, init);
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) {
      const msg = (data && (data.message || data.hint || data.code)) || ('HTTP ' + r.status);
      const err = new Error(scrub('Supabase: ' + msg, state));
      err.status = r.status;
      throw err;
    }
    return data;
  }

  // Registro público do aparelho. NENHUM material de senha aqui — nem hash.
  function deviceRecord(state, adminUsername) {
    const dev = ensureDevice(state);
    return {
      device_id: dev.deviceId,
      label: dev.label,
      tunnel_url: tunnelUrl(),
      admin_username: clean(adminUsername, 64) || null,
      public_key_fingerprint: dev.fingerprint,
      last_seen: new Date(now()).toISOString(),
      revoked_at: null,
    };
  }

  async function syncNow(adminUsername) {
    const state = load();
    if (!state.supabase) return { ok: false, error: 'Supabase não configurado' };
    try {
      await supabaseFetch(state, 'POST', 'vps_devices?on_conflict=device_id',
        deviceRecord(state, adminUsername), 'resolution=merge-duplicates,return=minimal');
      state.lastSync = { at: now(), ok: true, error: null };
      save(state);
      return { ok: true, at: state.lastSync.at };
    } catch (e) {
      const fresh = load();
      fresh.lastSync = { at: now(), ok: false, error: scrub(e.message, fresh) };
      save(fresh);
      return { ok: false, error: fresh.lastSync.error };
    }
  }

  // Ping p/ o projeto gratuito não pausar por inatividade. Com service_role
  // grava na vps_keepalive; só com anon, um GET no REST já conta como uso
  // do projeto (a resposta pode ser vazia/negada pelo RLS — o que importa
  // é a requisição chegar).
  async function keepAlive() {
    const state = load();
    if (!state.supabase) return { ok: false, error: 'Supabase não configurado' };
    try {
      if (state.supabase.serviceKey) {
        await supabaseFetch(state, 'POST', 'vps_keepalive?on_conflict=id',
          { id: 1, last_ping: new Date(now()).toISOString() }, 'resolution=merge-duplicates,return=minimal');
      } else {
        await supabaseFetch(state, 'GET', 'vps_keepalive?select=id&limit=1');
      }
      const fresh = load();
      fresh.lastPing = { at: now(), ok: true, error: null };
      save(fresh);
      return { ok: true, at: fresh.lastPing.at };
    } catch (e) {
      const fresh = load();
      fresh.lastPing = { at: now(), ok: false, error: scrub(e.message, fresh) };
      save(fresh);
      return { ok: false, error: fresh.lastPing.error };
    }
  }

  async function remoteDevices(state) {
    const rows = await supabaseFetch(state, 'GET',
      'vps_devices?select=device_id,label,tunnel_url,admin_username,public_key_fingerprint,last_seen,revoked_at&order=last_seen.desc&limit=100');
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: r.device_id, label: r.label || r.device_id, tunnelUrl: r.tunnel_url || null,
      adminUsername: r.admin_username || null, fingerprint: r.public_key_fingerprint || null,
      lastSeenAt: r.last_seen || null, revokedAt: r.revoked_at || null, source: 'supabase',
    }));
  }

  // ---------- pareamento ----------
  function generateCode() {
    let raw = '';
    const bytes = crypto.randomBytes(10);
    for (let i = 0; i < 10; i++) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return raw.slice(0, 5) + '-' + raw.slice(5);
  }
  const normalizeCode = (v) => clean(v, 32).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const codeHash = (normalized) => crypto.createHash('sha256').update('vps-pair:' + normalized).digest('hex');

  function ipFailures(ip) {
    const list = (failuresByIp.get(ip) || []).filter((t) => now() - t < PAIR_IP_WINDOW_MS);
    if (list.length) failuresByIp.set(ip, list); else failuresByIp.delete(ip);
    return list;
  }

  async function createPairing(authUser, label) {
    const state = load();
    const dev = ensureDevice(state);
    const code = generateCode();
    state.pairing = {
      pairingId: 'pair_' + crypto.randomBytes(8).toString('hex'),
      codeHash: codeHash(normalizeCode(code)), // o código em si nunca é guardado
      createdBy: authUser.username,
      label: clean(label, 60) || null,
      createdAt: now(),
      expiresAt: now() + pairTtlMs,
      attempts: 0,
      usedAt: null,
    };
    save(state);
    audit(authUser, 'accountsync_pairing_create', state.pairing.pairingId, 'ok',
      'código de pareamento gerado, vale ' + Math.round(pairTtlMs / 60000) + ' min, uso único');
    // Metadados do pareamento no Supabase (sem código, sem hash do código:
    // hash rápido na nuvem viraria alvo de força bruta offline). Falha de
    // sync não bloqueia o pareamento pelo túnel.
    let syncOk = null;
    if (state.supabase && state.supabase.serviceKey) {
      try {
        await supabaseFetch(state, 'POST', 'vps_pairing?on_conflict=pairing_id', {
          pairing_id: state.pairing.pairingId, device_id: dev.deviceId,
          admin_username: authUser.username,
          expires_at: new Date(state.pairing.expiresAt).toISOString(), used_at: null,
        }, 'resolution=merge-duplicates,return=minimal');
        syncOk = true;
      } catch (e) { syncOk = false; }
    }
    const base = tunnelUrl();
    const pairUrl = base ? base + '/?parear=' + encodeURIComponent(code) : null;
    let qr = null;
    try { qr = qrSvg(pairUrl || code); } catch (e) { qr = null; }
    return {
      ok: true, code, expiresAt: state.pairing.expiresAt, pairUrl, qrSvg: qr, syncOk,
      note: pairUrl
        ? 'No outro aparelho, aponte a câmera para o QR (ou abra o link), digite a senha do admin e entre. O código vale 10 minutos e só funciona uma vez.'
        : 'Sem link do túnel configurado ainda: ligue o nosso túnel (Ajustes) para o QR abrir direto. Por enquanto, no outro aparelho abra o painel pelo link que você já usa, toque em "Tenho um código de pareamento" e digite o código + senha do admin.',
    };
  }

  // Público (o outro aparelho ainda não tem sessão), mas exige código
  // válido + senha do admin conferida LOCALMENTE (scrypt neste servidor).
  async function redeemPairing(req, res) {
    const ip = clientIp(req);
    const fails = ipFailures(ip);
    if (fails.length >= PAIR_IP_MAX_FAILURES) {
      audit(null, 'accountsync_pair', null, 'denied', 'IP bloqueado por tentativas de pareamento');
      return send(res, 429, { error: 'muitas tentativas, tente em alguns minutos' }), true;
    }
    const body = await readBody(req);
    const state = load();
    const p = state.pairing;
    const fail = (status, msg, detail) => {
      fails.push(now()); failuresByIp.set(ip, fails);
      audit(null, 'accountsync_pair', p ? p.pairingId : null, 'fail', detail || msg);
      return send(res, status, { error: msg }), true;
    };
    if (!p || p.usedAt) return fail(401, 'código inválido ou já usado — gere outro no painel', 'sem pareamento ativo');
    if (p.expiresAt <= now()) {
      state.pairing = null; save(state);
      return fail(401, 'código expirado — gere outro no painel', 'código expirado');
    }
    const given = Buffer.from(codeHash(normalizeCode(body.code)), 'hex');
    const expected = Buffer.from(p.codeHash, 'hex');
    const codeOk = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    const username = clean(body.username, 64) || p.createdBy;
    const user = db.getUserByUsername(username);
    // Mesmo custo de scrypt exista ou não o usuário (sem vazar existência).
    const passwordOk = user ? sec.verifyPassword(String(body.password || ''), user.password_hash)
      : sec.verifyDummyPassword(String(body.password || ''));
    if (!codeOk || !user || user.role !== 'admin' || !passwordOk) {
      p.attempts = (p.attempts || 0) + 1;
      if (p.attempts >= PAIR_MAX_ATTEMPTS) state.pairing = null; // queimou
      save(state);
      return fail(401, 'código ou senha inválidos', 'tentativa ' + p.attempts + '/' + PAIR_MAX_ATTEMPTS);
    }
    // Uso único: marca usado e grava ANTES de emitir a sessão.
    p.usedAt = now();
    const pairingId = p.pairingId;
    const token = sec.randomToken();
    const tokenHash = sec.sha256hex(token);
    const paired = {
      id: 'dev_' + crypto.randomBytes(8).toString('hex'),
      label: clean(body.label, 60) || p.label || 'Aparelho pareado',
      adminUsername: user.username,
      createdAt: now(), lastSeenAt: now(), revokedAt: null,
      sessionTokenHash: tokenHash, // só o hash: revogar derruba a sessão
    };
    state.pairedDevices.push(paired);
    if (state.pairedDevices.length > 100) state.pairedDevices = state.pairedDevices.slice(-100);
    save(state);
    db.createSession(tokenHash, user.id, now() + 24 * 3600 * 1000);
    failuresByIp.delete(ip);
    audit({ id: user.id, username: user.username }, 'accountsync_pair', pairingId, 'ok',
      'aparelho pareado: ' + paired.label);
    // Marca usado no registro da nuvem (best-effort, não bloqueia o login).
    if (state.supabase && state.supabase.serviceKey) {
      supabaseFetch(state, 'PATCH', 'vps_pairing?pairing_id=eq.' + encodeURIComponent(pairingId),
        { used_at: new Date(now()).toISOString() }, 'return=minimal').catch(() => {});
      syncNow(user.username).catch(() => {});
    }
    const extra = ctx.sessionCookie ? { 'Set-Cookie': ctx.sessionCookie(req, token) } : undefined;
    return send(res, 200, {
      ok: true, token, user: { id: user.id, username: user.username, role: user.role },
      device: { id: paired.id, label: paired.label },
    }, extra), true;
  }

  async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/accountsync/')) return false;

    // Único endpoint público: resgatar o pareamento (código + senha local).
    if (pathname === '/api/accountsync/pair' && req.method === 'POST') return redeemPairing(req, res);

    if (!requireAdmin(authUser, res, pathname)) return true;

    if (pathname === '/api/accountsync/status' && req.method === 'GET') {
      send(res, 200, publicStatus(load()));
      return true;
    }
    if (pathname === '/api/accountsync/config' && req.method === 'POST') {
      const body = await readBody(req);
      const state = load();
      ensureDevice(state);
      const current = state.supabase || {};
      const urlCheck = validateSupabaseUrl(body.url || current.url || '');
      if (urlCheck.error) { send(res, 400, { error: urlCheck.error }); return true; }
      let anonKey = current.anonKey || null;
      if (body.anonKey) {
        const c = validateKey(body.anonKey, 'anon');
        if (c.error) { send(res, 400, { error: c.error }); return true; }
        anonKey = c.key;
      }
      if (!anonKey) { send(res, 400, { error: 'Cole a chave anon/public do Supabase' }); return true; }
      let serviceKey = current.serviceKey || null;
      if (body.clearServiceKey) serviceKey = null;
      if (body.serviceKey) {
        const c = validateKey(body.serviceKey, 'service');
        if (c.error) { send(res, 400, { error: c.error }); return true; }
        serviceKey = c.key;
      }
      if (body.label) state.device.label = clean(body.label, 60);
      state.supabase = { url: urlCheck.url, anonKey, serviceKey, connectedAt: now() };
      save(state);
      audit(authUser, 'accountsync_config', urlCheck.url, 'ok',
        'Supabase conectado (anon' + (serviceKey ? ' + service_role no servidor' : ', sem service_role') + ')');
      const sync = await syncNow(authUser.username);
      const ping = await keepAlive();
      send(res, 200, { ok: true, sync, ping, status: publicStatus(load()) });
      return true;
    }
    if (pathname === '/api/accountsync/disconnect' && req.method === 'POST') {
      const state = load();
      state.supabase = null;
      state.lastSync = null; state.lastPing = null;
      save(state);
      audit(authUser, 'accountsync_disconnect', null, 'ok', 'chaves do Supabase apagadas deste aparelho');
      send(res, 200, { ok: true, status: publicStatus(load()) });
      return true;
    }
    if (pathname === '/api/accountsync/sync' && req.method === 'POST') {
      const sync = await syncNow(authUser.username);
      audit(authUser, 'accountsync_sync', null, sync.ok ? 'ok' : 'fail', sync.error || 'registro do aparelho atualizado');
      send(res, sync.ok ? 200 : 502, { ok: sync.ok, sync, status: publicStatus(load()) });
      return true;
    }
    if (pathname === '/api/accountsync/keepalive' && req.method === 'POST') {
      const ping = await keepAlive();
      send(res, ping.ok ? 200 : 502, { ok: ping.ok, ping, status: publicStatus(load()) });
      return true;
    }
    if (pathname === '/api/accountsync/pairing' && req.method === 'POST') {
      const body = await readBody(req);
      send(res, 201, await createPairing(authUser, body.label));
      return true;
    }
    if (pathname === '/api/accountsync/devices' && req.method === 'GET') {
      const state = load();
      const dev = ensureDevice(state);
      const devices = [{
        id: dev.deviceId, label: dev.label, fingerprint: dev.fingerprint,
        tunnelUrl: tunnelUrl(), adminUsername: authUser.username,
        lastSeenAt: now(), revokedAt: null, source: 'este',
      }];
      for (const d of state.pairedDevices) {
        devices.push({
          id: d.id, label: d.label, adminUsername: d.adminUsername,
          createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt, source: 'pareado',
        });
      }
      let remoteError = null;
      if (state.supabase) {
        try {
          for (const r of await remoteDevices(state)) {
            if (r.id !== dev.deviceId) devices.push(r);
          }
        } catch (e) { remoteError = scrub(e.message, state); }
      }
      send(res, 200, { devices, remoteError });
      return true;
    }
    const revokeMatch = pathname.match(/^\/api\/accountsync\/devices\/([A-Za-z0-9_-]{1,80})\/revoke$/);
    if (revokeMatch && req.method === 'POST') {
      const id = revokeMatch[1];
      const state = load();
      const dev = ensureDevice(state);
      if (id === dev.deviceId) {
        send(res, 400, { error: 'Este é o aparelho atual — para tirar ele do registro, desconecte o Supabase.' });
        return true;
      }
      let acted = false;
      const paired = state.pairedDevices.find((d) => d.id === id);
      if (paired && !paired.revokedAt) {
        if (paired.sessionTokenHash && db.deleteSession) db.deleteSession(paired.sessionTokenHash);
        paired.revokedAt = now();
        acted = true;
      }
      save(state);
      let remoteError = null;
      if (state.supabase && state.supabase.serviceKey) {
        try {
          await supabaseFetch(state, 'PATCH', 'vps_devices?device_id=eq.' + encodeURIComponent(id),
            { revoked_at: new Date(now()).toISOString() }, 'return=minimal');
          acted = true;
        } catch (e) { remoteError = scrub(e.message, state); }
      }
      if (!acted) {
        send(res, 404, {
          error: remoteError
            ? 'Não consegui revogar no Supabase: ' + remoteError
            : 'Aparelho não encontrado (ou já revogado). Revogar aparelho de outra VPS só marca o registro na nuvem — a sessão de lá cai quando aquela VPS sincronizar/desconectar.',
        });
        return true;
      }
      audit(authUser, 'accountsync_revoke', id, 'ok', paired ? 'sessão do aparelho pareado derrubada' : 'registro revogado no Supabase');
      send(res, 200, { ok: true, remoteError });
      return true;
    }
    send(res, 404, { error: 'Rota não encontrada: ' + pathname });
    return true;
  }

  // Sync + ping periódicos (só se configurado): mantém last_seen/link
  // atualizados e o projeto gratuito acordado. Intervalo folgado p/ não
  // gastar cota: 12h. Erro fica registrado no status, nunca derruba a VPS.
  let timer = null;
  function start() {
    if (timer) return timer;
    const tick = () => {
      const state = load();
      if (!state.supabase) return;
      keepAlive().catch(() => {});
      if (state.supabase.serviceKey) {
        const admin = state.pairing && state.pairing.createdBy;
        syncNow(admin || null).catch(() => {});
      }
    };
    timer = setInterval(tick, 12 * 3600 * 1000);
    if (timer.unref) timer.unref();
    return timer;
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return {
    handler, start, stop, syncNow, keepAlive,
    _status: () => publicStatus(load()),
    _file: FILE,
  };
}

module.exports = { createAccountSync, validateSupabaseUrl, validateKey, keyRole, PAIR_TTL_MS };
