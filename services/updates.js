'use strict';
/* services/updates.js — Central de Atualizações (OTA) da VPS.
   A VPS escuta o GitHub (poll a cada 15 min + no boot) dos apps registrados
   e serve um manifesto público ASSINADO (Ed25519) para cada app:
     GET /api/updates/manifest?app=<id>&current=<versão-ou-commit>&device=<id>
   O app compara e mostra "Nova Atualização Disponível — deseja atualizar?
   [Agora] [Depois]". Admin (painel "Atualizações") registra apps, verifica
   o GitHub na hora, publica, força e controla o rollout (% de aparelhos,
   determinístico por hash(device+app); force ignora o rollout).
   Estado em data/updates.json (escrita atômica, 600, SEM token — o token do
   GitHub vem do mecanismo existente ctx.getGithubToken / env GITHUB_TOKEN e
   nunca é ecoado). Chave de assinatura em data/updates-signing-key.json (600).
   manifestHash = sha256 hex do JSON canônico (chaves ordenadas, recursivo)
   dos campos do manifesto exceto manifestHash/signature/publicKey.
   signature = Ed25519 base64 sobre a string manifestHash.
   publicKey = SPKI DER base64. Apps verificam a assinatura se puderem e o
   sha256 do download sempre que ele vier preenchido. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POLL_MS_DEFAULT = 15 * 60 * 1000;
const HISTORY_CAP = 500;
const CHANGELOG_CAP = 10;

const DEFAULT_APPS = [
  { id: 'quadro', name: 'Quadro', repo: 'morais074/Quadro', branch: 'main' },
  { id: 'fabrica', name: 'Fábrica de Vídeos', repo: 'morais074/Fabrica-de-videos', branch: 'main' },
  // Repo do Otimizador não confirmado nos docs do workspace: fica vazio e
  // editável no painel (preencher "dono/repo" ativa a escuta do GitHub).
  { id: 'otimizador', name: 'Otimizador', repo: '', branch: 'main' },
  { id: 'bot', name: 'Bot da Loja (Discord)', repo: 'morais074/morais-store-bot', branch: 'main' },
  { id: 'vps', name: 'VPS Android', repo: 'morais074/VPS-ANDROID', branch: 'main' },
];

/* ---------- helpers puros (exportados p/ testes e p/ os apps) ---------- */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
function manifestHashOf(manifest) {
  const fields = { ...manifest };
  delete fields.manifestHash; delete fields.signature; delete fields.publicKey;
  return crypto.createHash('sha256').update(canonicalJson(fields), 'utf8').digest('hex');
}
function verifyManifest(manifest) {
  try {
    if (!manifest || !manifest.manifestHash || !manifest.signature || !manifest.publicKey) return false;
    if (manifestHashOf(manifest) !== manifest.manifestHash) return false;
    const key = crypto.createPublicKey({ key: Buffer.from(manifest.publicKey, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(manifest.manifestHash, 'utf8'), key, Buffer.from(manifest.signature, 'base64'));
  } catch (e) { return false; }
}
// Bucket 0..99 determinístico por aparelho+app (rollout estável entre polls).
function rolloutBucket(device, appId) {
  const h = crypto.createHash('sha256').update(String(device || '') + ':' + String(appId || ''), 'utf8').digest();
  return h.readUInt32BE(0) % 100;
}
function parseSemver(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)(?:\.(\d+))?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
function hasNewer(current, latestVersion, latestCommit) {
  if (!latestVersion && !latestCommit) return false;
  const cur = String(current || '').trim();
  if (!cur) return false; // versão atual desconhecida: não inventa atualização
  if (latestCommit && (cur === latestCommit || (cur.length >= 7 && latestCommit.startsWith(cur)))) return false;
  if (latestVersion && cur === latestVersion) return false;
  const a = parseSemver(cur); const b = parseSemver(latestVersion);
  if (a && b) {
    for (let i = 0; i < 3; i++) { if (b[i] !== a[i]) return b[i] > a[i]; }
    return false;
  }
  return true; // difere do publicado (commit novo ou rollback publicado)
}

function createUpdates(ctx, opts) {
  opts = opts || {};
  const dataDir = opts.dataDir || ctx.DATA_DIR;
  const stateFile = path.join(dataDir, 'updates.json');
  const keyFile = path.join(dataDir, 'updates-signing-key.json');
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const now = opts.now || (() => new Date());
  const pollMs = opts.pollMs != null ? opts.pollMs : POLL_MS_DEFAULT;
  let pollTimer = null;
  let checking = null; // Promise do check em andamento (evita poll duplicado)

  function atomicWrite(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch (e) {}
  }
  function blankApp(def) {
    const at = now().toISOString();
    return {
      id: def.id, name: def.name || def.id, repo: def.repo || '', branch: def.branch || 'main',
      currentVersion: def.currentVersion || '', latestVersion: null, latestCommit: null,
      publishedVersion: null, publishedCommit: null, publishedAt: null,
      force: false, rolloutPercent: 100, autoPublish: true,
      downloadUrl: null, sha256: null, changelog: [],
      checkedAt: null, lastCheckStatus: 'nunca-verificado', lastCheckError: null,
      createdAt: at, updatedAt: at,
    };
  }
  function loadState() {
    let s = null;
    try { s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) {}
    if (!s || typeof s !== 'object' || !s.apps || typeof s.apps !== 'object') {
      s = { version: 1, apps: {}, history: [] };
    }
    if (!Array.isArray(s.history)) s.history = [];
    let changed = false;
    for (const def of DEFAULT_APPS) {
      if (!s.apps[def.id]) { s.apps[def.id] = blankApp(def); changed = true; }
    }
    if (changed) { try { atomicWrite(stateFile, s); } catch (e) {} }
    return s;
  }
  function saveState(s) { atomicWrite(stateFile, s); }
  function pushHistory(s, entry) {
    s.history.push({ id: crypto.randomBytes(8).toString('hex'), at: now().toISOString(), ...entry });
    if (s.history.length > HISTORY_CAP) s.history = s.history.slice(-HISTORY_CAP);
  }
  function audit(user, action, target, result, detail) {
    try { if (ctx.audit) ctx.audit(user || null, action, target || null, result || 'ok', detail || null); } catch (e) {}
  }
  function record(s, user, action, appId, detail, result) {
    pushHistory(s, {
      action, appId: appId || null,
      actor: user ? (user.username || String(user.id || '')) : 'sistema',
      result: result || 'ok', detail: detail ? String(detail).slice(0, 500) : null,
    });
    audit(user, 'updates_' + action, appId, result || 'ok', detail);
  }

  /* ---------- chave de assinatura Ed25519 (600, fora do updates.json) ---------- */
  let keyCache = null;
  function signingKey() {
    if (keyCache) return keyCache;
    try {
      const raw = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (raw && raw.privateKeyPkcs8 && raw.publicKeySpki) {
        keyCache = {
          privateKey: crypto.createPrivateKey({ key: Buffer.from(raw.privateKeyPkcs8, 'base64'), format: 'der', type: 'pkcs8' }),
          publicKeyB64: raw.publicKeySpki,
        };
        try { fs.chmodSync(keyFile, 0o600); } catch (e) {}
        return keyCache;
      }
    } catch (e) {}
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    atomicWrite(keyFile, {
      algorithm: 'ed25519',
      privateKeyPkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      publicKeySpki: pubB64,
      createdAt: now().toISOString(),
    });
    keyCache = { privateKey, publicKeyB64: pubB64 };
    return keyCache;
  }

  function githubToken() {
    try {
      const t = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;
      if (t) return t;
    } catch (e) {}
    return process.env.GITHUB_TOKEN || null;
  }
  function redact(text) {
    let out = String(text == null ? '' : text);
    const t = githubToken();
    if (t) out = out.split(t).join('***');
    return out.replace(/https:\/\/[^@\s/'"]+@/g, 'https://***@');
  }

  // White-label: nada na interface/manifesto revela a origem do pacote.
  function cleanText(text) {
    return String(text == null ? '' : text)
      .replace(/https?:\/\/[^\s)'"]+/gi, '')
      .replace(/\bgithub(?:\.com)?\b/gi, 'servidor de atualizações')
      .replace(/\b[\w.-]+\/[\w.-]+@[\w./-]+/g, 'nova versão')
      .replace(/\s{2,}/g, ' ').trim();
  }
  function cleanChangelog(list) {
    return (Array.isArray(list) ? list : []).slice(0, CHANGELOG_CAP).map((c) => ({
      message: cleanText(c && c.message) || 'Melhorias e correções.',
      date: (c && c.date) || null,
    }));
  }
  function cleanHistory(list) {
    return (Array.isArray(list) ? list : []).map((h) => ({ ...h, detail: h && h.detail ? cleanText(h.detail) : h.detail }));
  }

  /* ---------- manifesto público ---------- */
  function manifest(appId, current, device, baseUrl) {
    const s = loadState();
    const app = s.apps[String(appId || '')];
    if (!app) return null;
    const latestCommit = app.publishedCommit || app.latestCommit || null;
    const latestVersion = app.publishedVersion || app.latestVersion || app.currentVersion || null;
    const currentVersion = String(current || '').trim() || app.currentVersion || null;
    const newer = hasNewer(currentVersion, latestVersion, latestCommit);
    const inRollout = rolloutBucket(device, app.id) < app.rolloutPercent;
    const fields = {
      ok: true,
      appId: app.id,
      name: app.name,
      latestVersion: latestVersion || '',
      latestCommit: latestCommit || '',
      currentVersion: currentVersion || '',
      updateAvailable: Boolean(newer && (app.force || inRollout)),
      force: Boolean(app.force),
      rolloutPercent: app.rolloutPercent,
      changelog: cleanChangelog(app.changelog),
      // Download sempre pelo próprio servidor (proxy interno): o app
      // nunca recebe nem abre o endereço de origem do pacote.
      downloadUrl: (app.downloadUrl || (app.repo && latestCommit))
        ? String(baseUrl || '').replace(/\/+$/, '') + '/api/updates/download?app=' + encodeURIComponent(app.id)
        : null,
      sha256: app.sha256 || null,
      publishedAt: app.publishedAt || null,
      checkedAt: app.checkedAt || null,
    };
    const hash = manifestHashOf(fields);
    const key = signingKey();
    const signature = crypto.sign(null, Buffer.from(hash, 'utf8'), key.privateKey).toString('base64');
    return { ...fields, manifestHash: hash, signature, publicKey: key.publicKeyB64 };
  }

  function publicApp(app, history) {
    const latestCommit = app.publishedCommit || app.latestCommit || null;
    const latestVersion = app.publishedVersion || app.latestVersion || app.currentVersion || null;
    return {
      id: app.id, name: app.name, channelConfigured: Boolean(app.repo),
      currentVersion: app.currentVersion || '',
      latestVersion: latestVersion || null, latestCommit: latestCommit || null,
      checkedVersion: app.latestVersion || null, checkedCommit: app.latestCommit || null,
      publishedVersion: app.publishedVersion || null, publishedCommit: app.publishedCommit || null,
      publishedAt: app.publishedAt || null,
      hasUpdate: hasNewer(app.currentVersion, latestVersion, latestCommit),
      force: Boolean(app.force), rolloutPercent: app.rolloutPercent,
      autoPublish: app.autoPublish !== false,
      downloadConfigured: Boolean(app.downloadUrl), sha256: app.sha256 || null,
      changelog: cleanChangelog(app.changelog),
      checkedAt: app.checkedAt || null,
      lastCheckStatus: app.lastCheckStatus || 'nunca-verificado',
      lastCheckError: app.lastCheckError ? cleanText(app.lastCheckError) : null,
      createdAt: app.createdAt || null, updatedAt: app.updatedAt || null,
      history: cleanHistory((history || []).filter((h) => h.appId === app.id).slice(-20).reverse()),
    };
  }
  function listApps() {
    const s = loadState();
    return {
      ok: true,
      apps: Object.values(s.apps).map((a) => publicApp(a, s.history)),
      history: cleanHistory(s.history.slice(-100).reverse()),
      publicKey: signingKey().publicKeyB64,
      pollMinutes: Math.round(pollMs / 60000),
    };
  }

  /* ---------- validação / registro ---------- */
  function cleanAppInput(body, existing) {
    const id = String((body && (body.id || body.appId)) || (existing && existing.id) || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(id)) return { error: 'id inválido (letras minúsculas, números, - e _)' };
    const repo = body.repo != null ? String(body.repo).trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '')
      : (existing ? existing.repo : '');
    if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: 'canal de atualização inválido' };
    const branch = body.branch != null ? String(body.branch).trim() : (existing ? existing.branch : 'main');
    if (!branch || branch.length > 120 || !/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) {
      return { error: 'canal de atualização inválido' };
    }
    let rollout = existing ? existing.rolloutPercent : 100;
    if (body.rolloutPercent != null) {
      rollout = Number(body.rolloutPercent);
      if (!Number.isFinite(rollout)) return { error: 'rolloutPercent inválido (0 a 100)' };
      rollout = Math.max(0, Math.min(100, Math.round(rollout)));
    }
    let downloadUrl = existing ? existing.downloadUrl : null;
    if (body.downloadUrl != null) {
      downloadUrl = String(body.downloadUrl).trim() || null;
      if (downloadUrl && !/^https:\/\//.test(downloadUrl)) return { error: 'downloadUrl precisa ser https:// (ou vazio)' };
      if (downloadUrl && downloadUrl.length > 2000) return { error: 'downloadUrl muito longa' };
    }
    let sha = existing ? existing.sha256 : null;
    if (body.sha256 != null) {
      sha = String(body.sha256).trim().toLowerCase() || null;
      if (sha && !/^[0-9a-f]{64}$/.test(sha)) return { error: 'sha256 inválido (64 caracteres hex, ou vazio)' };
    }
    return {
      id, repo, branch, rolloutPercent: rollout, downloadUrl, sha256: sha,
      name: body.name != null ? String(body.name).trim().slice(0, 80) || id : (existing ? existing.name : id),
      currentVersion: body.currentVersion != null ? String(body.currentVersion).trim().slice(0, 80)
        : (existing ? existing.currentVersion : ''),
      force: body.force != null ? Boolean(body.force) : (existing ? Boolean(existing.force) : false),
      autoPublish: body.autoPublish != null ? Boolean(body.autoPublish) : (existing ? existing.autoPublish !== false : true),
    };
  }
  function registerApp(body, user) {
    const s = loadState();
    const idGuess = String((body && (body.id || body.appId)) || '').trim().toLowerCase();
    const existing = s.apps[idGuess] || null;
    const clean = cleanAppInput(body || {}, existing);
    if (clean.error) return { error: clean.error, status: 400 };
    const app = existing || blankApp(clean);
    const forceBefore = Boolean(app.force);
    Object.assign(app, clean, { updatedAt: now().toISOString() });
    s.apps[app.id] = app;
    record(s, user, existing ? 'register_update' : 'register', app.id,
      (existing ? 'atualizou ' : 'registrou ') + app.name);
    if (forceBefore !== app.force) {
      record(s, user, 'force_change', app.id, 'force ' + (forceBefore ? 'ligado' : 'desligado') + ' -> ' + (app.force ? 'ligado' : 'desligado'));
    }
    saveState(s);
    return { ok: true, app: publicApp(app, s.history) };
  }

  /* ---------- GitHub ---------- */
  async function githubGet(pathname) {
    if (!fetchImpl) throw new Error('fetch indisponível neste Node');
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'VPS-ANDROID-UpdateCenter' };
    const token = githubToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    const init = { headers };
    try { init.signal = AbortSignal.timeout(15000); } catch (e) {}
    const r = await fetchImpl('https://api.github.com' + pathname, init);
    let body = null;
    try { body = await r.json(); } catch (e) {}
    return { status: r.status, ok: r.ok, headers: r.headers, body };
  }
  function githubError(r, app) {
    if (r.status === 403 || r.status === 429) {
      return 'servidor de atualizações ocupado no momento — tente de novo mais tarde';
    }
    return 'servidor de atualizações indisponível no momento — tente de novo mais tarde';
  }
  function commitEntry(c) {
    const msg = c && c.commit && c.commit.message ? String(c.commit.message).split('\n')[0].trim() : '';
    const date = c && c.commit && ((c.commit.author && c.commit.author.date) || (c.commit.committer && c.commit.committer.date)) || null;
    return { sha: String((c && c.sha) || ''), message: msg.slice(0, 200), date };
  }
  async function checkApp(appId, user) {
    const s = loadState();
    const app = s.apps[String(appId || '')];
    if (!app) return { appId, ok: false, error: 'app não registrado', status: 'desconhecido' };
    const checkedAt = now().toISOString();
    app.checkedAt = checkedAt;
    if (!app.repo) {
      app.lastCheckStatus = 'sem-repo';
      app.lastCheckError = 'canal de atualização ainda não configurado';
      app.updatedAt = checkedAt;
      record(s, user, 'check', app.id, app.lastCheckError, 'fail');
      saveState(s);
      return { appId: app.id, ok: false, status: app.lastCheckStatus, error: app.lastCheckError, checkedAt };
    }
    try {
      const branchPath = app.branch.split('/').map(encodeURIComponent).join('/');
      const [head, recent] = await Promise.all([
        githubGet('/repos/' + app.repo + '/commits/' + branchPath),
        githubGet('/repos/' + app.repo + '/commits?sha=' + encodeURIComponent(app.branch) + '&per_page=' + CHANGELOG_CAP),
      ]);
      if (!head.ok || !head.body || !head.body.sha) {
        app.lastCheckStatus = head.status === 404 ? 'nao-encontrado'
          : (head.status === 403 || head.status === 429) ? 'rate-limit' : 'erro';
        app.lastCheckError = redact(githubError(head, app));
        app.updatedAt = checkedAt;
        record(s, user, 'check', app.id, app.lastCheckError, 'fail');
        saveState(s);
        return { appId: app.id, ok: false, status: app.lastCheckStatus, error: app.lastCheckError, checkedAt };
      }
      const sha = String(head.body.sha);
      const isNew = app.latestCommit !== sha;
      app.latestCommit = sha;
      app.latestVersion = sha.slice(0, 12);
      if (recent.ok && Array.isArray(recent.body) && recent.body.length) {
        app.changelog = recent.body.slice(0, CHANGELOG_CAP).map(commitEntry).filter((c) => c.sha);
      } else if (!app.changelog.length || isNew) {
        app.changelog = [commitEntry(head.body)];
      }
      app.lastCheckStatus = 'ok';
      app.lastCheckError = null;
      app.updatedAt = checkedAt;
      let detail = 'verificação concluída' + (isNew ? ' (nova versão encontrada)' : ' (sem mudança)');
      if (app.autoPublish !== false && app.publishedCommit !== sha) {
        app.publishedCommit = sha;
        app.publishedVersion = app.latestVersion;
        app.publishedAt = checkedAt;
        detail += '; publicado automaticamente';
      }
      record(s, user, 'check', app.id, detail);
      saveState(s);
      return {
        appId: app.id, ok: true, status: 'ok', checkedAt,
        latestCommit: sha, latestVersion: app.latestVersion, isNew,
        publishedCommit: app.publishedCommit,
      };
    } catch (e) {
      app.lastCheckStatus = 'offline';
      app.lastCheckError = 'sem conexão com o servidor de atualizações — verifique a internet';
      app.updatedAt = checkedAt;
      record(s, user, 'check', app.id, app.lastCheckError, 'fail');
      saveState(s);
      return { appId: app.id, ok: false, status: 'offline', error: app.lastCheckError, checkedAt };
    }
  }
  async function checkAll(user) {
    if (checking) return checking;
    checking = (async () => {
      const s = loadState();
      const results = [];
      for (const id of Object.keys(s.apps)) results.push(await checkApp(id, user || null));
      return results;
    })();
    try { return await checking; } finally { checking = null; }
  }

  function publish(body, user) {
    const s = loadState();
    const id = String((body && (body.appId || body.id)) || '').trim().toLowerCase();
    const app = s.apps[id];
    if (!app) return { error: 'app não registrado: ' + (id || '(vazio)'), status: 404 };
    // Reaproveita a validação de registro p/ force/rollout/download/sha256.
    const clean = cleanAppInput({ ...body, id: app.id }, app);
    if (clean.error) return { error: clean.error, status: 400 };
    const forceBefore = Boolean(app.force);
    app.force = clean.force;
    app.rolloutPercent = clean.rolloutPercent;
    if (body.downloadUrl != null) app.downloadUrl = clean.downloadUrl;
    if (body.sha256 != null) app.sha256 = clean.sha256;
    if (body.currentVersion != null) app.currentVersion = clean.currentVersion;
    const commit = body.latestCommit != null ? String(body.latestCommit).trim() : (app.latestCommit || app.publishedCommit || null);
    const version = body.latestVersion != null ? String(body.latestVersion).trim()
      : (app.latestVersion || app.publishedVersion || (commit ? commit.slice(0, 12) : null));
    if (!commit && !version) {
      return { error: 'nada para publicar: toque em Verificar agora primeiro', status: 400 };
    }
    if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) return { error: 'versão inválida', status: 400 };
    app.publishedCommit = commit || null;
    app.publishedVersion = version || null;
    if (commit) app.latestCommit = app.latestCommit || commit;
    if (version) app.latestVersion = app.latestVersion || version;
    app.publishedAt = now().toISOString();
    app.updatedAt = app.publishedAt;
    record(s, user, 'publish', app.id,
      'publicou nova versão para ' + app.rolloutPercent + '% dos aparelhos' + (app.force ? ' (obrigatória)' : ''));
    if (forceBefore !== app.force) {
      record(s, user, 'force_change', app.id, 'force ' + (forceBefore ? 'ligado' : 'desligado') + ' -> ' + (app.force ? 'ligado' : 'desligado'));
    }
    saveState(s);
    return { ok: true, app: publicApp(app, s.history), manifest: manifest(app.id, app.currentVersion, '') };
  }

  function history(appId, limit) {
    const s = loadState();
    let rows = s.history.slice().reverse();
    if (appId) rows = rows.filter((h) => h.appId === appId);
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    return { ok: true, history: rows.slice(0, n) };
  }

  /* ---------- polling: boot + periódico ---------- */
  function startPolling() {
    if (process.env.VPS_UPDATES_POLL === '0' || pollMs <= 0) return false;
    const run = () => { checkAll(null).catch(() => {}); };
    setTimeout(run, opts.bootDelayMs != null ? opts.bootDelayMs : 5000).unref();
    pollTimer = setInterval(run, pollMs);
    pollTimer.unref();
    return true;
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  /* Download interno: busca o pacote na origem com a credencial do
     servidor e entrega ao app. O endereço de origem nunca aparece. */
  async function downloadPackage(appId, res) {
    const s = loadState();
    const app = s.apps[String(appId || '')];
    const commit = app && (app.publishedCommit || app.latestCommit);
    if (!app || (!app.downloadUrl && !(app.repo && commit))) {
      ctx.send(res, 404, { ok: false, error: 'atualização não encontrada' }); return true;
    }
    if (!fetchImpl) { ctx.send(res, 503, { ok: false, error: 'servidor de atualizações indisponível' }); return true; }
    const headers = { 'User-Agent': 'VPS-MORAIS' };
    let target;
    if (app.downloadUrl) target = app.downloadUrl;
    else {
      target = 'https://api.github.com/repos/' + app.repo + '/zipball/' + commit;
      headers.Accept = 'application/vnd.github+json';
      const token = githubToken();
      if (token) headers.Authorization = 'Bearer ' + token;
    }
    let r;
    try {
      const init = { headers, redirect: 'follow' };
      try { init.signal = AbortSignal.timeout(120000); } catch (e) {}
      r = await fetchImpl(target, init);
    } catch (e) {
      ctx.send(res, 502, { ok: false, error: 'não consegui baixar a atualização — tente de novo' }); return true;
    }
    if (!r.ok) { ctx.send(res, 502, { ok: false, error: 'não consegui baixar a atualização — tente de novo' }); return true; }
    let buf;
    if (typeof r.arrayBuffer === 'function') buf = Buffer.from(await r.arrayBuffer());
    else if (r.body && typeof r.body.getReader === 'function') {
      const chunks = []; const reader = r.body.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(Buffer.from(value)); }
      buf = Buffer.concat(chunks);
    } else { ctx.send(res, 502, { ok: false, error: 'pacote de atualização inválido' }); return true; }
    if (typeof res.writeHead === 'function') {
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': buf.length,
        'Content-Disposition': 'attachment; filename="atualizacao.zip"',
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } else {
      // Ambiente de teste sem socket real.
      res._download = buf; ctx.send(res, 200, { ok: true, bytes: buf.length });
    }
    return true;
  }

  /* ---------- rotas ---------- */
  async function handler(req, res, url, authUser) {
    const p = url.pathname;
    const known = ['/api/updates/manifest', '/api/updates/download', '/api/updates/apps', '/api/updates/check', '/api/updates/publish', '/api/updates/history'];
    if (!known.includes(p)) return false;
    try {
      if (p === '/api/updates/manifest') {
        if (req.method !== 'GET') { ctx.send(res, 405, { ok: false, error: 'método não permitido' }); return true; }
        const appId = url.searchParams.get('app') || '';
        if (!appId) { ctx.send(res, 400, { ok: false, error: 'informe ?app=<id>' }); return true; }
        const proto = String((req.headers && (req.headers['x-forwarded-proto'] || '')) || 'http').split(',')[0].trim();
        const host = req.headers && req.headers.host;
        const m = manifest(appId, url.searchParams.get('current') || '', url.searchParams.get('device') || '',
          host ? proto + '://' + host : '');
        if (!m) { ctx.send(res, 404, { ok: false, error: 'app não registrado: ' + appId }); return true; }
        ctx.send(res, 200, m);
        return true;
      }
      if (p === '/api/updates/download') {
        if (req.method !== 'GET') { ctx.send(res, 405, { ok: false, error: 'método não permitido' }); return true; }
        return downloadPackage(url.searchParams.get('app') || '', res);
      }
      // Daqui em diante: só admin autenticado.
      if (!authUser) { ctx.send(res, 401, { ok: false, error: 'auth_required' }); return true; }
      const isAdmin = typeof ctx.requireAdmin === 'function'
        ? ctx.requireAdmin(authUser, res, p) : authUser.role === 'admin';
      if (!isAdmin) {
        if (typeof ctx.requireAdmin !== 'function') ctx.send(res, 403, { ok: false, error: 'acesso negado pela política' });
        return true;
      }
      if (p === '/api/updates/apps' && req.method === 'GET') { ctx.send(res, 200, listApps()); return true; }
      if (p === '/api/updates/apps' && req.method === 'POST') {
        const r = registerApp(await ctx.readBody(req), authUser);
        ctx.send(res, r.status || 200, r.error ? { ok: false, error: r.error } : r);
        return true;
      }
      if (p === '/api/updates/check' && req.method === 'POST') {
        const body = await ctx.readBody(req).catch(() => ({}));
        const appId = body && (body.appId || body.id);
        const results = appId ? [await checkApp(String(appId).toLowerCase(), authUser)] : await checkAll(authUser);
        ctx.send(res, 200, { ok: results.every((r) => r.ok), results, apps: listApps().apps });
        return true;
      }
      if (p === '/api/updates/publish' && req.method === 'POST') {
        const r = publish(await ctx.readBody(req), authUser);
        ctx.send(res, r.status || 200, r.error ? { ok: false, error: r.error } : r);
        return true;
      }
      if (p === '/api/updates/history' && req.method === 'GET') {
        ctx.send(res, 200, history(url.searchParams.get('app') || '', url.searchParams.get('limit')));
        return true;
      }
      ctx.send(res, 405, { ok: false, error: 'método não permitido' });
      return true;
    } catch (e) {
      if (!res.headersSent) ctx.send(res, e.status || 500, { ok: false, error: e.status ? cleanText(e.message) : 'erro interno ao verificar atualizações' });
      return true;
    }
  }

  // Garante estado + chave no boot (arquivos 600) sem depender da 1ª chamada.
  try { loadState(); signingKey(); } catch (e) {}

  return {
    handler, manifest, listApps, registerApp, checkApp, checkAll, publish, history,
    startPolling, stopPolling,
    publicKey: () => signingKey().publicKeyB64,
    _stateFile: stateFile, _keyFile: keyFile,
  };
}

function createRoutes(ctx, opts) {
  const svc = createUpdates(ctx, opts);
  const handler = svc.handler;
  handler.service = svc;
  return handler;
}

module.exports = { createUpdates, createRoutes, canonicalJson, manifestHashOf, verifyManifest, rolloutBucket, hasNewer, DEFAULT_APPS };
