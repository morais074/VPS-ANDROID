'use strict';
// services/cloudsync.js — estado da VPS salvo na nuvem (Supabase), criptografado.
//
// Problema que resolve: trocar de aparelho (emulador -> tablet, outra casa/
// wifi) sem perder contas, bots, cores, quadros e configurações. O estado
// (banco da VPS, data/*.json, .vps/**, server-data.json, data/.data,
// public/uploads/** (mídia do usuário) e local-servers/** de cada projeto —
// Fábrica e Quadro rodam como projetos; caches regeneráveis de data/
// (clips/tmp/modelos/browser-profile etc.) e .data/backups ficam fora) vira um snapshot
// tar.gz CRIPTOGRAFADO (AES-256-GCM) e sobe em pedaços para o Supabase já
// conectado no accountsync. No aparelho novo: conectar o mesmo Supabase,
// importar o código de recuperação e restaurar.
//
// Segurança, sem maquiagem:
//  - A chave de sincronização (32 bytes aleatórios) fica só neste aparelho
//    (data/cloudsync.json, modo 600) e no código de recuperação que o dono
//    guarda. O Supabase recebe só o blob criptografado: nem ele, nem quem
//    vazar o banco, lê o estado. Senha de usuário nunca vai em texto puro —
//    dentro do blob vão só os hashes scrypt que já estão no vps.db.
//  - Arquivos de segredo (keys.json, github.json, stripe.json,
//    accountsync.json, cloudsync.json, .env, credentials/secrets/tokens,
//    *.pem/*.key, chave de assinatura etc.) NÃO entram no snapshot, nem
//    dentro dos projetos (ex.: bots/*/secrets.json). E chave dentro do
//    estado JSON (server-data.json da Fábrica, saas.json do Quadro:
//    stripeConfig.secretKey, commerceConfig.accessToken/apiKey/
//    webhookSecret, aiProviders[].apiKey, tokens OAuth, discordWebhookUrl)
//    é APAGADA da cópia que sobe — o manifesto lista os campos limpos
//    (sem valores) em cleanedSecretFields. Hash/salt de senha, chave
//    pública e publishable ficam (login continua). Limite honesto: chave
//    de API/token precisa ser reconectado no aparelho novo; no mesmo
//    aparelho o restore preserva a chave local. Trocar só uma chave não
//    gera pendência, porque a cópia limpa não muda. JSON de estado
//    inválido cancela o sync nomeando o arquivo (nunca sobe cru).
//  - As chaves do Supabase são lidas de data/accountsync.json (nunca
//    duplicadas, nunca devolvidas na API). Dois transportes: service_role
//    direto nas tabelas (aparelho antigo/tablet) OU token da conta
//    (data/cloudaccount.json, modo 600, gravado no login com conta
//    existente) chamando as RPCs vps_snapshot_* com a anon — aparelho
//    novo não precisa colar chave nenhuma. O token da conta nunca entra
//    no snapshot (cloudaccount.json é arquivo de segredo) nem volta na API.
//  - Restore verifica checksum do blob, decripta e confere hash de cada
//    arquivo e caminho seguro ANTES de escrever; código de recuperação
//    errado não toca em nada. Antes de sobrescrever, copia o estado atual
//    para data/backups/pre-cloud-restore-<data>/. Arquivo local que não
//    está no snapshot NÃO é apagado (segredos do destino são preservados);
//    exclusão feita num aparelho não se propaga apagando no outro.
//  - Conflito: se este aparelho mudou desde o último sync/restauração e o
//    snapshot é de outro aparelho, restore responde 409 CONFLITO e só
//    sobrescreve com force:true. Primeiro restore num aparelho que nunca
//    sincronizou é permitido (o backup prévio protege o que havia).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { writeJsonAtomic, readJsonWithBak } = require('./atomicjson');
const { qrSvg } = require('./qrcode');
const portability = require('./portability');

const FORMAT = 'morais-vps-cloudsync';
const FORMAT_VERSION = 1;
// Tetos por arquivo (auditoria 2026-12-12): estado .json/.db/.sqlite até
// 64 MB (o saas.json do Quadro já passa de 12 MB); mídia/outros até 25 MB.
// Acima disso o arquivo fica fora e é listado em skipped — nunca em silêncio.
const MAX_STATE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILE_BYTES = MAX_MEDIA_FILE_BYTES; // compat: teto genérico
// Teto do snapshot inteiro: acima disso o sync falha nomeando os maiores
// arquivos, sem upload parcial.
const MAX_SNAPSHOT_BYTES = 400 * 1024 * 1024;
function capForRel(rel) {
  return /\.(json|db|sqlite|sqlite3)$/i.test(rel) ? MAX_STATE_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
}
// Caches/modelos regeneráveis e backups locais: nunca sobem (auditoria
// 2026-12-12 — data/clips sozinho tinha 880 MB). Devolve o motivo ou null.
function excludedDirReason(rel) {
  if (/^projects\/[^/]+\/data\/(clips|tmp|argos|tts|remotion-bundle|remotion-renders|manim-renders)(\/|$)/.test(rel)) {
    return 'cache/modelo regenerável (não viaja)';
  }
  if (/^projects\/[^/]+\/data\/browser-profile[^/]*(\/|$)/.test(rel)) {
    return 'perfil do navegador interno (não sincroniza — relogar no aparelho novo)';
  }
  if (/^projects\/[^/]+\/data\/sfx\/cache(\/|$)/.test(rel)) {
    return 'cache de SFX regenerável (não viaja)';
  }
  if (/^projects\/[^/]+\/\.data\/backups(\/|$)/.test(rel)) {
    return 'backup local do projeto (não viaja — o snapshot já é o backup)';
  }
  if (/^projects\/[^/]+\/public\/uploads\/browser(\/|$)/.test(rel)) {
    return 'screenshots do navegador interno (sessão logada — não viaja)';
  }
  return null;
}
const CHUNK_BYTES = 400 * 1024; // pedaço cru por linha no Supabase
const KEEP_SNAPSHOTS = 5;
const SKIP_DIRS = new Set(['node_modules', '.git']);
const SECRET_BASENAMES = new Set([
  'keys.json', 'github.json', 'stripe.json', 'accountsync.json', 'cloudsync.json',
  'cloudaccount.json', // token da conta do login na nuvem — nunca viaja
]);

function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 200); }
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 600000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
        error: err || null,
      });
    });
  });
}
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

// Segredo nunca viaja: reaproveita a regra da portabilidade e amplia
// (accountsync/cloudsync têm as chaves, *-token.json, signing-key etc.).
function isSecretRel(rel) {
  const base = path.posix.basename(rel);
  if (SECRET_BASENAMES.has(base)) return true;
  if (portability.isSecretPath && portability.isSecretPath(rel)) return true;
  if (/^\.env($|\.)/i.test(base)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/i.test(base)) return true;
  if (/(^|[-_.])(secrets?|credentials?|tokens?|passwords?|passwd|private[-_]?key|signing[-_]?key|api[-_]?key|access[-_]?key)([-_.]|$)/i.test(base)) return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i.test(base)) return true;
  return false;
}
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split('/').every((p) => p && p !== '.' && p !== '..');
}
// Só estes caminhos podem voltar num restore (snapshot adulterado com
// data/keys.json ou código de projeto é recusado antes de escrever).
function allowedStateRel(rel) {
  if (!safeRel(rel) || isSecretRel(rel)) return false;
  if (/^data\/[^/]+\.(json|db)$/i.test(rel)) return true;
  if (rel.startsWith('.vps/')) return true;
  if (/^projects\/[^/]+\/server-data\.json$/i.test(rel)) return true;
  if (/^projects\/[^/]+\/(data|\.data)\//.test(rel)) return true;
  if (/^projects\/[^/]+\/public\/uploads\//.test(rel)) return true;
  if (/^projects\/[^/]+\/local-servers\//.test(rel)) return true;
  return false;
}

// ---------- limpeza de chaves dentro do estado JSON ----------
// Todo .json coletado é sanitizado (inclusive config em local-servers).
// JSON de ESTADO inválido (data/*.json, .vps/**.json, server-data.json,
// (data|.data)/**.json dos projetos) cancela o sync; .json de código/
// mídia inválido (ex.: tsconfig com comentários) vai cru, como código.
function isStateJsonRel(rel) {
  if (!/\.json$/i.test(rel)) return false;
  if (/^data\/[^/]+\.json$/i.test(rel)) return true;
  if (rel.startsWith('.vps/')) return true;
  if (/^projects\/[^/]+\/server-data\.json$/i.test(rel)) return true;
  if (/^projects\/[^/]+\/(data|\.data)\//.test(rel)) return true;
  return false;
}
// Fica: hash/salt de senha (login), chave pública e publishable.
function isKeepFieldKey(key) {
  const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return k.endsWith('hash') || k.endsWith('salt')
    || k === 'publickey' || k.includes('publishable');
}
// Campo de segredo pelo nome (apiKey, secretKey, accessToken,
// refreshToken, idToken, clientSecret, webhookSecret, privateKey,
// discordWebhookUrl, authorization, cookie, sessionToken, password em
// texto puro, qualquer campo *token*/*secret* etc.).
function isSecretFieldKey(key) {
  if (isKeepFieldKey(key)) return false;
  const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return k.includes('apikey') || k.includes('secret') || k.includes('token')
    || k.includes('privatekey') || k.includes('webhookurl')
    || k.includes('authorization') || k.endsWith('cookie') || k === 'cookies'
    || k.endsWith('password') || k.endsWith('passwd')
    || k.endsWith('credential') || k.endsWith('credentials')
    || k.includes('sessionid')
    || k.includes('sessionkey') || k === 'bearer'
    || k === 'jwt' || k.endsWith('servicekey') || k.includes('signingkey')
    || k.includes('encryptionkey') || k.includes('accesskey');
}
// Valor com cara de segredo conhecido, em qualquer campo.
const SECRET_VALUE_RE = new RegExp([
  '(sk|rk)_(live|test)_[A-Za-z0-9]', 'whsec_[A-Za-z0-9]',
  'ghp_[A-Za-z0-9]', 'github_pat_[A-Za-z0-9]',
  'sb_secret_[A-Za-z0-9]', 'xox[baprs]-[A-Za-z0-9]',
  'AKIA[0-9A-Z]{16}', '-----BEGIN [A-Z ]*PRIVATE KEY-----',
  'https://discord(?:app)?\\.com/api/webhooks/',
].join('|'));
// Apaga (vira '') toda string em campo de segredo ou com prefixo de
// segredo, recursivo; registra os caminhos limpos (sem valores).
// forceBlank propaga de um campo-pai de segredo (ex.: tokens:{access:…}).
function sanitizeJsonValue(value, fieldPath, cleaned, forceBlank) {
  if (typeof value === 'string') {
    if (value !== '' && (forceBlank || SECRET_VALUE_RE.test(value))) {
      cleaned.push(fieldPath || '$');
      return '';
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => sanitizeJsonValue(v, fieldPath + '[' + i + ']', cleaned, forceBlank));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      const keep = isKeepFieldKey(key);
      const childForce = !keep && (forceBlank || isSecretFieldKey(key));
      out[key] = sanitizeJsonValue(v, fieldPath ? fieldPath + '.' + key : key, cleaned, childForce);
    }
    return out;
  }
  return value;
}
// Buffer do JSON de estado -> {buffer, cleanedSecretFields}.
// Sem nada para limpar, devolve os bytes originais intactos.
// JSON inválido: erro nomeando o arquivo — nunca sobe cru (pode ter chave).
function sanitizeStateJsonBuffer(buf, rel, opts) {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (opts && opts.allowInvalid) return { buffer: buf, cleanedSecretFields: [] };
    const err = new Error('Arquivo de estado JSON inválido: ' + rel
      + ' — sincronização cancelada e nada foi enviado (arquivo inválido não sobe cru, pode conter chaves). '
      + 'Corrija ou apague esse arquivo e sincronize de novo.');
    err.code = 'STATE_JSON_INVALID'; err.status = 400;
    throw err;
  }
  const cleaned = [];
  const sanitized = sanitizeJsonValue(parsed, '', cleaned, false);
  if (!cleaned.length) return { buffer: buf, cleanedSecretFields: [] };
  const text = buf.toString('utf8');
  const indent = /\n[ \t]+"/.test(text) ? 2 : 0;
  const out = JSON.stringify(sanitized, null, indent) + (text.endsWith('\n') ? '\n' : '');
  return {
    buffer: Buffer.from(out, 'utf8'),
    cleanedSecretFields: cleaned.map((f) => rel + ':' + f),
  };
}
// Restore: onde o snapshot vem apagado ('') e o destino já tem segredo
// local no mesmo caminho, o segredo local fica (mesmo aparelho não perde
// a chave). Aparelho novo não tem local: fica '' = reconectar, honesto.
function mergeLocalSecrets(snapshotValue, localValue, forceBlank, merged, fieldPath) {
  if (typeof snapshotValue === 'string') {
    if (snapshotValue === '' && typeof localValue === 'string' && localValue !== ''
      && (forceBlank || SECRET_VALUE_RE.test(localValue))) {
      merged.push(fieldPath || '$');
      return localValue;
    }
    return snapshotValue;
  }
  if (Array.isArray(snapshotValue)) {
    return snapshotValue.map((v, i) => mergeLocalSecrets(
      v, Array.isArray(localValue) ? localValue[i] : undefined,
      forceBlank, merged, fieldPath + '[' + i + ']'));
  }
  if (snapshotValue && typeof snapshotValue === 'object') {
    const out = {};
    for (const [key, v] of Object.entries(snapshotValue)) {
      const keep = isKeepFieldKey(key);
      const childForce = !keep && (forceBlank || isSecretFieldKey(key));
      const localChild = (localValue && typeof localValue === 'object' && !Array.isArray(localValue))
        ? localValue[key] : undefined;
      out[key] = mergeLocalSecrets(v, localChild, childForce, merged,
        fieldPath ? fieldPath + '.' + key : key);
    }
    return out;
  }
  return snapshotValue;
}

// ---------- código de recuperação (chave de 32 bytes em base32) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function keyToRecoveryCode(key) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of key) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return 'MORAIS-' + out.replace(/(.{4})(?=.)/g, '$1-');
}
function recoveryCodeToKey(code) {
  const raw = clean(code, 200).toUpperCase().replace(/^MORAIS-?/, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0; let value = 0; const bytes = [];
  for (const ch of raw) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const key = Buffer.from(bytes);
  if (key.length !== 32) {
    const e = new Error('Código de recuperação inválido — confira se copiou inteiro (começa com MORAIS-). Nada foi alterado.');
    e.code = 'RECOVERY_CODE_INVALID'; e.status = 400;
    throw e;
  }
  return key;
}

function createCloudSync(ctx, opts) {
  opts = opts || {};
  const { send, readBody, requireAdmin, audit } = ctx;
  const ROOT = opts.rootOverride || ctx.ROOT || path.dirname(ctx.DATA_DIR || '.');
  const DATA_DIR = ctx.DATA_DIR && !opts.rootOverride ? ctx.DATA_DIR : path.join(ROOT, 'data');
  const PROJECTS_DIR = ctx.PROJECTS_DIR && !opts.rootOverride ? ctx.PROJECTS_DIR : path.join(ROOT, 'projects');
  const VPS_DIR = path.join(ROOT, '.vps');
  const STATE_FILE = path.join(DATA_DIR, 'cloudsync.json');
  const ACCOUNTSYNC_FILE = path.join(DATA_DIR, 'accountsync.json');
  const CLOUDACCOUNT_FILE = path.join(DATA_DIR, 'cloudaccount.json');
  const fetchImpl = opts.fetchImpl || ((...a) => fetch(...a));
  const now = opts.now || (() => Date.now());
  let timer = null;
  let busy = false; // sync/restore um de cada vez
  let lastAutoAttempt = 0;

  // ---------- estado local (chave + config + últimos resultados) ----------
  function loadState() {
    const d = readJsonWithBak(STATE_FILE, null);
    const base = {
      syncKeyB64: null, deviceIdFallback: null,
      auto: { enabled: true, intervalMinutes: 30 },
      lastSync: null, lastRestore: null, baselineHash: null,
    };
    if (!d || typeof d !== 'object') return base;
    return {
      syncKeyB64: typeof d.syncKeyB64 === 'string' ? d.syncKeyB64 : null,
      deviceIdFallback: d.deviceIdFallback || null,
      auto: {
        enabled: !(d.auto && d.auto.enabled === false),
        intervalMinutes: clampInterval(d.auto && d.auto.intervalMinutes),
      },
      lastSync: d.lastSync || null,
      lastRestore: d.lastRestore || null,
      baselineHash: d.baselineHash || null,
    };
  }
  function clampInterval(v) {
    const n = Math.floor(Number(v) || 30);
    return Math.min(24 * 60, Math.max(5, n));
  }
  function saveState(state) { writeJsonAtomic(STATE_FILE, state, 0o600); }

  function loadAccountSync() {
    const d = readJsonWithBak(ACCOUNTSYNC_FILE, null);
    if (!d || typeof d !== 'object') return { supabase: null, device: null };
    return {
      supabase: d.supabase && typeof d.supabase === 'object' ? d.supabase : null,
      device: d.device && typeof d.device === 'object' ? d.device : null,
    };
  }
  function deviceInfo(state) {
    const acc = loadAccountSync();
    if (acc.device && acc.device.deviceId) {
      return { deviceId: acc.device.deviceId, deviceLabel: acc.device.label || 'VPS (este aparelho)' };
    }
    if (!state.deviceIdFallback) {
      state.deviceIdFallback = 'vps_' + crypto.randomBytes(9).toString('hex');
      saveState(state);
    }
    return { deviceId: state.deviceIdFallback, deviceLabel: 'VPS (este aparelho)' };
  }
  // Token da conta (login com conta existente no aparelho novo): gravado
  // pelo cloudaccount em data/cloudaccount.json (600) como
  // {username, accountToken, tokenExpiresAt, supabaseUrl}. tokenExpiresAt
  // é ms epoch; ausente = trata como presente. Expirado = como se não
  // houvesse token (entrar de novo renova).
  function loadAccountToken() {
    const d = readJsonWithBak(CLOUDACCOUNT_FILE, null);
    if (!d || typeof d !== 'object') return null;
    const token = typeof d.accountToken === 'string' && d.accountToken ? d.accountToken : null;
    if (!token) return null;
    if (d.tokenExpiresAt !== undefined && d.tokenExpiresAt !== null) {
      let exp = Number(d.tokenExpiresAt);
      if (!Number.isFinite(exp)) exp = Date.parse(String(d.tokenExpiresAt));
      if (Number.isFinite(exp) && exp <= now()) return null;
    }
    return token;
  }
  function scrub(text) {
    let out = String(text || '');
    const sb = loadAccountSync().supabase;
    for (const secret of [sb && sb.anonKey, sb && sb.serviceKey, loadAccountToken()]) {
      if (secret) out = out.split(secret).join('***');
    }
    return out.replace(/(sb_secret_|sb_publishable_)[A-Za-z0-9_-]+/g, '***').slice(0, 300);
  }
  function ensureKey(state) {
    if (state.syncKeyB64) {
      const key = Buffer.from(state.syncKeyB64, 'base64');
      if (key.length === 32) return key;
    }
    const key = crypto.randomBytes(32);
    state.syncKeyB64 = key.toString('base64');
    saveState(state);
    return key;
  }
  function currentKey(state) {
    if (!state.syncKeyB64) return null;
    const key = Buffer.from(state.syncKeyB64, 'base64');
    return key.length === 32 ? key : null;
  }
  // Login com conta existente entrega a chave de sincronização da conta:
  // grava syncKeyB64 preservando todo o resto do estado (inclusive campos
  // que este módulo não conhece). Chave inválida não toca em nada.
  function setSyncKey(buffer) {
    const key = Buffer.isBuffer(buffer) ? buffer
      : (buffer instanceof Uint8Array ? Buffer.from(buffer) : null);
    if (!key || key.length !== 32) {
      const e = new Error('Chave de sincronização inválida: precisa ter exatamente 32 bytes. Nada foi alterado.');
      e.code = 'SYNC_KEY_INVALID'; e.status = 400;
      throw e;
    }
    const raw = readJsonWithBak(STATE_FILE, null);
    const state = (raw && typeof raw === 'object' && !Array.isArray(raw))
      ? { ...raw } : loadState();
    state.syncKeyB64 = key.toString('base64');
    saveState(state);
    return true;
  }
  function getSyncKey() {
    return ensureKey(loadState());
  }

  // ---------- coleta do estado ----------
  // Devolve {files:[{rel,abs,size,mode,isDb}], skipped, excludedSecrets}.
  function collect() {
    const files = []; const skipped = []; const excludedSecrets = [];
    const seen = new Set();
    function addFile(abs, rel) {
      if (seen.has(rel)) return;
      seen.add(rel);
      let st;
      try { st = fs.lstatSync(abs); } catch (e) { return; }
      if (st.isSymbolicLink()) { skipped.push({ path: rel, reason: 'link simbólico (não viaja)' }); return; }
      if (!st.isFile()) return;
      if (isSecretRel(rel)) { excludedSecrets.push(rel); return; }
      if (/\.bak$/i.test(rel) || /\.tmp-[0-9a-f]+$/i.test(rel)) {
        skipped.push({ path: rel, reason: 'backup/temporário local (não viaja)' }); return;
      }
      const cap = capForRel(rel);
      if (st.size > cap) {
        skipped.push({
          path: rel,
          reason: 'maior que ' + Math.round(cap / 1048576) + ' MB ('
            + (cap === MAX_STATE_FILE_BYTES ? 'teto de estado .json/.db' : 'teto de mídia/outros')
            + '; arquivo tem ' + Math.round(st.size / 1048576) + ' MB) — fora do snapshot',
        });
        return;
      }
      files.push({ rel, abs, size: st.size, mode: st.mode & 0o777, isDb: /\.(db|sqlite|sqlite3)$/i.test(rel) });
    }
    // .data/board-versions/<quadro>/<timestamp>.json: só a versão mais
    // recente de cada quadro sobe (as antigas são histórico local; 5 versões
    // já somavam 9,2 MB). As puladas são listadas em skipped.
    function walkBoardVersions(absDir, relDir) {
      let entries;
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (e) { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const rel = relDir + '/' + e.name;
        const abs = path.join(absDir, e.name);
        if (!e.isDirectory()) { addFile(abs, rel); continue; }
        if (SKIP_DIRS.has(e.name)) { skipped.push({ path: rel, reason: e.name + ' (não viaja)' }); continue; }
        let versions = [];
        try {
          versions = fs.readdirSync(abs, { withFileTypes: true })
            .filter((v) => !v.isDirectory())
            .map((v) => {
              let mtime = 0;
              try { mtime = fs.lstatSync(path.join(abs, v.name)).mtimeMs; } catch (err) {}
              return { name: v.name, mtime };
            })
            .sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
        } catch (err) {}
        versions.forEach((v, i) => {
          if (i === 0) addFile(path.join(abs, v.name), rel + '/' + v.name);
          else skipped.push({ path: rel + '/' + v.name, reason: 'versão antiga do quadro (só a mais recente sobe)' });
        });
      }
    }
    function walk(absDir, relDir) {
      const excluded = excludedDirReason(relDir);
      if (excluded) { skipped.push({ path: relDir, reason: excluded }); return; }
      if (/^projects\/[^/]+\/\.data\/board-versions$/.test(relDir)) {
        walkBoardVersions(absDir, relDir);
        return;
      }
      let entries;
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (e) { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const rel = relDir + '/' + e.name;
        const abs = path.join(absDir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) { skipped.push({ path: rel, reason: e.name + ' (não viaja)' }); continue; }
          const ex = excludedDirReason(rel);
          if (ex) { skipped.push({ path: rel, reason: ex }); continue; }
          walk(abs, rel);
        } else {
          addFile(abs, rel);
        }
      }
    }
    // data/: banco + jsons de estado no topo (subpastas como backups/
    // exports/uploads não entram — limite declarado no status).
    try {
      for (const e of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
        if (!e.isFile() && !e.isSymbolicLink()) continue;
        if (/\.(db|json)$/i.test(e.name) || isSecretRel('data/' + e.name)) {
          addFile(path.join(DATA_DIR, e.name), 'data/' + e.name);
        }
      }
    } catch (e) {}
    walk(VPS_DIR, '.vps');
    // projects/<app>: server-data.json + data/** + .data/** +
    // public/uploads/** (mídia do usuário) + local-servers/** (código dos
    // servidores locais) — mesmas regras de segredo/node_modules/.git.
    try {
      const projects = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
      for (const p of projects) {
        const pAbs = path.join(PROJECTS_DIR, p.name);
        addFile(path.join(pAbs, 'server-data.json'), 'projects/' + p.name + '/server-data.json');
        walk(path.join(pAbs, 'data'), 'projects/' + p.name + '/data');
        walk(path.join(pAbs, '.data'), 'projects/' + p.name + '/.data');
        walk(path.join(pAbs, 'public', 'uploads'), 'projects/' + p.name + '/public/uploads');
        walk(path.join(pAbs, 'local-servers'), 'projects/' + p.name + '/local-servers');
      }
    } catch (e) {}
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    return { files, skipped, excludedSecrets };
  }

  function isSqliteFile(abs) {
    try {
      const fd = fs.openSync(abs, 'r');
      try {
        const buf = Buffer.alloc(16);
        fs.readSync(fd, buf, 0, 16, 0);
        return buf.toString('latin1').startsWith('SQLite format 3');
      } finally { fs.closeSync(fd); }
    } catch (e) { return false; }
  }
  // Copia para o snapshot já sanitizando JSON de estado (chaves apagadas
  // da cópia; o arquivo local não é tocado). opts.raw = cópia completa,
  // só para o backup pré-restore local, que nunca sai do aparelho.
  // Devolve {cleanedSecretFields}.
  function copyStateFile(entry, destAbs, opts) {
    ensureDir(path.dirname(destAbs));
    if (!(opts && opts.raw) && /\.json$/i.test(entry.rel)) {
      const { buffer, cleanedSecretFields } = sanitizeStateJsonBuffer(
        fs.readFileSync(entry.abs), entry.rel,
        { allowInvalid: !isStateJsonRel(entry.rel) });
      fs.writeFileSync(destAbs, buffer);
      return { cleanedSecretFields };
    }
    if (entry.isDb && isSqliteFile(entry.abs)) {
      let DatabaseSync = null;
      try { ({ DatabaseSync } = require('node:sqlite')); } catch (e) {}
      if (DatabaseSync) {
        const db = new DatabaseSync(entry.abs, { readOnly: true });
        try { db.exec("VACUUM INTO '" + destAbs.replace(/'/g, "''") + "'"); }
        catch (e) { throw new Error('Snapshot consistente do banco ' + entry.rel + ' falhou: ' + e.message); }
        finally { try { db.close(); } catch (err) {} }
        return { cleanedSecretFields: [] };
      }
    }
    fs.copyFileSync(entry.abs, destAbs);
    return { cleanedSecretFields: [] };
  }
  // Hash de cada arquivo coletado, sempre dos bytes que sobem: banco =
  // snapshot VACUUM, JSON de estado = cópia já sanitizada. Por isso
  // trocar só uma chave de API não muda o hash nem gera pendência (a
  // cópia limpa é idêntica) — aceito e declarado no status.
  async function hashCollected(collected) {
    const manifestFiles = [];
    const cleanedSecretFields = [];
    for (const f of collected.files) {
      let sha; let size = f.size;
      if (/\.json$/i.test(f.rel)) {
        const sanitized = sanitizeStateJsonBuffer(fs.readFileSync(f.abs), f.rel,
          { allowInvalid: !isStateJsonRel(f.rel) });
        sha = sha256Buf(sanitized.buffer);
        size = sanitized.buffer.length;
        cleanedSecretFields.push(...sanitized.cleanedSecretFields);
      } else if (f.isDb && isSqliteFile(f.abs)) {
        const tmp = path.join(os.tmpdir(), 'morais-cloudsync-db-' + crypto.randomBytes(6).toString('hex') + '.db');
        try {
          copyStateFile(f, tmp);
          sha = await sha256File(tmp);
          size = fs.statSync(tmp).size;
        } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
      } else {
        sha = await sha256File(f.abs);
      }
      manifestFiles.push({ path: f.rel, size, sha256: sha, mode: f.mode });
    }
    return { manifestFiles, cleanedSecretFields };
  }
  function manifestHashOf(manifestFiles) {
    return sha256Buf(Buffer.from(JSON.stringify(
      manifestFiles.map((f) => [f.path, f.sha256, f.size])), 'utf8'));
  }
  async function currentManifestHash() {
    const collected = collect();
    const { manifestFiles, cleanedSecretFields } = await hashCollected(collected);
    return { collected, manifestFiles, cleanedSecretFields, hash: manifestHashOf(manifestFiles) };
  }

  // ---------- Supabase: dois transportes ----------
  // 'service': service_role direto nas tabelas (tablet/aparelho antigo,
  // requests idênticos aos de sempre). 'account': token da conta via RPCs
  // vps_snapshot_* com a anon (aparelho novo logado com conta existente,
  // sem colar chave). serviceKey presente vence — caminho antigo intacto.
  function requireSupabase() {
    const acc = loadAccountSync();
    const sb = acc.supabase;
    if (!sb || !sb.url || !sb.anonKey) {
      const e = new Error('Supabase não conectado neste aparelho. Entre com sua conta existente na tela de login para puxar tudo da nuvem.');
      e.code = 'SUPABASE_NOT_CONFIGURED'; e.status = 400;
      throw e;
    }
    const accountToken = loadAccountToken();
    if (!sb.serviceKey && !accountToken) {
      const e = new Error('Entre com sua conta existente na tela de login para puxar tudo da nuvem — o login libera os snapshots sem colar chave nenhuma. (Alternativa manual: cole a service_role em Ajustes → Entrar em outro aparelho; ela fica só neste servidor, arquivo 600, e nunca volta para a tela.)');
      e.code = 'SERVICE_KEY_REQUIRED'; e.status = 400;
      throw e;
    }
    return { ...sb, accountToken };
  }
  function transportOf(sb) {
    if (sb && sb.url && sb.anonKey && sb.serviceKey) return 'service';
    if (sb && sb.url && sb.anonKey && sb.accountToken) return 'account';
    return 'off';
  }
  async function restRequest(url, key, method, body, prefer) {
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
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(30000);
    let r;
    try { r = await fetchImpl(url, init); }
    catch (e) {
      const err = new Error('Sem conexão com o Supabase: ' + scrub(e.message));
      err.status = 502;
      throw err;
    }
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) {
      const msg = (data && (data.message || data.hint || data.code)) || ('HTTP ' + r.status);
      const hint = /vps_(state_(snapshots|chunks)|snapshot_)/.test(String(msg)) || r.status === 404
        ? ' — rode o supabase/schema.sql atualizado uma vez no SQL Editor (ele cria as tabelas e as funções do cloud sync sem apagar nada).'
        : '';
      const err = new Error(scrub('Supabase: ' + msg) + hint);
      err.status = 502;
      throw err;
    }
    return data;
  }
  async function supabaseFetch(method, restPath, body, prefer) {
    const sb = requireSupabase();
    return restRequest(sb.url + '/rest/v1/' + restPath, sb.serviceKey, method, body, prefer);
  }
  // RPC com a anon; quem autoriza é o token da conta dentro dos args
  // (validado no SQL). Token nunca vai em header nem volta em erro (scrub).
  async function rpcFetch(name, args) {
    const sb = requireSupabase();
    return restRequest(sb.url + '/rest/v1/rpc/' + name, sb.anonKey, 'POST', args);
  }
  const SNAPSHOT_SELECT = 'id,device_id,device_label,created_at,size_bytes,files,sha256,chunk_count';
  function mapSnapshot(r) {
    return {
      id: r.id,
      deviceId: r.device_id !== undefined ? r.device_id : r.deviceId,
      deviceLabel: r.device_label || r.deviceLabel || r.device_id || r.deviceId,
      createdAt: r.created_at !== undefined ? r.created_at : r.createdAt,
      sizeBytes: r.size_bytes !== undefined ? r.size_bytes : r.sizeBytes,
      files: r.files,
      sha256: r.sha256,
      chunkCount: r.chunk_count !== undefined ? r.chunk_count : r.chunkCount,
    };
  }
  // ----- helpers de transporte (service = REST direto, account = RPC) -----
  async function tListSnapshots() {
    const sb = requireSupabase();
    if (sb.serviceKey) {
      return supabaseFetch('GET',
        'vps_state_snapshots?select=' + SNAPSHOT_SELECT + '&order=created_at.desc&limit=20');
    }
    return rpcFetch('vps_snapshot_list', { p_token: sb.accountToken });
  }
  async function tGetChunks(snapshotId, offset, limit) {
    const sb = requireSupabase();
    if (sb.serviceKey) {
      return supabaseFetch('GET',
        'vps_state_chunks?snapshot_id=eq.' + encodeURIComponent(snapshotId)
        + '&select=idx,data&order=idx.asc&limit=' + limit + '&offset=' + offset);
    }
    return rpcFetch('vps_snapshot_chunks', {
      p_token: sb.accountToken, p_snapshot_id: snapshotId, p_offset: offset, p_limit: limit,
    });
  }
  async function tPutChunks(chunksArray) {
    const sb = requireSupabase();
    if (sb.serviceKey) {
      return supabaseFetch('POST', 'vps_state_chunks', chunksArray, 'return=minimal');
    }
    return rpcFetch('vps_snapshot_put_chunks', { p_token: sb.accountToken, p_chunks: chunksArray });
  }
  async function tCommitSnapshot(row) {
    const sb = requireSupabase();
    if (sb.serviceKey) {
      return supabaseFetch('POST', 'vps_state_snapshots', row, 'return=minimal');
    }
    return rpcFetch('vps_snapshot_commit', {
      p_token: sb.accountToken,
      p_id: row.id,
      p_device_id: row.device_id,
      p_device_label: row.device_label,
      p_created_at: row.created_at,
      p_size_bytes: row.size_bytes,
      p_files: row.files,
      p_sha256: row.sha256,
      p_chunk_count: row.chunk_count,
    });
  }
  async function tDeleteSnapshot(snapshotId) {
    const sb = requireSupabase();
    if (!sb.serviceKey) {
      return rpcFetch('vps_snapshot_delete', { p_token: sb.accountToken, p_snapshot_id: snapshotId });
    }
    let firstErr = null;
    try {
      await supabaseFetch('DELETE', 'vps_state_chunks?snapshot_id=eq.' + encodeURIComponent(snapshotId));
    } catch (e) { firstErr = e; }
    await supabaseFetch('DELETE', 'vps_state_snapshots?id=eq.' + encodeURIComponent(snapshotId));
    if (firstErr) throw firstErr;
    return null;
  }
  // Limpeza de órfãos de upload que falhou: a linha do snapshot pode nem
  // existir ainda — no RPC o delete único já cobre (schema trata).
  async function tDeleteChunksOnly(snapshotId) {
    const sb = requireSupabase();
    if (sb.serviceKey) {
      return supabaseFetch('DELETE', 'vps_state_chunks?snapshot_id=eq.' + encodeURIComponent(snapshotId));
    }
    return rpcFetch('vps_snapshot_delete', { p_token: sb.accountToken, p_snapshot_id: snapshotId });
  }
  async function listSnapshots() {
    const rows = await tListSnapshots();
    return (Array.isArray(rows) ? rows : []).map(mapSnapshot);
  }

  // ---------- status ----------
  async function status() {
    const state = loadState();
    const acc = loadAccountSync();
    const sb = acc.supabase;
    const dev = deviceInfo(state);
    let pendingChanges = true;
    let collected = { files: [], skipped: [], excludedSecrets: [] };
    let cleanedSecretFields = [];
    let snapshotBytes = null;
    let stateError = null;
    try {
      const cur = await currentManifestHash();
      collected = cur.collected;
      cleanedSecretFields = cur.cleanedSecretFields;
      snapshotBytes = cur.manifestFiles.reduce((sum, f) => sum + f.size, 0);
      pendingChanges = state.baselineHash
        ? cur.hash !== state.baselineHash
        : cur.manifestFiles.length > 0;
    } catch (e) {
      pendingChanges = true;
      stateError = scrub(e.message);
      try { collected = collect(); } catch (err) {}
    }
    if (snapshotBytes === null) {
      snapshotBytes = collected.files.reduce((sum, f) => sum + f.size, 0);
    }
    const accountToken = loadAccountToken();
    const transport = transportOf(sb ? { ...sb, accountToken } : null);
    const tudoSalvo = Boolean(transport !== 'off' && !pendingChanges
      && ((state.lastSync && state.lastSync.ok) || (state.lastRestore && state.lastRestore.ok)));
    return {
      configured: Boolean(sb && sb.url && sb.anonKey),
      hasServiceKey: Boolean(sb && sb.serviceKey),
      hasAccountToken: Boolean(accountToken),
      transport,
      deviceId: dev.deviceId,
      deviceLabel: dev.deviceLabel,
      tudoSalvo,
      pendingChanges,
      neverSynced: !state.lastSync && !state.lastRestore,
      lastSync: state.lastSync,
      lastRestore: state.lastRestore,
      auto: { enabled: state.auto.enabled, intervalMinutes: state.auto.intervalMinutes },
      recoveryKeySet: Boolean(currentKey(state)),
      excludedSecrets: collected.excludedSecrets,
      cleanedSecretFields,
      stateError,
      skipped: collected.skipped,
      snapshotBytes,
      snapshotOverLimit: snapshotBytes > MAX_SNAPSHOT_BYTES,
      limites: 'Arquivos de segredo não sobem e chaves dentro do estado JSON (apiKey, secretKey, '
        + 'tokens, webhook etc.) são apagadas da cópia antes de subir (campos em cleanedSecretFields, '
        + 'sem valores) — reconecte no aparelho novo; no mesmo aparelho o restore preserva a chave local. '
        + 'Trocar só uma chave não gera pendência, porque a cópia limpa não muda. '
        + 'JSON de estado inválido cancela o sync nomeando o arquivo. '
        + 'Estado .json/.db até 64 MB e mídia/outros até 25 MB por arquivo; acima disso fica fora '
        + '(listado em skipped). Snapshot inteiro até 400 MB — acima, o sync falha nomeando os maiores '
        + 'arquivos, sem upload parcial. Caches regeneráveis dos projetos (data/clips, tmp, argos, tts, '
        + 'remotion/manim, browser-profile, sfx/cache), .data/backups e screenshots do navegador interno '
        + 'não sobem; de board-versions sobe só a versão mais recente de cada quadro. Pastas de data/ da '
        + 'VPS além dos .json do topo (backups, exports, uploads) não entram. '
        + 'Apagar arquivo num aparelho não apaga no outro.',
    };
  }

  // Teto total do snapshot: erro honesto nomeando os maiores arquivos,
  // antes de qualquer upload (nada parcial sobe).
  function assertSnapshotFits(sizedFiles) {
    const total = sizedFiles.reduce((sum, f) => sum + f.size, 0);
    if (total <= MAX_SNAPSHOT_BYTES) return total;
    const largest = [...sizedFiles].sort((a, b) => b.size - a.size).slice(0, 5)
      .map((f) => (f.path || f.rel) + ' (' + Math.round(f.size / 1048576) + ' MB)')
      .join(', ');
    const e = new Error('Snapshot com ' + Math.round(total / 1048576) + ' MB passa do teto de '
      + Math.round(MAX_SNAPSHOT_BYTES / 1048576) + ' MB — nada foi enviado (sem upload parcial). '
      + 'Maiores arquivos: ' + largest + '. Apague ou mova mídia grande dos projetos e sincronize de novo.');
    e.code = 'SNAPSHOT_TOO_LARGE'; e.status = 413;
    throw e;
  }

  // ---------- sync (upload) ----------
  async function syncNow() {
    if (busy) return { ok: false, error: 'Já existe uma sincronização/restauração em andamento.', status: 409 };
    busy = true;
    const state = loadState();
    try {
      requireSupabase();
      const dev = deviceInfo(state);
      const key = ensureKey(state);
      const collected = collect();
      assertSnapshotFits(collected.files);

      // Monta o tar.gz em staging (hash sai do arquivo já copiado).
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-cloudsync-'));
      let blob; let manifest; let manifestHash;
      try {
        const payloadDir = path.join(staging, 'payload');
        const manifestFiles = [];
        const cleanedSecretFields = [];
        let totalBytes = 0;
        for (const f of collected.files) {
          const dest = path.join(payloadDir, f.rel);
          // JSON inválido lança aqui, antes de qualquer upload.
          cleanedSecretFields.push(...copyStateFile(f, dest).cleanedSecretFields);
          const st = fs.statSync(dest);
          manifestFiles.push({ path: f.rel, size: st.size, sha256: await sha256File(dest), mode: f.mode });
          totalBytes += st.size;
        }
        assertSnapshotFits(manifestFiles);
        manifestHash = manifestHashOf(manifestFiles);
        if (state.baselineHash && manifestHash === state.baselineHash
          && ((state.lastSync && state.lastSync.ok) || (state.lastRestore && state.lastRestore.ok))) {
          return {
            ok: true, skipped: true, reason: 'sem alterações desde o último sync — nada foi enviado',
            at: now(), snapshotId: (state.lastSync && state.lastSync.snapshotId) || null,
            cleanedSecretFields,
          };
        }
        manifest = {
          format: FORMAT, formatVersion: FORMAT_VERSION,
          createdAt: new Date(now()).toISOString(),
          device: { id: dev.deviceId, label: dev.deviceLabel },
          counts: { files: manifestFiles.length, bytes: totalBytes },
          files: manifestFiles,
          skipped: collected.skipped,
          excludedSecrets: collected.excludedSecrets,
          cleanedSecretFields,
          note: 'Arquivos de segredo fora e chaves dentro do estado JSON apagadas da cópia '
            + '(campos em cleanedSecretFields, sem valores) — reconecte no aparelho novo; '
            + 'no mesmo aparelho o restore preserva a chave local. Senhas só como hash, '
            + 'e o pacote inteiro vai criptografado.',
        };
        fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
        const tarFile = path.join(staging, 'snapshot.tar.gz');
        const r = await run('tar', ['-czf', tarFile, '-C', staging, 'manifest.json', 'payload']);
        if (r.code !== 0) {
          throw new Error('Falha ao criar o snapshot com tar (código ' + r.code + '): '
            + (r.stderr || '').trim().slice(0, 200)
            + (r.error && r.error.code === 'ENOENT' ? ' — o comando tar não foi encontrado neste aparelho.' : ''));
        }
        const plain = fs.readFileSync(tarFile);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
        blob = Buffer.concat([iv, cipher.getAuthTag(), enc]); // iv | tag | dados
      } finally {
        try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
      }

      const existing = await listSnapshots();
      // created_at sempre crescente: o snapshot novo nunca é o podado.
      const latestMs = existing.length ? Date.parse(existing[0].createdAt) || 0 : 0;
      const createdMs = Math.max(now(), latestMs + 1);
      const snapshotId = 'snap_' + createdMs.toString(36) + '_' + crypto.randomBytes(6).toString('hex');
      const chunks = [];
      for (let i = 0; i < blob.length; i += CHUNK_BYTES) {
        chunks.push({ snapshot_id: snapshotId, idx: chunks.length, data: blob.subarray(i, i + CHUNK_BYTES).toString('base64') });
      }
      try {
        // Pedaços primeiro, linha do snapshot por último = ponto de commit.
        for (let i = 0; i < chunks.length; i += 4) {
          await tPutChunks(chunks.slice(i, i + 4));
        }
        await tCommitSnapshot({
          id: snapshotId, device_id: dev.deviceId, device_label: dev.deviceLabel,
          created_at: new Date(createdMs).toISOString(),
          size_bytes: blob.length, files: manifest.counts.files,
          sha256: sha256Buf(blob), chunk_count: chunks.length,
        });
      } catch (e) {
        // Limpa pedaços órfãos do upload que falhou (melhor esforço).
        await tDeleteChunksOnly(snapshotId).catch(() => {});
        throw e;
      }
      // Mantém os últimos 5 snapshots (de qualquer aparelho).
      const all = await listSnapshots().catch(() => existing);
      for (const old of all.slice(KEEP_SNAPSHOTS)) {
        await tDeleteSnapshot(old.id).catch(() => {});
      }
      const fresh = loadState();
      fresh.lastSync = {
        at: now(), ok: true, error: null, snapshotId,
        sizeBytes: blob.length, files: manifest.counts.files,
        cleanedSecretFields: manifest.cleanedSecretFields.length,
      };
      fresh.baselineHash = manifestHash;
      saveState(fresh);
      return {
        ok: true, skipped: false, at: fresh.lastSync.at, snapshotId,
        sizeBytes: blob.length, files: manifest.counts.files,
        cleanedSecretFields: manifest.cleanedSecretFields,
      };
    } catch (e) {
      const fresh = loadState();
      fresh.lastSync = {
        at: now(), ok: false, error: scrub(e.message),
        snapshotId: (fresh.lastSync && fresh.lastSync.snapshotId) || null,
        sizeBytes: (fresh.lastSync && fresh.lastSync.sizeBytes) || null,
        files: (fresh.lastSync && fresh.lastSync.files) || null,
      };
      try { saveState(fresh); } catch (err) {}
      return { ok: false, error: fresh.lastSync.error, code: e.code || null, status: e.status || 502 };
    } finally {
      busy = false;
    }
  }

  // ---------- restore (download) ----------
  async function restore(optsIn) {
    const body = optsIn || {};
    if (busy) {
      const e = new Error('Já existe uma sincronização/restauração em andamento.');
      e.status = 409; throw e;
    }
    busy = true;
    try {
      requireSupabase();
      const state = loadState();
      const dev = deviceInfo(state);
      const snapshots = await listSnapshots();
      if (!snapshots.length) {
        const e = new Error('Nenhum snapshot na nuvem ainda. Sincronize no aparelho antigo primeiro.');
        e.code = 'NO_SNAPSHOT'; e.status = 404; throw e;
      }
      const snapshot = body.snapshotId
        ? snapshots.find((s) => s.id === body.snapshotId)
        : snapshots[0];
      if (!snapshot) {
        const e = new Error('Snapshot não encontrado: ' + clean(body.snapshotId, 80));
        e.code = 'NO_SNAPSHOT'; e.status = 404; throw e;
      }
      // Conflito: mudou aqui desde o último sync/restauração e o snapshot
      // é de outro aparelho -> não sobrescreve sem force explícito.
      // JSON local inválido não trava o restore (restaurar pode ser o
      // conserto): conta como pendência e o backup prévio guarda o cru.
      let cur;
      try { cur = await currentManifestHash(); }
      catch (e) {
        if (e.code !== 'STATE_JSON_INVALID') throw e;
        cur = { collected: collect(), manifestFiles: [], cleanedSecretFields: [], hash: null };
      }
      const pendingChanges = !cur.hash ? true : (state.baselineHash
        ? cur.hash !== state.baselineHash
        : cur.manifestFiles.length > 0);
      const hasBaseline = Boolean(state.baselineHash);
      if (pendingChanges && hasBaseline && snapshot.deviceId !== dev.deviceId && !body.force) {
        const e = new Error('Este aparelho tem alterações que ainda não foram sincronizadas e o snapshot é de outro aparelho ('
          + snapshot.deviceLabel + ', ' + snapshot.createdAt + '). Restaurar agora sobrescreveria essas alterações. '
          + 'Sincronize este aparelho antes, ou restaure com force para sobrescrever mesmo assim (um backup do estado atual é feito antes).');
        e.code = 'CONFLITO'; e.status = 409;
        e.details = { pendingChanges: true, snapshot, deviceId: dev.deviceId };
        throw e;
      }
      // Chave: código informado tem prioridade; senão a guardada.
      let key = null; let keyFromCode = false;
      if (body.recoveryCode) { key = recoveryCodeToKey(body.recoveryCode); keyFromCode = true; }
      else key = currentKey(state);
      if (!key) {
        const e = new Error('Este aparelho ainda não tem o código de recuperação. Importe o código do aparelho antigo (ou informe no restore) — sem ele o snapshot criptografado não abre.');
        e.code = 'RECOVERY_CODE_REQUIRED'; e.status = 400; throw e;
      }
      // Baixa os pedaços em ordem (paginado: PostgREST limita linhas).
      const rows = [];
      for (let offset = 0; ; offset += 500) {
        const page = await tGetChunks(snapshot.id, offset, 500);
        const list = Array.isArray(page) ? page : [];
        rows.push(...list);
        if (list.length < 500) break;
      }
      rows.sort((a, b) => a.idx - b.idx);
      if (rows.length !== snapshot.chunkCount || rows.some((r, i) => r.idx !== i)) {
        const e = new Error('Snapshot incompleto na nuvem (' + rows.length + ' de ' + snapshot.chunkCount
          + ' pedaços). Nada foi alterado — sincronize de novo no aparelho antigo.');
        e.code = 'SNAPSHOT_INCOMPLETE'; e.status = 502; throw e;
      }
      const blob = Buffer.concat(rows.map((r) => Buffer.from(String(r.data || ''), 'base64')));
      if (blob.length !== snapshot.sizeBytes || sha256Buf(blob) !== snapshot.sha256) {
        const e = new Error('Checksum do snapshot não confere (download corrompido). Nada foi alterado — tente de novo.');
        e.code = 'SNAPSHOT_CORRUPT'; e.status = 502; throw e;
      }
      let plain;
      try {
        const iv = blob.subarray(0, 12); const tag = blob.subarray(12, 28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        plain = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
      } catch (e) {
        const err = new Error('Código de recuperação errado para este snapshot (ou snapshot de outra conta/chave). Nada foi alterado.');
        err.code = 'RECOVERY_CODE_WRONG'; err.status = 400; throw err;
      }
      // Abre e verifica TUDO antes de escrever qualquer arquivo.
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-cloudsync-restore-'));
      try {
        const tarFile = path.join(staging, 'snapshot.tar.gz');
        fs.writeFileSync(tarFile, plain, { mode: 0o600 });
        const list = await run('tar', ['-tzf', tarFile]);
        if (list.code !== 0) {
          const e = new Error('Snapshot ilegível (tar.gz corrompido). Nada foi alterado.');
          e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
        }
        for (const entry of list.stdout.split('\n')) {
          const name = entry.trim().replace(/\/$/, '');
          if (!name) continue;
          if (!safeRel(name) || (name !== 'manifest.json' && name !== 'payload' && !name.startsWith('payload/'))) {
            const e = new Error('Snapshot contém caminho perigoso/inesperado (' + name.slice(0, 120) + '). Recusado — nada foi alterado.');
            e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
          }
        }
        const extractDir = path.join(staging, 'extract');
        ensureDir(extractDir);
        const ex = await run('tar', ['-xzf', tarFile, '--no-same-owner', '-C', extractDir]);
        if (ex.code !== 0) {
          const e = new Error('Falha ao abrir o snapshot: ' + (ex.stderr || '').trim().slice(0, 200) + '. Nada foi alterado.');
          e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
        }
        let manifest;
        try { manifest = JSON.parse(fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8')); }
        catch (e) {
          const err = new Error('Snapshot sem manifest.json válido. Nada foi alterado.');
          err.code = 'SNAPSHOT_CORRUPT'; err.status = 400; throw err;
        }
        if (manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION || !Array.isArray(manifest.files)) {
          const e = new Error('Formato de snapshot não reconhecido. Nada foi alterado.');
          e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
        }
        const payloadDir = path.join(extractDir, 'payload');
        const seen = new Set();
        for (const f of manifest.files) {
          if (!allowedStateRel(f.path) || seen.has(f.path)) {
            const e = new Error('Manifesto com caminho não permitido (' + String(f.path).slice(0, 120)
              + '). Recusado — nada foi alterado.');
            e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
          }
          seen.add(f.path);
          const abs = path.join(payloadDir, f.path);
          let st;
          try { st = fs.lstatSync(abs); } catch (e) {
            const err = new Error('Snapshot incompleto: falta ' + f.path + '. Nada foi alterado.');
            err.code = 'SNAPSHOT_CORRUPT'; err.status = 400; throw err;
          }
          if (!st.isFile() || st.size !== f.size || (await sha256File(abs)) !== f.sha256) {
            const e = new Error('Arquivo divergente no snapshot: ' + f.path + '. Nada foi alterado.');
            e.code = 'SNAPSHOT_CORRUPT'; e.status = 400; throw e;
          }
        }
        const rootFor = (rel) => {
          if (rel.startsWith('data/')) return path.join(DATA_DIR, rel.slice('data/'.length));
          if (rel.startsWith('projects/')) return path.join(PROJECTS_DIR, rel.slice('projects/'.length));
          return path.join(ROOT, rel); // .vps/**
        };
        // JSON de estado: limpa de novo na volta (snapshot antigo pode
        // ter chave dentro) e preserva a chave local onde o snapshot vem
        // apagado. Tudo calculado ANTES de escrever; JSON do snapshot
        // inválido recusa sem tocar em nada.
        const transformed = new Map(); // rel -> Buffer a escrever
        const cleanedSecretFields = [];
        const preservedLocalSecretFields = [];
        for (const f of manifest.files) {
          if (!/\.json$/i.test(f.path)) continue;
          const snapBuf = fs.readFileSync(path.join(payloadDir, f.path));
          let snapParsed;
          try { snapParsed = JSON.parse(snapBuf.toString('utf8').replace(/^\uFEFF/, '')); }
          catch (e) {
            if (!isStateJsonRel(f.path)) continue; // código/mídia: cru, como veio
            const err = new Error('Snapshot com JSON de estado inválido: ' + f.path
              + '. Recusado — nada foi alterado (não escrevo arquivo que pode conter chaves).');
            err.code = 'SNAPSHOT_CORRUPT'; err.status = 400; throw err;
          }
          const cleaned = [];
          const sanitized = sanitizeJsonValue(snapParsed, '', cleaned, false);
          cleanedSecretFields.push(...cleaned.map((x) => f.path + ':' + x));
          let localParsed;
          try { localParsed = JSON.parse(fs.readFileSync(rootFor(f.path), 'utf8')); }
          catch (e) { localParsed = undefined; }
          const merged = [];
          const finalValue = mergeLocalSecrets(sanitized, localParsed, false, merged, '');
          preservedLocalSecretFields.push(...merged.map((x) => f.path + ':' + x));
          if (cleaned.length || merged.length) {
            const text = snapBuf.toString('utf8');
            const indent = /\n[ \t]+"/.test(text) ? 2 : 0;
            transformed.set(f.path, Buffer.from(
              JSON.stringify(finalValue, null, indent) + (text.endsWith('\n') ? '\n' : ''), 'utf8'));
          }
        }
        // Backup do estado atual antes de sobrescrever qualquer coisa.
        // Backup é local e nunca sai do aparelho: cópia CRUA/completa
        // (com as chaves locais), para o backup ser de verdade.
        const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
        const backupDir = path.join(DATA_DIR, 'backups', 'pre-cloud-restore-' + stamp);
        ensureDir(backupDir);
        for (const f of cur.collected.files) {
          try { copyStateFile(f, path.join(backupDir, f.rel), { raw: true }); } catch (e) {
            try {
              ensureDir(path.dirname(path.join(backupDir, f.rel)));
              fs.copyFileSync(f.abs, path.join(backupDir, f.rel));
            } catch (err) {}
          }
        }
        fs.writeFileSync(path.join(backupDir, 'backup.json'), JSON.stringify({
          createdAt: new Date(now()).toISOString(), reason: 'antes de restaurar snapshot da nuvem',
          snapshotId: snapshot.id, fromDevice: snapshot.deviceLabel, files: cur.collected.files.map((f) => f.rel),
        }, null, 2));
        // Escreve por cima (atômico por arquivo). Arquivo local fora do
        // snapshot fica — inclusive segredos do destino.
        for (const f of manifest.files) {
          const dest = rootFor(f.path);
          ensureDir(path.dirname(dest));
          const tmp = dest + '.tmp-' + crypto.randomBytes(4).toString('hex');
          if (transformed.has(f.path)) fs.writeFileSync(tmp, transformed.get(f.path));
          else fs.copyFileSync(path.join(payloadDir, f.path), tmp);
          try { fs.chmodSync(tmp, f.mode || 0o600); } catch (e) {}
          fs.renameSync(tmp, dest);
          if (/\.db$/i.test(f.path)) {
            // WAL/SHM antigos não podem replayar por cima do banco restaurado.
            for (const suffix of ['-wal', '-shm', '-journal']) {
              try { fs.unlinkSync(dest + suffix); } catch (e) {}
            }
          }
        }
        // Baseline = estado local pós-restore (inclui extras preservados).
        const after = await currentManifestHash().catch(() => null);
        const fresh = loadState();
        if (keyFromCode) fresh.syncKeyB64 = key.toString('base64');
        const allCleaned = [...new Set([
          ...(Array.isArray(manifest.cleanedSecretFields) ? manifest.cleanedSecretFields : []),
          ...cleanedSecretFields,
        ])];
        const needReconnect = allCleaned.filter(
          (x) => !preservedLocalSecretFields.includes(x));
        fresh.lastRestore = {
          at: now(), ok: true, error: null, snapshotId: snapshot.id,
          fromDeviceId: snapshot.deviceId, fromDeviceLabel: snapshot.deviceLabel,
          files: manifest.files.length, preBackup: 'data/backups/' + path.basename(backupDir),
          cleanedSecretFields: allCleaned.length,
          preservedLocalSecretFields: preservedLocalSecretFields.length,
          needReconnect: needReconnect.length,
        };
        if (after) fresh.baselineHash = after.hash;
        saveState(fresh);
        let restarting = false;
        if (typeof ctx.requestRestart === 'function') {
          restarting = true;
          setTimeout(() => { try { ctx.requestRestart(); } catch (e) {} }, 500);
        }
        return {
          ok: true, snapshotId: snapshot.id, fromDeviceLabel: snapshot.deviceLabel,
          files: manifest.files.length, preBackup: fresh.lastRestore.preBackup, restarting,
          cleanedSecretFields: allCleaned,
          preservedLocalSecretFields,
          needReconnect,
          note: (restarting
            ? 'Restaurado e verificado. O servidor está reiniciando para reler banco e configurações — aguarde e recarregue.'
            : 'Restaurado e verificado. Reinicie a VPS para reler banco e configurações.')
            + (needReconnect.length
              ? ' ' + needReconnect.length + ' chave(s)/token(s) não viajam no snapshot: reconecte neste aparelho.'
              : ''),
        };
      } finally {
        try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
      }
    } catch (e) {
      if (e.code !== 'CONFLITO') {
        const fresh = loadState();
        fresh.lastRestore = {
          at: now(), ok: false, error: scrub(e.message),
          snapshotId: (fresh.lastRestore && fresh.lastRestore.snapshotId) || null,
        };
        try { saveState(fresh); } catch (err) {}
      }
      throw e;
    } finally {
      busy = false;
    }
  }

  // ---------- rotas (todas admin) ----------
  async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/cloudsync/')) return false;
    if (!requireAdmin(authUser, res, pathname)) return true;
    try {
      if (pathname === '/api/cloudsync/status' && req.method === 'GET') {
        send(res, 200, await status());
        return true;
      }
      if (pathname === '/api/cloudsync/config' && req.method === 'POST') {
        const body = await readBody(req);
        const state = loadState();
        if (body.autoEnabled !== undefined) state.auto.enabled = Boolean(body.autoEnabled);
        if (body.intervalMinutes !== undefined) state.auto.intervalMinutes = clampInterval(body.intervalMinutes);
        saveState(state);
        if (timer) { stop(); start(); } // novo intervalo vale já
        audit(authUser, 'cloudsync_config', null, 'ok',
          'auto=' + state.auto.enabled + ' intervalo=' + state.auto.intervalMinutes + 'min');
        send(res, 200, { ok: true, status: await status() });
        return true;
      }
      if (pathname === '/api/cloudsync/sync-now' && req.method === 'POST') {
        await readBody(req).catch(() => ({}));
        const result = await syncNow();
        audit(authUser, 'cloudsync_sync', result.snapshotId || null, result.ok ? 'ok' : 'fail',
          result.ok ? (result.skipped ? result.reason : result.files + ' arquivos, ' + result.sizeBytes + ' bytes')
            : result.error);
        send(res, result.ok ? 200 : (result.status || 502),
          Object.assign({}, result, { status: await status() }));
        return true;
      }
      if (pathname === '/api/cloudsync/snapshots' && req.method === 'GET') {
        const snapshots = await listSnapshots();
        send(res, 200, { snapshots });
        return true;
      }
      if (pathname === '/api/cloudsync/restore' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const result = await restore({
            snapshotId: body.snapshotId || null,
            recoveryCode: body.recoveryCode || null,
            force: Boolean(body.force),
          });
          audit(authUser, 'cloudsync_restore', result.snapshotId, 'ok',
            result.files + ' arquivos de ' + result.fromDeviceLabel + '; backup prévio ' + result.preBackup);
          send(res, 200, Object.assign({}, result, { status: await status() }));
        } catch (e) {
          audit(authUser, 'cloudsync_restore', body.snapshotId || null, e.code === 'CONFLITO' ? 'denied' : 'fail', scrub(e.message));
          send(res, e.status || 500, Object.assign(
            { error: scrub(e.message), code: e.code || null }, e.details || {}));
        }
        return true;
      }
      if (pathname === '/api/cloudsync/recovery-code' && req.method === 'POST') {
        await readBody(req).catch(() => ({}));
        const state = loadState();
        const key = ensureKey(state);
        const recoveryCode = keyToRecoveryCode(key);
        let qr = null;
        try { qr = qrSvg(recoveryCode); } catch (e) { qr = null; }
        audit(authUser, 'cloudsync_recovery_code', null, 'ok', 'código de recuperação exibido ao admin');
        send(res, 200, {
          recoveryCode, qrSvg: qr,
          note: 'Guarde este código fora do aparelho (foto/papel/gerenciador de senhas). '
            + 'É ele que abre o snapshot criptografado no aparelho novo. Sem ele, nem o Supabase consegue ler seus dados — e ninguém recupera.',
        });
        return true;
      }
      if (pathname === '/api/cloudsync/recovery-code/import' && req.method === 'POST') {
        const body = await readBody(req);
        const key = recoveryCodeToKey(body.recoveryCode); // lança 400 se inválido
        const state = loadState();
        const hadKey = Boolean(currentKey(state));
        state.syncKeyB64 = key.toString('base64');
        saveState(state);
        audit(authUser, 'cloudsync_recovery_import', null, 'ok', hadKey ? 'código substituído' : 'código importado');
        send(res, 200, {
          ok: true, recoveryKeySet: true,
          note: hadKey
            ? 'Código substituído. Snapshots feitos com o código anterior não abrem mais neste aparelho.'
            : 'Código guardado neste aparelho (arquivo 600). Agora dá para restaurar o snapshot da nuvem.',
          status: await status(),
        });
        return true;
      }
      send(res, 404, { error: 'Rota não encontrada: ' + pathname });
      return true;
    } catch (e) {
      send(res, e.status || 500, { error: scrub(e.message), code: e.code || null });
      return true;
    }
  }

  // Auto-sync: só sobe se o hash mudou; erro fica no status, nunca derruba.
  function start() {
    if (timer) return timer;
    const tick = () => {
      try {
        const state = loadState();
        if (!state.auto.enabled || busy) return;
        const intervalMs = state.auto.intervalMinutes * 60 * 1000;
        if (now() - lastAutoAttempt < intervalMs) return;
        const acc = loadAccountSync();
        if (!acc.supabase || !acc.supabase.url || !acc.supabase.anonKey) return;
        if (!acc.supabase.serviceKey && !loadAccountToken()) return;
        lastAutoAttempt = now();
        syncNow().then((r) => {
          if (r && r.ok && !r.skipped) {
            audit(null, 'cloudsync_auto_sync', r.snapshotId, 'ok', r.files + ' arquivos');
          }
        }).catch(() => {});
      } catch (e) {}
    };
    timer = setInterval(tick, 60 * 1000);
    if (timer.unref) timer.unref();
    return timer;
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { handler, start, stop, syncNow, status, restore, listSnapshots, setSyncKey, getSyncKey };
}

module.exports = {
  createCloudSync, keyToRecoveryCode, recoveryCodeToKey, isSecretRel, allowedStateRel,
  excludedDirReason, capForRel, isStateJsonRel, sanitizeStateJsonBuffer,
  MAX_FILE_BYTES, MAX_STATE_FILE_BYTES, MAX_MEDIA_FILE_BYTES, MAX_SNAPSHOT_BYTES,
  CHUNK_BYTES, KEEP_SNAPSHOTS,
};
