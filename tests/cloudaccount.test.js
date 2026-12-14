'use strict';
// Conta na nuvem (Supabase RPC, mock): resolução da config pública, login
// com desembrulho da chave de sync, registro só com service_role.
// Garante: service_role nunca vira config pública, senha/chave de sync em
// texto puro nunca vão para o disco, erro de credencial é genérico.
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { createCloudAccount } = require('../services/cloudaccount');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const jwt = (role) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ role, iss: 'supabase' }) + '.assinatura-fake';
};
const ANON = jwt('anon');
const SERVICE = jwt('service_role');
const URL_OK = 'https://abc.supabase.co';

// Embrulho feito À MÃO no teste (mesmo esquema do contrato), para provar o
// formato sem depender do helper interno do serviço.
function wrapManual(password, syncKey) {
  const salt = crypto.randomBytes(16);
  const kek = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const ct = Buffer.concat([cipher.update(syncKey), cipher.final()]);
  return {
    wrapped: Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64'),
    saltHex: salt.toString('hex'),
  };
}
function unwrapManual(password, wrappedB64, saltHex) {
  const kek = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const wrapped = Buffer.from(wrappedB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, wrapped.subarray(0, 12));
  decipher.setAuthTag(wrapped.subarray(12, 28));
  return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
}

function makeSvc(fetchImpl, bundled) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-cloudacct-data-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-cloudacct-root-'));
  if (bundled !== undefined) {
    fs.writeFileSync(path.join(root, 'supabase-public.json'), JSON.stringify(bundled));
  }
  const audits = [];
  const svc = createCloudAccount(
    { DATA_DIR: dir, audit: (u, action, target, result, detail) => audits.push({ action, target, result, detail }) },
    { fetchImpl, now: () => 1700000000000, rootOverride: root },
  );
  return { svc, dir, root, audits };
}
const writeSync = (dir, obj) =>
  fs.writeFileSync(path.join(dir, 'accountsync.json'), JSON.stringify(obj), { mode: 0o600 });
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const resp = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

(async () => {
  const savedEnv = { url: process.env.VPS_SUPABASE_URL, key: process.env.VPS_SUPABASE_ANON_KEY };
  delete process.env.VPS_SUPABASE_URL;
  delete process.env.VPS_SUPABASE_ANON_KEY;
  try {
    // ---------- resolução da config pública: ordem e recusas ----------
    {
      const t = makeSvc(async () => resp(200, {}), { url: 'https://bundled.supabase.co', anonKey: ANON });
      let cfg = t.svc.resolvePublicConfig();
      ok(cfg && cfg.source === 'bundled' && cfg.url === 'https://bundled.supabase.co',
        'config empacotada é usada quando não há outra fonte');

      process.env.VPS_SUPABASE_URL = 'https://env.supabase.co';
      process.env.VPS_SUPABASE_ANON_KEY = ANON;
      cfg = t.svc.resolvePublicConfig();
      ok(cfg && cfg.source === 'env' && cfg.url === 'https://env.supabase.co',
        'env vence a config empacotada');

      writeSync(t.dir, { supabase: { url: URL_OK, anonKey: ANON, serviceKey: SERVICE } });
      cfg = t.svc.resolvePublicConfig();
      ok(cfg && cfg.source === 'accountsync' && cfg.url === URL_OK,
        'accountsync.json vence env e empacotada');
      ok(cfg.anonKey === ANON, 'config pública nunca devolve a service_role');
      delete process.env.VPS_SUPABASE_URL;
      delete process.env.VPS_SUPABASE_ANON_KEY;
    }
    {
      // service_role no lugar da anon: fonte pulada, cai para a próxima
      const t = makeSvc(async () => resp(200, {}), { url: 'https://bundled.supabase.co', anonKey: ANON });
      writeSync(t.dir, { supabase: { url: URL_OK, anonKey: SERVICE, serviceKey: null } });
      const cfg = t.svc.resolvePublicConfig();
      ok(cfg && cfg.source === 'bundled', 'service_role como anon no accountsync é recusada e pula a fonte');
    }
    {
      const t = makeSvc(async () => resp(200, {}), { url: URL_OK, anonKey: SERVICE });
      ok(t.svc.resolvePublicConfig() === null, 'service_role empacotada como anon é recusada (sem config)');
      const t2 = makeSvc(async () => resp(200, {}), { url: null, anonKey: null });
      ok(t2.svc.resolvePublicConfig() === null, 'placeholder null empacotado = sem config (nada inventado)');
      const t3 = makeSvc(async () => resp(200, {}), { url: 'http://169.254.169.254', anonKey: ANON });
      ok(t3.svc.resolvePublicConfig() === null, 'URL fora de https://*.supabase.co recusada (anti-SSRF)');
      ok(t3.svc.status().configured === false && t3.svc.getAccountToken() === null,
        'status honesto sem config e sem token');
    }

    // ---------- login: sucesso, desembrulho, persistência ----------
    const syncKey = crypto.randomBytes(32);
    const wrapped = wrapManual('Senha123', syncKey);
    {
      const calls = [];
      const fetchLogin = async (url, init) => {
        calls.push({ url, init });
        return resp(200, {
          ok: true, token: 'token-de-conta-fake', username: 'wenderson', role: 'admin',
          wrapped_sync_key: wrapped.wrapped, wrap_salt: wrapped.saltHex,
        });
      };
      const t = makeSvc(fetchLogin, { url: URL_OK, anonKey: ANON });
      // Aparelho com identidade/pareamento e serviceKey guardada, mas sem
      // anon válida: a config vem do empacotado e o merge preserva o resto.
      writeSync(t.dir, {
        supabase: { url: URL_OK, anonKey: null, serviceKey: SERVICE, connectedAt: 123 },
        device: { deviceId: 'vps_abc', label: 'Tablet', fingerprint: 'f'.repeat(64) },
        pairing: { pairingId: 'pair_1' },
        pairedDevices: [{ id: 'dev_1' }],
        lastSync: { at: 1, ok: true }, lastPing: null,
      });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(r.ok && r.username === 'wenderson' && r.role === 'admin' && r.accountToken === 'token-de-conta-fake',
        'login na nuvem devolve usuário, papel e token');
      ok(Buffer.isBuffer(r.syncKey) && r.syncKey.equals(syncKey) && r.syncKeyError === null,
        'chave de sync desembrulhada com a senha (roundtrip do formato)');
      ok(r.tokenExpiresAt === 1700000000000 + 30 * 24 * 3600 * 1000, 'token vale 30 dias');
      ok(calls.length === 1 && calls[0].url === URL_OK + '/rest/v1/rpc/vps_account_login'
        && calls[0].init.headers.apikey === ANON
        && calls[0].init.headers.Authorization === 'Bearer ' + ANON,
        'login chama a RPC com a chave anon (nunca service_role)');
      const body = JSON.parse(calls[0].init.body);
      ok(body.p_username === 'wenderson' && body.p_password === 'Senha123',
        'senha vai só no corpo da RPC por HTTPS');

      const mode = (fs.statSync(path.join(t.dir, 'cloudaccount.json')).mode & 0o777).toString(8);
      ok(mode === '600', 'cloudaccount.json em modo 600');
      const savedText = fs.readFileSync(path.join(t.dir, 'cloudaccount.json'), 'utf8');
      ok(!savedText.includes('Senha123')
        && !savedText.includes(syncKey.toString('base64'))
        && !savedText.includes(syncKey.toString('hex')),
        'senha e chave de sync em texto puro nunca vão para o disco');
      const saved = JSON.parse(savedText);
      ok(saved.accountToken === 'token-de-conta-fake' && saved.supabaseUrl === URL_OK,
        'sessão da conta persistida (token + URL)');

      const merged = readJson(t.dir, 'accountsync.json');
      ok(merged.supabase.url === URL_OK && merged.supabase.anonKey === ANON
        && merged.supabase.serviceKey === SERVICE,
        'merge grava config pública e preserva a serviceKey existente');
      ok(merged.device.deviceId === 'vps_abc' && merged.pairing.pairingId === 'pair_1'
        && merged.pairedDevices.length === 1,
        'merge preserva device/pairing/pairedDevices');
      const st = t.svc.status();
      ok(st.configured && st.source === 'accountsync' && st.username === 'wenderson' && st.hasAccountToken,
        'status reflete config e conta logada');
      const tok = t.svc.getAccountToken();
      ok(tok && tok.token === 'token-de-conta-fake' && tok.url === URL_OK && tok.anonKey === ANON,
        'getAccountToken devolve token + config pública');
      ok(t.audits.some((a) => a.action === 'cloudaccount_login' && a.result === 'ok')
        && !JSON.stringify(t.audits).includes('Senha123'), 'login auditado sem senha');
    }

    // ---------- login: falhas honestas ----------
    {
      let called = 0;
      const t = makeSvc(async () => { called++; return resp(200, { ok: true }); }, { url: null, anonKey: null });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(!r.ok && r.code === 'CLOUD_NOT_CONFIGURED' && called === 0,
        'sem config pública: CLOUD_NOT_CONFIGURED sem chamar a rede');
    }
    {
      const t = makeSvc(async () => resp(200, { ok: false }), { url: URL_OK, anonKey: ANON });
      const r = await t.svc.cloudLogin('ninguem', 'Errada123');
      ok(!r.ok && r.code === 'CLOUD_INVALID_CREDENTIALS' && /inválidos/.test(r.error),
        'credencial errada é genérica (não vaza se a conta existe)');
      ok(!fs.existsSync(path.join(t.dir, 'cloudaccount.json')), 'falha de login não grava sessão');
    }
    {
      const t = makeSvc(async () => resp(200, { ok: false, locked: true, locked_until: '2023-11-14T22:28:20Z' }),
        { url: URL_OK, anonKey: ANON });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(!r.ok && r.code === 'CLOUD_LOCKED' && r.lockedUntil === '2023-11-14T22:28:20Z',
        'conta bloqueada devolve CLOUD_LOCKED com o prazo');
    }
    {
      const t = makeSvc(async () => resp(404, { code: 'PGRST202', message: 'function not found' }),
        { url: URL_OK, anonKey: ANON });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(!r.ok && r.code === 'CLOUD_SCHEMA_MISSING' && /schema\.sql/.test(r.error),
        'RPC ausente (404/PGRST202) manda rodar o schema.sql atualizado');
    }
    {
      const t = makeSvc(async () => { throw new Error('fetch failed'); }, { url: URL_OK, anonKey: ANON });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(!r.ok && r.code === 'CLOUD_UNREACHABLE', 'rede fora do ar devolve CLOUD_UNREACHABLE');
    }
    {
      // Embrulho que não abre: login continua válido, chave vem null declarado
      const bad = wrapManual('OutraSenha', syncKey);
      const t = makeSvc(async () => resp(200, {
        ok: true, token: 'tok', username: 'wenderson', role: 'admin',
        wrapped_sync_key: bad.wrapped, wrap_salt: bad.saltHex,
      }), { url: URL_OK, anonKey: ANON });
      const r = await t.svc.cloudLogin('wenderson', 'Senha123');
      ok(r.ok && r.syncKey === null && Boolean(r.syncKeyError),
        'embrulho que não abre: login ok, syncKey null com erro declarado');
    }

    // ---------- registro da conta ----------
    {
      let called = 0;
      const t = makeSvc(async () => { called++; return resp(200, { ok: true }); }, { url: URL_OK, anonKey: ANON });
      const r = await t.svc.registerAccount('wenderson', 'Senha123', 'admin', syncKey);
      ok(!r.ok && r.code === 'NO_SERVICE_KEY' && called === 0,
        'registrar sem service_role neste aparelho: NO_SERVICE_KEY sem chamar a rede');
      const st = t.svc.status();
      ok(st.lastRegister && st.lastRegister.ok === false && Boolean(st.lastRegister.error),
        'lastRegister registra a falha');
    }
    {
      const calls = [];
      const t = makeSvc(async (url, init) => {
        calls.push({ url, init });
        return resp(200, { ok: true, username: 'wenderson' });
      }, { url: null, anonKey: null });
      writeSync(t.dir, { supabase: { url: URL_OK, anonKey: ANON, serviceKey: SERVICE } });
      // Sessão já existente: registrar não pode apagar o token.
      fs.writeFileSync(path.join(t.dir, 'cloudaccount.json'), JSON.stringify({
        username: 'wenderson', accountToken: 'token-antigo',
        tokenExpiresAt: 1700000000000 + 1000, supabaseUrl: URL_OK, lastRegister: null,
      }), { mode: 0o600 });
      const r = await t.svc.registerAccount('wenderson', 'Senha123', 'admin', syncKey);
      ok(r.ok === true, 'registro com service_role funciona');
      ok(calls.length === 1 && calls[0].url === URL_OK + '/rest/v1/rpc/vps_account_register'
        && calls[0].init.headers.apikey === SERVICE,
        'registro chama a RPC com a service_role (só aparelho principal)');
      const body = JSON.parse(calls[0].init.body);
      ok(body.p_password === 'Senha123', 'senha do registro vai só no corpo da RPC');
      ok(Boolean(body.p_wrapped_sync_key) && Boolean(body.p_wrap_salt)
        && !calls[0].init.body.includes(syncKey.toString('base64'))
        && !calls[0].init.body.includes(syncKey.toString('hex')),
        'chave de sync sobe embrulhada, nunca em texto puro');
      ok(unwrapManual('Senha123', body.p_wrapped_sync_key, body.p_wrap_salt).equals(syncKey),
        'embrulho do registro abre com a senha (formato do contrato)');
      const savedText = fs.readFileSync(path.join(t.dir, 'cloudaccount.json'), 'utf8');
      const saved = JSON.parse(savedText);
      ok(saved.accountToken === 'token-antigo' && saved.lastRegister.ok === true,
        'registro preserva o token e grava lastRegister ok');
      ok(!savedText.includes('Senha123') && !savedText.includes(syncKey.toString('base64')),
        'registro não grava senha/chave em texto puro');
      const mode = (fs.statSync(path.join(t.dir, 'cloudaccount.json')).mode & 0o777).toString(8);
      ok(mode === '600', 'cloudaccount.json continua 600 após registro');
    }
    {
      // Sem chave de sync: embrulho null, sem inventar chave
      const calls = [];
      const t = makeSvc(async (url, init) => { calls.push({ url, init }); return resp(200, { ok: true }); },
        { url: null, anonKey: null });
      writeSync(t.dir, { supabase: { url: URL_OK, anonKey: ANON, serviceKey: SERVICE } });
      const r = await t.svc.registerAccount('wenderson', 'Senha123', 'admin', null);
      const body = JSON.parse(calls[0].init.body);
      ok(r.ok && body.p_wrapped_sync_key === null && body.p_wrap_salt === null,
        'registro sem chave de sync manda embrulho null');
    }
    {
      // Schema ausente no registro + erro do servidor com segredo vazado:
      // lastRegister sai limpo.
      const t = makeSvc(async () => resp(404, { code: 'PGRST202', message: 'nope ' + SERVICE }),
        { url: null, anonKey: null });
      writeSync(t.dir, { supabase: { url: URL_OK, anonKey: ANON, serviceKey: SERVICE } });
      const r = await t.svc.registerAccount('wenderson', 'Senha123', 'admin', syncKey);
      ok(!r.ok && r.code === 'CLOUD_SCHEMA_MISSING', 'registro sem schema devolve CLOUD_SCHEMA_MISSING');
      const saved = readJson(t.dir, 'cloudaccount.json');
      ok(saved.lastRegister.ok === false && !JSON.stringify(saved).includes(SERVICE)
        && !JSON.stringify(saved).includes('Senha123'),
        'lastRegister sem segredo vazado');
    }
    {
      // Token vencido não é devolvido
      const t = makeSvc(async () => resp(200, {}), { url: URL_OK, anonKey: ANON });
      fs.writeFileSync(path.join(t.dir, 'cloudaccount.json'), JSON.stringify({
        username: 'wenderson', accountToken: 'tok-velho',
        tokenExpiresAt: 1700000000000 - 1, supabaseUrl: URL_OK, lastRegister: null,
      }), { mode: 0o600 });
      ok(t.svc.getAccountToken() === null, 'token vencido não é devolvido');
    }

    // ---------- schema.sql: travas da conta na nuvem ----------
    const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
    ok(/create table if not exists public\.vps_accounts/.test(schema)
      && /create table if not exists public\.vps_account_sessions/.test(schema),
      'schema cria tabelas de conta e sessões');
    ok(/alter table public\.vps_accounts\s+enable row level security/.test(schema)
      && /alter table public\.vps_account_sessions enable row level security/.test(schema)
      && !/^create policy/im.test(schema),
      'RLS ligado nas tabelas da conta, nenhuma policy liberando anon');
    ok(/revoke execute on function public\.vps_account_register\(text, text, text, text, text\)\s*\n?\s*from public, anon, authenticated/.test(schema),
      'registro revogado de anon/authenticated (só service_role)');
    ok(/grant execute on function public\.vps_account_login\(text, text\) to anon, authenticated/.test(schema),
      'login liberado para anon (porta do aparelho novo)');
    ok(/crypt\(p_password, gen_salt\('bf', 12\)\)/.test(schema)
      && /v_dummy_hash/.test(schema) && /locked_until = now\(\) \+ interval '15 minutes'/.test(schema),
      'bcrypt custo 12, hash dummy p/ usuário inexistente e trava de 15 min');
    ok(/revoke execute on function public\.vps_account_token_ok\(text\)/.test(schema),
      'conferência de token não é chamável direto por anon');
    for (const fn of ['vps_snapshot_list', 'vps_snapshot_chunks', 'vps_snapshot_put_chunks',
      'vps_snapshot_commit', 'vps_snapshot_delete']) {
      assert(new RegExp('grant execute on function public\\.' + fn + '\\(').test(schema), fn);
    }
    ok(true, 'RPCs de snapshot liberadas para anon (gated pelo token de conta)');
    ok(/419430400/.test(schema) && /2000000/.test(schema) && /jsonb_array_length\(p_chunks\) > 8/.test(schema),
      'tetos dos snapshots no schema (400 MB, pedaço 2 MB, 8 por chamada)');
    ok(/security definer/.test(schema) && /set search_path = public, extensions, pg_temp/.test(schema),
      'funções security definer com search_path travado');

    console.log('\ncloudaccount: ' + n + ' PASS');
  } finally {
    if (savedEnv.url === undefined) delete process.env.VPS_SUPABASE_URL;
    else process.env.VPS_SUPABASE_URL = savedEnv.url;
    if (savedEnv.key === undefined) delete process.env.VPS_SUPABASE_ANON_KEY;
    else process.env.VPS_SUPABASE_ANON_KEY = savedEnv.key;
  }
})().catch((e) => { console.error(e); process.exit(1); });
