'use strict';
// services/cloudaccount.js — conta na nuvem (Supabase) para entrar num
// aparelho novo só com usuário+senha, sem código de pareamento e sem o
// usuário conectar nada.
//
// Como funciona, sem maquiagem:
//  * A configuração PÚBLICA do projeto (URL + chave anon/publishable) vem,
//    nesta ordem: data/accountsync.json (aparelho já conectado), variáveis
//    de ambiente VPS_SUPABASE_URL/VPS_SUPABASE_ANON_KEY, ou o arquivo
//    supabase-public.json empacotado no app. A chave anon é pública por
//    design (vai em qualquer app/site); quem protege os dados é o RLS
//    default-deny + as RPCs security definer do supabase/schema.sql.
//  * A chave service_role NUNCA entra aqui como config pública (é recusada
//    se aparecer no lugar da anon) e nunca é empacotada no app. Ela só é
//    lida de data/accountsync.json — onde o dono colou no painel do
//    aparelho principal — para REGISTRAR/atualizar a conta na nuvem.
//  * Login: a senha vai por HTTPS direto para a RPC vps_account_login e é
//    conferida DENTRO do Postgres (bcrypt). O hash nunca sai do banco.
//    A RPC devolve um token de conta (30 dias) e a chave de sincronização
//    EMBRULHADA com uma chave derivada da senha (scrypt + AES-256-GCM):
//    sem a senha, o embrulho não abre nem para quem lê o banco.
//  * Senha e chave de sync em texto puro NUNCA são gravadas em disco.
//    Em disco (modo 600) ficam só: usuário, token de conta, validade e URL.
//
// Limite honesto: sem config pública (supabase-public.json ainda com null
// e aparelho sem accountsync.json/env), o login na nuvem responde
// CLOUD_NOT_CONFIGURED — não inventamos URL/chave do projeto do dono.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic, readJsonWithBak } = require('./atomicjson');
const { validateSupabaseUrl, validateKey, keyRole } = require('./accountsync');

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // igual ao schema (30 dias)
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 200); }

// Embrulha a chave de sync com a senha: salt aleatório de 16 bytes (hex) +
// KEK scrypt(senha, salt) + AES-256-GCM. Formato do embrulho em base64:
// iv(12) | tag(16) | ciphertext. É o mesmo formato que o login desembrulha.
function wrapSyncKey(password, syncKey) {
  const salt = crypto.randomBytes(16);
  const kek = crypto.scryptSync(String(password), salt, 32, SCRYPT_OPTS);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const ct = Buffer.concat([cipher.update(syncKey), cipher.final()]);
  const wrapped = Buffer.concat([iv, cipher.getAuthTag(), ct]);
  return { wrappedSyncKey: wrapped.toString('base64'), wrapSalt: salt.toString('hex') };
}

function unwrapSyncKey(password, wrappedB64, wrapSaltHex) {
  const salt = Buffer.from(String(wrapSaltHex || ''), 'hex');
  if (!salt.length) throw new Error('salt do embrulho inválido');
  const wrapped = Buffer.from(String(wrappedB64 || ''), 'base64');
  if (wrapped.length <= 12 + 16) throw new Error('embrulho da chave de sync inválido');
  const kek = crypto.scryptSync(String(password), salt, 32, SCRYPT_OPTS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', kek, wrapped.subarray(0, 12));
  decipher.setAuthTag(wrapped.subarray(12, 28));
  return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
}

function createCloudAccount(ctx, opts) {
  opts = opts || {};
  const DATA_DIR = ctx.DATA_DIR;
  const audit = typeof ctx.audit === 'function' ? ctx.audit : () => {};
  const ACCOUNT_FILE = path.join(DATA_DIR, 'cloudaccount.json');
  const SYNC_FILE = path.join(DATA_DIR, 'accountsync.json');
  const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
  const now = opts.now || (() => Date.now());
  // Raiz onde mora o supabase-public.json empacotado (../ a partir de
  // services/). rootOverride existe para teste e para o empacotamento.
  const rootDir = opts.rootOverride || path.join(__dirname, '..');

  function scrub(text, secrets) {
    let out = String(text || '');
    for (const secret of secrets || []) {
      if (secret) out = out.split(String(secret)).join('***');
    }
    return out
      .replace(/(sb_secret_|sb_publishable_)[A-Za-z0-9_-]+/g, '***')
      .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
      .slice(0, 240);
  }

  // Valida um candidato a config pública. Devolve {url, anonKey} ou null —
  // fonte inválida é pulada para a próxima, nunca quebra a resolução.
  function validPublicConfig(urlRaw, anonKeyRaw) {
    const urlCheck = validateSupabaseUrl(urlRaw || '');
    if (urlCheck.error) return null;
    const keyCheck = validateKey(anonKeyRaw || '', 'anon');
    if (keyCheck.error) return null;
    // Cinto e suspensório: service_role jamais vira config pública.
    if (keyRole(keyCheck.key) === 'service_role') return null;
    return { url: urlCheck.url, anonKey: keyCheck.key };
  }

  function loadAccountSync() {
    const d = readJsonWithBak(SYNC_FILE, null);
    return d && typeof d === 'object' ? d : null;
  }
  function loadCloudAccount() {
    const d = readJsonWithBak(ACCOUNT_FILE, null);
    return d && typeof d === 'object' ? d : null;
  }

  function resolvePublicConfig() {
    try {
      const sync = loadAccountSync();
      const sb = sync && sync.supabase && typeof sync.supabase === 'object' ? sync.supabase : null;
      if (sb) {
        const cfg = validPublicConfig(sb.url, sb.anonKey);
        if (cfg) return { ...cfg, source: 'accountsync' };
      }
    } catch (e) { /* fonte inválida: tenta a próxima */ }
    try {
      const cfg = validPublicConfig(process.env.VPS_SUPABASE_URL, process.env.VPS_SUPABASE_ANON_KEY);
      if (cfg) return { ...cfg, source: 'env' };
    } catch (e) { /* idem */ }
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(rootDir, 'supabase-public.json'), 'utf8'));
      if (raw && typeof raw === 'object') {
        const cfg = validPublicConfig(raw.url, raw.anonKey);
        if (cfg) return { ...cfg, source: 'bundled' };
      }
    } catch (e) { /* sem arquivo ou inválido: sem config pública */ }
    return null;
  }

  async function rpc(cfg, key, fnName, body) {
    const init = {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
      init.signal = AbortSignal.timeout(15000);
    }
    const r = await fetchImpl(cfg.url + '/rest/v1/rpc/' + fnName, init);
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    return { status: r.status, ok: r.ok, data };
  }

  function isSchemaMissing(resp) {
    return resp.status === 404 || (resp.data && resp.data.code === 'PGRST202');
  }
  const SCHEMA_MISSING_ERROR = 'A conta na nuvem ainda não foi ativada no projeto Supabase: rode o supabase/schema.sql atualizado uma vez no SQL Editor do projeto (no aparelho principal) e tente de novo.';

  // Grava a config pública resolvida em data/accountsync.json para o resto
  // do app (registro de aparelhos/cloudsync) enxergar o mesmo projeto,
  // preservando device/pairing/pairedDevices e a serviceKey que já existir.
  function mergePublicConfigIntoAccountSync(cfg) {
    const existing = loadAccountSync() || {};
    const sb = existing.supabase && typeof existing.supabase === 'object' ? existing.supabase : {};
    const merged = {
      ...existing,
      supabase: {
        url: cfg.url,
        anonKey: cfg.anonKey,
        serviceKey: sb.serviceKey || null,
        connectedAt: sb.connectedAt || now(),
      },
      device: existing.device && typeof existing.device === 'object' ? existing.device : null,
      pairing: existing.pairing && typeof existing.pairing === 'object' ? existing.pairing : null,
      pairedDevices: Array.isArray(existing.pairedDevices) ? existing.pairedDevices : [],
      lastSync: existing.lastSync || null,
      lastPing: existing.lastPing || null,
    };
    writeJsonAtomic(SYNC_FILE, merged, 0o600);
  }

  async function cloudLogin(username, password) {
    const user = clean(username, 64);
    const pass = String(password == null ? '' : password);
    const fail = (code, error, extra) => {
      try { audit(null, 'cloudaccount_login', user || null, 'fail', code); } catch (e) {}
      return { ok: false, code, error, ...(extra || {}) };
    };
    const cfg = resolvePublicConfig();
    if (!cfg) {
      return fail('CLOUD_NOT_CONFIGURED',
        'A conta na nuvem ainda não foi ativada neste app: falta a configuração pública do projeto Supabase (URL + chave anon) empacotada. Nada para você conectar aqui — isso entra numa atualização do app.');
    }
    let resp;
    try {
      resp = await rpc(cfg, cfg.anonKey, 'vps_account_login', { p_username: user, p_password: pass });
    } catch (e) {
      return fail('CLOUD_UNREACHABLE',
        'Não consegui falar com a nuvem da conta agora (sem internet ou projeto pausado). Tente de novo em instantes.');
    }
    if (isSchemaMissing(resp)) return fail('CLOUD_SCHEMA_MISSING', SCHEMA_MISSING_ERROR);
    if (!resp.ok) {
      return fail('CLOUD_UNREACHABLE',
        'A nuvem da conta recusou a chamada (HTTP ' + resp.status + '). Confira a internet e tente de novo.');
    }
    const data = resp.data;
    if (!data || typeof data !== 'object' || data.ok !== true) {
      if (data && data.locked) {
        return fail('CLOUD_LOCKED',
          'Conta bloqueada temporariamente por tentativas erradas. Aguarde alguns minutos e tente de novo.',
          { lockedUntil: data.locked_until || null });
      }
      // Genérico de propósito: não diz se o usuário existe.
      return fail('CLOUD_INVALID_CREDENTIALS', 'Usuário ou senha inválidos.');
    }
    if (!data.token || typeof data.token !== 'string') {
      return fail('CLOUD_UNREACHABLE', 'A nuvem da conta respondeu sem token. Tente de novo.');
    }
    const resultUsername = clean(data.username, 64) || user;
    const role = clean(data.role, 32) || 'user';
    let tokenExpiresAt = now() + TOKEN_TTL_MS;
    if (data.expires_at) {
      const parsed = Date.parse(data.expires_at);
      if (Number.isFinite(parsed)) tokenExpiresAt = parsed;
    }

    // Desembrulha a chave de sync com a senha. Se o embrulho não abrir
    // (senha trocada sem re-registrar, dado corrompido), o login continua
    // válido — só a restauração automática fica sem chave, declarado.
    let syncKey = null;
    let syncKeyError = null;
    if (data.wrapped_sync_key && data.wrap_salt) {
      try {
        syncKey = unwrapSyncKey(pass, data.wrapped_sync_key, data.wrap_salt);
      } catch (e) {
        syncKey = null;
        syncKeyError = 'Login ok, mas a chave de sincronização guardada na nuvem não abriu com esta senha (provavelmente a senha foi trocada sem re-registrar a conta no aparelho principal).';
      }
    }

    let persistError = null;
    try {
      const existing = loadCloudAccount() || {};
      writeJsonAtomic(ACCOUNT_FILE, {
        username: resultUsername,
        accountToken: data.token,
        tokenExpiresAt,
        supabaseUrl: cfg.url,
        lastRegister: existing.lastRegister || null,
      }, 0o600);
      mergePublicConfigIntoAccountSync(cfg);
    } catch (e) {
      persistError = 'Login ok, mas não consegui gravar a sessão da conta neste aparelho: ' + scrub(e.message, [pass, data.token]);
    }
    try { audit(null, 'cloudaccount_login', resultUsername, 'ok', 'login na conta da nuvem'); } catch (e) {}
    return {
      ok: true,
      username: resultUsername,
      role,
      accountToken: data.token,
      tokenExpiresAt,
      syncKey,
      syncKeyError,
      ...(persistError ? { persistError } : {}),
    };
  }

  // Registra/atualiza a conta na nuvem. Só o aparelho principal faz isso:
  // exige a service_role que o dono colou no painel (data/accountsync.json).
  // Nunca lança — devolve {ok:false, code, error} e grava lastRegister.
  async function registerAccount(username, password, role, syncKeyBuffer) {
    const user = clean(username, 64);
    const pass = String(password == null ? '' : password);
    let serviceKey = null;
    const finish = (result) => {
      try {
        const existing = loadCloudAccount() || {};
        writeJsonAtomic(ACCOUNT_FILE, {
          ...existing,
          lastRegister: {
            at: now(),
            ok: Boolean(result.ok),
            error: result.ok ? null : scrub(result.error || result.code || 'falha', [pass, serviceKey]),
          },
        }, 0o600);
      } catch (e) { /* registrar o resultado nunca pode quebrar o fluxo */ }
      try {
        audit(null, 'cloudaccount_register', user || null, result.ok ? 'ok' : 'fail',
          result.ok ? 'conta registrada na nuvem' : (result.code || 'falha'));
      } catch (e) {}
      return result;
    };
    try {
      const sync = loadAccountSync();
      const sb = sync && sync.supabase && typeof sync.supabase === 'object' ? sync.supabase : null;
      serviceKey = sb && sb.serviceKey ? String(sb.serviceKey) : null;
      if (!serviceKey || validateKey(serviceKey, 'service').error) {
        return finish({
          ok: false, code: 'NO_SERVICE_KEY',
          error: 'Sem a chave service_role neste aparelho não dá para registrar a conta na nuvem (ela só fica no aparelho principal, colada no painel).',
        });
      }
      const cfg = validPublicConfig(sb.url, sb.anonKey) || resolvePublicConfig();
      if (!cfg) {
        return finish({
          ok: false, code: 'CLOUD_NOT_CONFIGURED',
          error: 'Projeto Supabase sem URL/chave anon válidas neste aparelho — conecte no painel antes de registrar a conta.',
        });
      }
      let wrappedSyncKey = null;
      let wrapSalt = null;
      if (syncKeyBuffer != null) {
        const keyBuf = Buffer.isBuffer(syncKeyBuffer) ? syncKeyBuffer : Buffer.from(syncKeyBuffer);
        if (keyBuf.length) {
          const wrapped = wrapSyncKey(pass, keyBuf);
          wrappedSyncKey = wrapped.wrappedSyncKey;
          wrapSalt = wrapped.wrapSalt;
        }
      }
      let resp;
      try {
        resp = await rpc(cfg, serviceKey, 'vps_account_register', {
          p_username: user,
          p_password: pass,
          p_role: clean(role, 32) || 'user',
          p_wrapped_sync_key: wrappedSyncKey,
          p_wrap_salt: wrapSalt,
        });
      } catch (e) {
        return finish({
          ok: false, code: 'CLOUD_UNREACHABLE',
          error: 'Não consegui falar com a nuvem da conta para registrar (sem internet ou projeto pausado).',
        });
      }
      if (isSchemaMissing(resp)) {
        return finish({ ok: false, code: 'CLOUD_SCHEMA_MISSING', error: SCHEMA_MISSING_ERROR });
      }
      if (!resp.ok || (resp.data && typeof resp.data === 'object' && resp.data.ok === false)) {
        const detail = resp.data && (resp.data.message || resp.data.error);
        return finish({
          ok: false, code: 'CLOUD_REGISTER_FAILED',
          error: 'O registro da conta na nuvem falhou (HTTP ' + resp.status + ')' +
            (detail ? ': ' + scrub(detail, [pass, serviceKey]) : '.'),
        });
      }
      return finish({ ok: true });
    } catch (e) {
      return finish({
        ok: false, code: 'CLOUD_REGISTER_FAILED',
        error: 'O registro da conta na nuvem falhou: ' + scrub(e.message, [pass, serviceKey]),
      });
    }
  }

  // Ativação em um toque (aparelho novo, sem tablet): aceita URL do projeto
  // OU link do dashboard (extrai o ref), só chave anon/publishable — service
  // role é recusada aqui também. Grava em accountsync.json (600) preservando
  // o resto; a partir daí o login com conta existente funciona neste aparelho.
  function normalizeProjectUrl(raw) {
    const v = clean(raw, 300);
    const dash = v.match(/supabase\.com\/dashboard\/project\/([a-z0-9]{10,})/i);
    if (dash) return 'https://' + dash[1].toLowerCase() + '.supabase.co';
    const bare = v.match(/^([a-z0-9]{10,})$/i);
    if (bare) return 'https://' + bare[1].toLowerCase() + '.supabase.co';
    return v;
  }
  function savePublicConfig(urlRaw, anonKeyRaw) {
    const url = normalizeProjectUrl(urlRaw);
    if (keyRole(clean(anonKeyRaw, 500)) === 'service_role') {
      return { ok: false, code: 'SERVICE_KEY_REFUSED', error: 'Essa é a chave secreta (service_role) — ela nunca entra aqui. Cole a chave publishable/anon.' };
    }
    const cfg = validPublicConfig(url, anonKeyRaw);
    if (!cfg) return { ok: false, code: 'INVALID_CONFIG', error: 'URL ou chave publishable inválida. Cole a URL do projeto (https://SEU-PROJETO.supabase.co) e a chave publishable/anon.' };
    mergePublicConfigIntoAccountSync(cfg);
    try { audit(null, 'cloudaccount_config', cfg.url, 'ok', 'config pública ativada neste aparelho'); } catch (e) {}
    return { ok: true, url: cfg.url, source: 'accountsync' };
  }
  function schemaSql() {
    try { return fs.readFileSync(path.join(rootDir, 'supabase', 'schema.sql'), 'utf8'); }
    catch (e) { return null; }
  }
  function activationInfo() {
    const cfg = resolvePublicConfig();
    const ref = cfg ? (cfg.url.match(/^https:\/\/([a-z0-9-]+)\.supabase\.co/) || [])[1] : null;
    return {
      configured: Boolean(cfg), source: cfg ? cfg.source : null,
      supabaseUrl: cfg ? cfg.url : null,
      sqlEditorUrl: ref ? 'https://supabase.com/dashboard/project/' + ref + '/sql/new' : 'https://supabase.com/dashboard',
      apiKeysUrl: ref ? 'https://supabase.com/dashboard/project/' + ref + '/settings/api' : 'https://supabase.com/dashboard',
    };
  }

  function status() {
    const cfg = resolvePublicConfig();
    const cloud = loadCloudAccount();
    return {
      configured: Boolean(cfg),
      source: cfg ? cfg.source : null,
      supabaseUrl: cfg ? cfg.url : null,
      username: cloud && cloud.username ? cloud.username : null,
      hasAccountToken: Boolean(cloud && cloud.accountToken),
      tokenExpiresAt: cloud && cloud.tokenExpiresAt ? cloud.tokenExpiresAt : null,
      lastRegister: cloud && cloud.lastRegister ? cloud.lastRegister : null,
    };
  }

  function getAccountToken() {
    const cloud = loadCloudAccount();
    if (!cloud || !cloud.accountToken) return null;
    if (cloud.tokenExpiresAt && cloud.tokenExpiresAt <= now()) return null;
    const cfg = resolvePublicConfig();
    if (!cfg) return null;
    return {
      token: cloud.accountToken,
      url: cfg.url,
      anonKey: cfg.anonKey,
      expiresAt: cloud.tokenExpiresAt || null,
    };
  }

  return { resolvePublicConfig, cloudLogin, registerAccount, status, getAccountToken, savePublicConfig, schemaSql, activationInfo, normalizeProjectUrl };
}

module.exports = { createCloudAccount, _wrapSyncKey: wrapSyncKey, _unwrapSyncKey: unwrapSyncKey };
