// services/update.js — atualização do próprio VPS-ANDROID (só admin).
// Dois modos, mesmo banner "Nova Atualização Disponível — Agora/Depois":
//  1) git: instalação clone (Termux/PC) -> git pull --ff-only.
//  2) tarball: instalação do APK (código extraído, sem .git) -> baixa o
//     tarball da main no GitHub com o token conectado (repo privado),
//     verifica (sha256 + node --check no staging), backup do código atual,
//     troca SÓ o código preservando data/projects/logs/.vps, reinicia.
//     Rollback: POST /api/update/rollback restaura o backup de código;
//     o shell Android também restaura sozinho se o servidor novo cair
//     em loop logo após atualizar (data/code-backups).
// GET /api/update/check|status|progress, POST /api/update/apply {confirm:true}.
// Progresso REAL (nunca % inventado): GET /api/update/progress (admin) e o
// campo `progress` de /api/update/status expõem {active, stage, stageLabel,
// percent, bytesDownloaded, bytesTotal, filesDone, filesTotal, mode,
// startedAt, updatedAt, error}. Pesos do % geral (só de sub-progresso real):
// baixando 0-70 (bytes baixados/content-length), verificando 70-80
// (arquivos validados/total), backup 80-90 (arquivos copiados/total),
// aplicando 90-99 (arquivos trocados/total), reiniciando/concluido 100.
// Total desconhecido: percent fica no piso da etapa e o contador de bytes/
// arquivos anda — nunca sobe sozinho. Modo git não tem sub-progresso
// mensurável: percent/bytes ficam null até reiniciando/concluido (100).
// Falha honesta nunca derruba o servidor. Token nunca é ecoado.
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const UPDATE_REPO = process.env.VPS_UPDATE_REPO || 'morais074/VPS-ANDROID';
const UPDATE_BRANCH = process.env.VPS_UPDATE_BRANCH || 'main';
// Só código troca na atualização tarball. Estado do usuário NUNCA entra:
// data/ (contas, conexões, Supabase), projects/, logs/, .vps/ ficam.
const CODE_ENTRIES = ['server.js', 'services', 'panel', 'scripts', 'supabase',
  'tests', 'install.sh', 'vps.sh', 'supabase-public.json'];
const CODE_MD = /^[A-Za-z0-9._-]+\.md$/;

const FETCH_TIMEOUT_MS = 30 * 1000;
const PULL_TIMEOUT_MS = 120 * 1000;

// Último resultado de checkUpdate (cache p/ /api/update/status).
let lastCheck = null;

// ---------- progresso real da atualização ----------
const STAGE_LABELS = {
  baixando: 'Baixando atualização',
  verificando: 'Verificando atualização',
  backup: 'Fazendo backup',
  aplicando: 'Aplicando atualização',
  reiniciando: 'Reiniciando',
  concluido: 'Atualização concluída',
  erro: 'Falha na atualização',
};
// Faixa [piso, teto] de cada etapa no % geral (ver cabeçalho do arquivo).
const STAGE_WEIGHTS = {
  baixando: [0, 70], verificando: [70, 80], backup: [80, 90], aplicando: [90, 99],
};
function idleProgress() {
  return {
    active: false, stage: null, stageLabel: null, percent: null,
    bytesDownloaded: null, bytesTotal: null, filesDone: null, filesTotal: null,
    mode: null, startedAt: null, updatedAt: null, error: null, errorDetail: null, cachedBytes: 0,
  };
}
let progress = idleProgress();
function getProgress() { return { ...progress }; }
function resetProgress() { progress = idleProgress(); return getProgress(); }

function setStage(stage, fields) {
  const f = fields || {};
  progress.stage = stage;
  progress.stageLabel = STAGE_LABELS[stage] || stage;
  if ('percent' in f) {
    // % nunca anda para trás dentro da mesma atualização.
    progress.percent = (f.percent != null && progress.percent != null)
      ? Math.max(progress.percent, f.percent) : f.percent;
  }
  for (const k of ['bytesDownloaded', 'bytesTotal', 'filesDone', 'filesTotal', 'mode', 'error', 'errorDetail', 'cachedBytes']) {
    if (k in f) progress[k] = f[k];
  }
  progress.updatedAt = new Date().toISOString();
  return getProgress();
}
// Etapa com sub-progresso contável (done/total reais) -> % na faixa da etapa.
// total desconhecido/null: percent = piso da etapa, contador anda sozinho.
function setStageCounted(stage, done, total) {
  const range = STAGE_WEIGHTS[stage];
  let percent = range ? range[0] : null;
  if (range && total > 0) {
    percent = Math.floor(range[0] + (range[1] - range[0]) * Math.min(done / total, 1));
  }
  return setStage(stage, { percent, filesDone: done, filesTotal: total > 0 ? total : null });
}
function beginProgress(mode) {
  if (progress.active) { // já começou (ex.: rota chamou antes do modo ser conhecido)
    if (mode && !progress.mode) progress.mode = mode;
    return getProgress();
  }
  const now = new Date().toISOString();
  progress = {
    ...idleProgress(), active: true, mode: mode || null,
    startedAt: now, updatedAt: now,
  };
  return setStage('verificando', { percent: null });
}
function finishProgress(stage, fields) { // 'concluido' | 'reiniciando'
  setStage(stage, { percent: 100, error: null, ...(fields || {}) });
  // reiniciando continua active até o processo cair/renascer (a trava de
  // concorrência vale até lá); concluido libera a próxima atualização.
  progress.active = stage === 'reiniciando';
  progress.updatedAt = new Date().toISOString();
  return getProgress();
}
function finishUpToDate() {
  setStage('concluido', { percent: null, error: null });
  progress.active = false;
  progress.updatedAt = new Date().toISOString();
  return getProgress();
}
function failProgress(message) {
  if (progress.stage === 'erro' && !progress.active) return getProgress();
  setStage('erro', { error: cleanUpdateText(message || 'falha ao atualizar') });
  progress.active = false;
  progress.updatedAt = new Date().toISOString();
  return getProgress();
}

function redact(text, token) {
  let out = String(text == null ? '' : text);
  if (token) out = out.split(token).join('***');
  out = out.replace(/https:\/\/[^@\s/'"]+@/g, 'https://***@');
  return out;
}

// White-label: erros e status nunca revelam a origem do pacote.
function cleanUpdateText(text, token) {
  return redact(String(text == null ? '' : text), token)
    .replace(/https?:\/\/[^\s)'"]+/gi, '')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '')
    .replace(/\bgithub(?:\.com)?\b/gi, 'servidor de atualizações')
    .replace(/\b[\w.-]+\/[\w.-]+@[\w./-]+/g, 'nova versão')
    .replace(/\s{2,}/g, ' ').trim();
}
// Erro para a tela: curto, pt-BR, sem IP, sem inglês, sem nome de arquivo.
function friendlyUpdateError(e, token) {
  const raw = String((e && e.message) || e || '');
  if (/^(Conecte sua conta|Sua conta|Servidor de atualizações ocupado|Sem conexão)/.test(raw)) return raw;
  const status = e && (e.httpStatus || e.status);
  if (/rate limit|too many requests|secondary rate/i.test(raw) || status === 429) {
    return 'Servidor de atualizações ocupado. Tente de novo em alguns minutos.';
  }
  if (/authentication failed|permission denied|repository not found|bad credentials|403|401/i.test(raw) || status === 401) {
    return token
      ? 'Sua conta não tem acesso à atualização. Reconecte a conta e tente de novo.'
      : 'Conecte sua conta para atualizar.';
  }
  if (/could not resolve|failed to connect|connection|network|timed out|timeout|econn|enotfound|unable to access/i.test(raw)) {
    return 'Sem conexão para baixar a atualização. Tente de novo.';
  }
  if (/não parece o código|sem server\.js|pacote inválido|validação/i.test(raw)) {
    return 'Pacote de atualização inválido. Nada foi aplicado.';
  }
  return 'Não consegui atualizar. O servidor continua na versão atual. Tente de novo.';
}
function publicCheck(result, token) {
  if (!result) return null;
  const out = { ...result };
  delete out.remote; delete out.remoteMessage; delete out.branch;
  out.error = out.error ? cleanUpdateText(out.error, token) : null;
  out.changelog = cleanChangelog(out.changelog, token);
  return out;
}
// O que foi corrigido, sempre na frente da versão no banner: mensagens
// dos commits novos, limpas (sem origem, sem hash, sem prefixo técnico).
function cleanChangelog(list, token) {
  const out = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    let s = cleanUpdateText(String(raw || '').split('\n')[0], token)
      .replace(/^(fix|feat|chore|refactor|docs|test|build|ci)(\([^)]*\))?!?:\s*/i, '')
      .replace(/\s+/g, ' ').trim();
    if (!s || /^merge\b/i.test(s)) continue;
    s = s.charAt(0).toUpperCase() + s.slice(1);
    if (!out.includes(s)) out.push(s.slice(0, 160));
    if (out.length >= 5) break;
  }
  return out;
}
async function fetchChangelog(ctx, token, localHead, remoteHead) {
  if (!remoteHead) return [];
  try {
    if (localHead && localHead !== remoteHead) {
      const cmp = await ghJson(ctx, token,
        '/repos/' + UPDATE_REPO + '/compare/' + localHead + '...' + remoteHead);
      const msgs = (cmp.commits || []).map((c) => c.commit && c.commit.message).filter(Boolean);
      if (msgs.length) return cleanChangelog(msgs.reverse(), token);
    }
    const list = await ghJson(ctx, token,
      '/repos/' + UPDATE_REPO + '/commits?sha=' + remoteHead + '&per_page=5');
    return cleanChangelog((Array.isArray(list) ? list : [])
      .map((c) => c.commit && c.commit.message).filter(Boolean), token);
  } catch (e) { return []; }
}

function runGit(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs || FETCH_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        return resolve({ code: -1, stdout: '', stderr: '', spawnError: 'git não encontrado no aparelho (instale com: pkg install git)' });
      }
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        spawnError: err && err.killed ? 'git demorou demais e foi interrompido (timeout)' : null,
      });
    });
  });
}

function gitErrorText(r, token) {
  if (r.spawnError) return r.spawnError;
  const lines = redact((r.stderr || '') + '\n' + (r.stdout || ''), token)
    .split('\n').map((l) => l.trim()).filter(Boolean);
  const fatal = lines.find((l) => /^(fatal|error):/i.test(l));
  return (fatal || lines[0] || 'git retornou código ' + r.code).slice(0, 500);
}

function githubTokenUrl(remote, token) {
  if (!remote || !token) return null;
  const m = String(remote).match(/^https:\/\/(?:[^@\s/]+@)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  // x-access-token: funciona com PAT clássico E fine-grained.
  return 'https://x-access-token:' + token + '@github.com/' + m[1] + '.git';
}

async function headOf(root) {
  const r = await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

async function branchOf(root) {
  const sym = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim();
  const abbrev = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = abbrev.stdout.trim();
  return name && name !== 'HEAD' ? name : null;
}

async function originOf(root) {
  const r = await runGit(root, ['remote', 'get-url', 'origin']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

// Referência remota p/ comparar: upstream configurado ou origin/<branch>.
async function remoteRefOf(root, branch) {
  const up = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (up.code === 0 && up.stdout.trim()) return up.stdout.trim();
  if (branch) {
    const ref = 'refs/remotes/origin/' + branch;
    const chk = await runGit(root, ['rev-parse', '--verify', '-q', ref]);
    if (chk.code === 0) return 'origin/' + branch;
  }
  return null;
}

// ---------- modo tarball (APK, sem .git) ----------
function stateFile(root) { return path.join(root, 'data', 'selfupdate.json'); }
function readState(root) {
  try { return JSON.parse(fs.readFileSync(stateFile(root), 'utf8')); } catch (e) { return {}; }
}
function writeState(root, state) {
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const tmp = stateFile(root) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile(root));
}
function localCommit(root) {
  const st = readState(root);
  if (st.commit) return st.commit;
  try {
    const c = fs.readFileSync(path.join(root, '.code-commit'), 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(c) ? c : null;
  } catch (e) { return null; }
}
function ghHeaders(token) {
  const h = { Accept: 'application/vnd.github+json', 'User-Agent': 'VPS-ANDROID' };
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}
async function ghJson(ctx, token, urlPath) {
  const fetchImpl = ctx.fetchImpl || fetch;
  let r = await fetchImpl('https://api.github.com' + urlPath, {
    headers: ghHeaders(token), signal: AbortSignal.timeout(30000),
  });
  // Token clássico às vezes volta 401/403 com Bearer: tenta "token".
  if ((r.status === 401 || r.status === 403) && token) {
    const h = ghHeaders(null); h.Authorization = 'token ' + token;
    r = await fetchImpl('https://api.github.com' + urlPath, {
      headers: h, signal: AbortSignal.timeout(30000),
    });
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error((j && (j.message || j.error)) || ('HTTP ' + r.status));
    e.status = 502; e.httpStatus = r.status;
    throw e;
  }
  return j;
}

// Extrai tar.gz (ustar/pax) em memória p/ staging, só entradas de código,
// com guarda anti path-traversal e limite de tamanho. Retorna a raiz
// interna do tarball do GitHub (<owner>-<repo>-<sha>/).
function extractCodeTarball(buffer, staging) {
  const tar = zlib.gunzipSync(buffer, { maxOutputLength: 200 * 1024 * 1024 });
  fs.mkdirSync(staging, { recursive: true });
  const stagingPath = fs.realpathSync(staging);
  let off = 0; let longName = null; let paxPath = null; let rootPrefix = null; let files = 0;
  const str = (o, l) => tar.toString('utf8', o, o + l).replace(/\0.*$/, '').trim();
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    let name = str(off, 100);
    const prefix = str(off + 345, 155);
    if (prefix) name = prefix + '/' + name;
    const size = parseInt(str(off + 124, 12) || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = off + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/, '').trim(); continue; }
    if (type === 'x' || type === 'g') {
      const m = data.toString('utf8').match(/\d+ path=([^\n]+)/);
      if (m) paxPath = m[1].trim();
      continue;
    }
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    const parts = name.split('/').filter((p) => p && p !== '.');
    if (!parts.length) continue;
    if (!rootPrefix) rootPrefix = parts[0];
    if (parts[0] !== rootPrefix) continue;
    const relParts = parts.slice(1);
    if (!relParts.length) continue;
    if (relParts.includes('..')) throw new Error('tarball com caminho inseguro: ' + name);
    const top = relParts[0];
    const isCode = CODE_ENTRIES.includes(top) || (relParts.length === 1 && CODE_MD.test(top));
    // index.min.html fora: mtime da extracao o faria parecer mais novo que
    // a fonte e o servidor serviria painel velho. Fonte sempre vence.
    if (relParts.join('/') === 'panel/index.min.html') continue;
    if (!isCode) continue; // data/projects/android-app/screenshots etc. fora
    const dest = path.join(staging, ...relParts);
    if (!path.resolve(dest).startsWith(stagingPath + path.sep)) {
      throw new Error('tarball com caminho inseguro: ' + name);
    }
    if (type === '5') { fs.mkdirSync(dest, { recursive: true }); continue; }
    if (type !== '0' && type !== '\0') continue; // symlink/hardlink: ignora
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    files++;
    if (files > 5000) throw new Error('tarball grande demais (arquivos)');
  }
  if (!fs.existsSync(path.join(staging, 'server.js')) ||
      !fs.existsSync(path.join(staging, 'services', 'update.js')) ||
      !fs.existsSync(path.join(staging, 'panel', 'index.html'))) {
    throw new Error('tarball não parece o código da VPS (server.js/services/panel ausentes)');
  }
  return { files };
}

function nodeCheck(file) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--check', file], { timeout: 30000 }, (err, stdout, stderr) => {
      resolve(err ? String(stderr || err.message).slice(0, 500) : null);
    });
  });
}
async function validateStaging(staging, onProgress) {
  const targets = [path.join(staging, 'server.js')];
  const svcDir = path.join(staging, 'services');
  for (const f of fs.readdirSync(svcDir)) {
    if (f.endsWith('.js')) targets.push(path.join(svcDir, f));
  }
  let done = 0;
  if (onProgress) onProgress('verificando', 0, targets.length);
  for (const t of targets) {
    const err = await nodeCheck(t);
    if (err) throw new Error('código novo não passou na validação (' +
      path.basename(t) + '): ' + err);
    done++;
    if (onProgress) onProgress('verificando', done, targets.length);
  }
}

function countFiles(src) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    return fs.readdirSync(src).reduce((n, f) => n + countFiles(path.join(src, f)), 0);
  }
  return st.isFile() ? 1 : 0;
}
function copyTree(src, dest, onFile) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const f of fs.readdirSync(src)) copyTree(path.join(src, f), path.join(dest, f), onFile);
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if (onFile) onFile();
  }
}
function codeEntriesPresent(root) {
  const out = CODE_ENTRIES.filter((e) => fs.existsSync(path.join(root, e)));
  for (const f of fs.readdirSync(root)) {
    if (CODE_MD.test(f) && fs.statSync(path.join(root, f)).isFile()) out.push(f);
  }
  return out;
}
function backupCode(root, onProgress) {
  // Stamp com milissegundos: dois backups no mesmo segundo continuam
  // ordenáveis pelo nome (antes o sufixo aleatório embaralhava e o
  // rollback restaurava a versão errada).
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '') +
    '-' + Math.random().toString(16).slice(2, 6);
  const dir = path.join(root, 'data', 'code-backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  const entries = codeEntriesPresent(root);
  const total = entries.reduce((n, e) => n + countFiles(path.join(root, e)), 0);
  let done = 0;
  if (onProgress) onProgress('backup', 0, total);
  for (const e of entries) {
    copyTree(path.join(root, e), path.join(dir, e), () => {
      done++;
      if (onProgress) onProgress('backup', done, total);
    });
  }
  const st = readState(root);
  fs.writeFileSync(path.join(dir, '.backup.json'), JSON.stringify({
    createdAt: new Date().toISOString(), commit: st.commit || localCommit(root),
  }, null, 2));
  // Mantém os 2 backups de código mais novos (mtime, nunca o nome).
  const base = path.join(root, 'data', 'code-backups');
  const olds = fs.readdirSync(base)
    .map((n) => ({ n, m: fs.statSync(path.join(base, n)).mtimeMs }))
    .sort((a, b) => b.m - a.m).slice(2);
  for (const o of olds) fs.rmSync(path.join(base, o.n), { recursive: true, force: true });
  return dir;
}
function swapCode(root, staging, onProgress) {
  const incoming = codeEntriesPresent(staging);
  // Arquivos por entrada contados antes: a troca é rename por entrada, então
  // o contador só anda quando a entrada inteira já está no lugar.
  const perEntry = incoming.map((e) => countFiles(path.join(staging, e)));
  const total = perEntry.reduce((n, c) => n + c, 0);
  let done = 0;
  if (onProgress) onProgress('aplicando', 0, total);
  const moved = [];
  try {
    for (let i = 0; i < incoming.length; i++) {
      const e = incoming[i];
      const dest = path.join(root, e);
      const oldTmp = dest + '.old-' + process.pid;
      const hadOld = fs.existsSync(dest);
      if (hadOld) fs.renameSync(dest, oldTmp);
      try {
        fs.renameSync(path.join(staging, e), dest);
      } catch (err) {
        // rename entre filesystems pode falhar: copia e apaga staging.
        copyTree(path.join(staging, e), dest);
        fs.rmSync(path.join(staging, e), { recursive: true, force: true });
      }
      moved.push({ e, oldTmp, hadOld });
      done += perEntry[i];
      if (onProgress) onProgress('aplicando', done, total);
    }
    for (const m of moved) {
      if (m.hadOld) fs.rmSync(m.oldTmp, { recursive: true, force: true });
    }
  } catch (err) {
    // Rollback da troca parcial: volta o que já tinha trocado.
    for (const m of moved.reverse()) {
      try {
        fs.rmSync(path.join(root, m.e), { recursive: true, force: true });
        if (m.hadOld) fs.renameSync(m.oldTmp, path.join(root, m.e));
      } catch (e) {}
    }
    throw err;
  }
  return incoming;
}

// Aplica um tarball já baixado (testável sem rede). Preserva data/projects/
// logs/.vps por construção: só CODE_ENTRIES + *.md da raiz são tocados.
// onProgress(stage, done, total) opcional: verificando (arquivos validados),
// backup (arquivos copiados), aplicando (arquivos trocados) — contagens reais.
async function applyFromStaging(root, staging, commit, files, sha256, onProgress) {
  try {
    await validateStaging(staging, onProgress);
    const backupDir = backupCode(root, onProgress);
    const from = localCommit(root);
    swapCode(root, staging, onProgress);
    const state = {
      ...readState(root), commit: commit || null, previousCommit: from,
      sha256, files, backupDir: path.relative(root, backupDir),
      updatedAt: new Date().toISOString(), pendingHealth: true,
    };
    writeState(root, state);
    if (commit) fs.writeFileSync(path.join(root, '.code-commit'), commit + '\n');
    // Bootstrap do APK não pode reextrair o código antigo por cima:
    // marca que o código veio do painel (ver Bootstrap.java).
    fs.writeFileSync(path.join(root, '.code-version'),
      'panel:' + String(commit || '').slice(0, 12) + '\n');
    return { from, to: commit, sha256, files, backupDir: state.backupDir };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
async function applyFromTarball(root, buffer, commit, opts) {
  const onProgress = typeof opts === 'function' ? opts : (opts && opts.onProgress) || null;
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const staging = path.join(root, 'data', 'update-staging-' + process.pid);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    if (onProgress) onProgress('verificando', 0, null);
    const { files } = extractCodeTarball(buffer, staging);
    return await applyFromStaging(root, staging, commit, files, sha256, onProgress);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

async function rollbackCode(root) {
  const base = path.join(root, 'data', 'code-backups');
  if (!fs.existsSync(base)) throw new Error('nenhum backup de código para restaurar');
  // Mais novo de verdade = maior mtime (nome errava no mesmo segundo).
  const dirs = fs.readdirSync(base)
    .map((n) => ({ n, m: fs.statSync(path.join(base, n)).mtimeMs }))
    .sort((a, b) => b.m - a.m).map((x) => x.n);
  if (!dirs.length) throw new Error('nenhum backup de código para restaurar');
  const backupDir = path.join(base, dirs[0]);
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(backupDir, '.backup.json'), 'utf8')); } catch (e) {}
  await validateStaging(backupDir).catch(() => {}); // backup era código rodando
  swapCode(root, backupDir);
  const state = {
    ...readState(root), commit: meta.commit || null, pendingHealth: false,
    rolledBackAt: new Date().toISOString(),
  };
  writeState(root, state);
  if (meta.commit) {
    fs.writeFileSync(path.join(root, '.code-commit'), meta.commit + '\n');
    fs.writeFileSync(path.join(root, '.code-version'),
      'panel:' + String(meta.commit).slice(0, 12) + '\n');
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
  return { restoredCommit: meta.commit || null, backup: dirs[0] };
}

function updateRemoteUrl(ctx, token) {
  if (ctx && ctx.updateRemoteUrl) return ctx.updateRemoteUrl;
  if (process.env.VPS_UPDATE_REMOTE) return process.env.VPS_UPDATE_REMOTE;
  return token
    ? 'https://x-access-token:' + token + '@github.com/' + UPDATE_REPO + '.git'
    : 'https://github.com/' + UPDATE_REPO + '.git';
}
function cleanRemoteUrl(ctx) {
  if (ctx && ctx.updateRemoteUrl) return ctx.updateRemoteUrl;
  if (process.env.VPS_UPDATE_REMOTE) return process.env.VPS_UPDATE_REMOTE;
  return 'https://github.com/' + UPDATE_REPO + '.git';
}
async function checkTarball(ctx, token) {
  const root = ctx.ROOT;
  const result = {
    isRepo: false, mode: 'tarball', branch: UPDATE_BRANCH,
    localHead: localCommit(root), remoteHead: null, behind: 0, ahead: 0,
    updateAvailable: false,
    checkedAt: new Date().toISOString(), error: null,
  };
  try {
    // ls-remote: uma chamada de transporte git autenticada com o token já
    // conectado. Sem API REST = sem o rate limit que derrubava o Redmi.
    const r = await runGit(root, ['ls-remote', updateRemoteUrl(ctx, token),
      'refs/heads/' + UPDATE_BRANCH], 60000);
    if (r.code !== 0) {
      const e = new Error(gitErrorText(r, token));
      e.httpStatus = /403|429/.test(e.message) ? Number(e.message.match(/\b(403|429)\b/)[1]) : null;
      throw e;
    }
    const sha = (r.stdout.trim().split(/\s+/)[0] || '');
    result.remoteHead = /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    if (!result.remoteHead) throw new Error('branch de atualização não encontrada');
    result.updateAvailable = result.remoteHead !== result.localHead;
    result.behind = result.updateAvailable ? 1 : 0;
    result.behindKnown = false;
    if (result.updateAvailable) {
      result.changelog = await fetchChangelog(ctx, token, result.localHead, result.remoteHead);
    }
  } catch (e) {
    result.error = friendlyUpdateError(e, token);
    result.errorDetail = cleanUpdateText(e.message, token);
  }
  lastCheck = result;
  return result;
}

function contentLengthOf(r) {
  try {
    const v = r.headers && typeof r.headers.get === 'function'
      ? r.headers.get('content-length')
      : r.headers && (r.headers['content-length'] || r.headers['Content-Length']);
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch (e) { return null; }
}

// Baixa contando bytes de verdade (streaming). Sem content-length o % fica
// no piso da etapa (0) e só bytesDownloaded anda. Sem body.getReader
// (mock/fetch antigo) cai p/ arrayBuffer: bytes/% só no fim do download.
async function downloadTarball(r) {
  const bytesTotal = contentLengthOf(r);
  const report = (downloaded) => setStage('baixando', {
    percent: bytesTotal ? Math.max(downloaded > 0 ? 1 : 0, Math.floor(70 * Math.min(downloaded / bytesTotal, 1))) : null,
    bytesDownloaded: downloaded, bytesTotal, filesDone: null, filesTotal: null,
  });
  report(0);
  let buffer;
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let downloaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) {
        const chunk = Buffer.from(value);
        chunks.push(chunk); downloaded += chunk.length;
        report(downloaded);
      }
    }
    buffer = Buffer.concat(chunks);
  } else if (r.body && typeof r.body[Symbol.asyncIterator] === 'function') {
    const chunks = []; let downloaded = 0;
    for await (const value of r.body) {
      const chunk = Buffer.from(value);
      chunks.push(chunk); downloaded += chunk.length;
      report(downloaded);
    }
    buffer = Buffer.concat(chunks);
  } else {
    buffer = Buffer.from(await r.arrayBuffer());
  }
  // Fim do download: etapa completa (70) com o total real recebido.
  setStage('baixando', {
    percent: 70, bytesDownloaded: buffer.length,
    bytesTotal: bytesTotal || buffer.length,
  });
  return buffer;
}


// Download ESPARSO (correção do bug dos 21,5 MB): o tarball do repo inteiro
// inclui os bootstraps do APK (~300 MB) e estourava timeout/limite no Redmi.
// Aqui baixa SÓ os arquivos de código (poucos MB) pela API, com total real
// conhecido (árvore), retry por arquivo e cache em disco p/ RETOMAR de onde
// parou no "Tentar de novo" — arquivo já baixado e conferido não baixa de novo.
function isCodePath(rel) {
  const parts = rel.split('/');
  if (parts.includes('..') || rel === 'panel/index.min.html') return false;
  return CODE_ENTRIES.includes(parts[0]) || (parts.length === 1 && CODE_MD.test(parts[0]));
}
function updateCacheDir(root, commit) {
  return path.join(root, 'data', 'update-cache', String(commit || 'sem-commit').slice(0, 40));
}
function writeUpdateErrorLog(root, info) {
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'update-last-error.json'),
      JSON.stringify({ at: new Date().toISOString(), ...info }, null, 2), { mode: 0o600 });
  } catch (e) {}
}
async function fetchBlobRaw(ctx, token, sha, destPart, expectedSize) {
  const fetchImpl = ctx.fetchImpl || fetch;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      let have = 0;
      try { have = fs.statSync(destPart).size; } catch (e) {}
      if (have > expectedSize) { fs.rmSync(destPart, { force: true }); have = 0; }
      const headers = { ...ghHeaders(token), Accept: 'application/vnd.github.raw+json' };
      if (have > 0 && have < expectedSize) headers.Range = 'bytes=' + have + '-';
      let r = await fetchImpl('https://api.github.com/repos/' + UPDATE_REPO + '/git/blobs/' + sha,
        { headers, signal: AbortSignal.timeout(60000) });
      if ((r.status === 401 || r.status === 403) && token && !headers.Range) {
        const h = { ...headers, Authorization: 'token ' + token };
        r = await fetchImpl('https://api.github.com/repos/' + UPDATE_REPO + '/git/blobs/' + sha,
          { headers: h, signal: AbortSignal.timeout(60000) });
      }
      if (!r.ok && r.status !== 206) {
        const j = await r.json().catch(() => ({}));
        const e = new Error('HTTP ' + r.status + ((j && j.message) ? ': ' + cleanUpdateText(j.message, token) : ''));
        e.httpStatus = r.status; throw e;
      }
      const append = r.status === 206 && have > 0;
      const buf = Buffer.from(await r.arrayBuffer());
      if (append) fs.appendFileSync(destPart, buf); else fs.writeFileSync(destPart, buf);
      const got = fs.statSync(destPart).size;
      if (got !== expectedSize) throw new Error('tamanho conferido ' + got + ' de ' + expectedSize + ' bytes');
      return got;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise((res) => setTimeout(res, 800 * attempt));
    }
  }
  throw lastErr || new Error('falha de rede');
}
async function downloadCodeSparse(ctx, token, commit) {
  const root = ctx.ROOT;
  const tree = await ghJson(ctx, token,
    '/repos/' + UPDATE_REPO + '/git/trees/' + commit + '?recursive=1');
  if (tree.truncated) throw new Error('lista de arquivos da atualização veio truncada — tente de novo');
  const files = (tree.tree || []).filter((t) => t.type === 'blob' && isCodePath(t.path));
  if (!files.some((f) => f.path === 'server.js')) {
    throw new Error('atualização sem server.js — pacote inválido, nada foi aplicado');
  }
  const totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
  const cacheDir = updateCacheDir(root, commit);
  fs.mkdirSync(cacheDir, { recursive: true });
  // Limpa caches de commits antigos (mantém o atual p/ retomada).
  try {
    const base = path.join(root, 'data', 'update-cache');
    for (const d of fs.readdirSync(base)) {
      if (path.join(base, d) !== cacheDir) fs.rmSync(path.join(base, d), { recursive: true, force: true });
    }
  } catch (e) {}
  let doneBytes = 0; let doneFiles = 0; let cachedBytes = 0;
  const report = () => setStage('baixando', {
    percent: totalBytes ? Math.max(doneBytes > 0 ? 1 : 0, Math.min(70, Math.floor(70 * doneBytes / totalBytes))) : null,
    bytesDownloaded: doneBytes, bytesTotal: totalBytes || null,
    filesDone: doneFiles, filesTotal: files.length, cachedBytes,
  });
  report();
  const queue = [...files];
  let failure = null;
  async function worker() {
    while (queue.length && !failure) {
      const f = queue.shift();
      const dest = path.join(cacheDir, ...f.path.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        let have = -1;
        try { have = fs.statSync(dest).size; } catch (e) {}
        if (have === f.size) {
          cachedBytes += f.size; // retomada: já estava em disco, conferido pelo tamanho
        } else {
          await fetchBlobRaw(ctx, token, f.sha, dest + '.part', f.size);
          fs.renameSync(dest + '.part', dest);
        }
        doneBytes += f.size; doneFiles++; report();
      } catch (e) {
        failure = new Error('download falhou em ' + f.path + ' (' + cleanUpdateText(e.message, token) +
          ') após 3 tentativas. ' + (doneBytes / 1048576).toFixed(1) +
          ' MB já estão guardados — toque em Tentar de novo para continuar de onde parou.');
        failure.httpStatus = e.httpStatus || null;
        failure.file = f.path;
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (failure) {
    writeUpdateErrorLog(root, {
      stage: 'baixando', commit, file: failure.file, httpStatus: failure.httpStatus,
      message: failure.message, bytesDownloaded: doneBytes, bytesTotal: totalBytes,
      filesDone: doneFiles, filesTotal: files.length, cachedBytes,
      hint: 'cache mantido em data/update-cache para retomada',
    });
    setStage('baixando', { errorDetail: failure.message, cachedBytes });
    throw failure;
  }
  setStage('baixando', { percent: 70, bytesDownloaded: doneBytes, bytesTotal: totalBytes, filesDone: doneFiles, filesTotal: files.length, cachedBytes });
  return { cacheDir, files: files.length, totalBytes, cachedBytes };
}


// Download em UMA operação de transporte git autenticada (clone/fetch
// parcial + sparse-checkout): só os blobs de código vêm; bootstraps do APK
// (~300 MB) nunca baixam. Sem API REST arquivo a arquivo = sem rate limit.
// Retomada: o clone parcial fica em data/update-cache/<commit>/repo e o
// "Tentar de novo" faz fetch nele, reaproveitando os objetos já baixados.
// % real: progresso do próprio git (Receiving objects NN%).
function runGitProgress(cwd, args, timeoutMs, onGitPercent) {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    let out = ''; let err = ''; let timer = null;
    const kill = () => { try { child.kill('SIGTERM'); } catch (e) {} };
    if (timeoutMs) timer = setTimeout(kill, timeoutMs);
    const scan = (buf) => {
      const text = buf.toString('utf8');
      for (const m of text.matchAll(/(?:Receiving objects|Resolving deltas|remote: Counting objects):\s*(\d+)%(?:\s*\((\d+)\/(\d+)\))?/g)) {
        if (onGitPercent) onGitPercent(Number(m[1]), m[2] ? Number(m[2]) : null, m[3] ? Number(m[3]) : null);
      }
    };
    child.stdout.on('data', (d) => { out += d; scan(d); });
    child.stderr.on('data', (d) => { err += d; scan(d); });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout: out, stderr: err,
        spawnError: e.code === 'ENOENT' ? 'git não encontrado no aparelho' : e.message });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: typeof code === 'number' ? code : 1, stdout: out, stderr: err, spawnError: null });
    });
  });
}
async function downloadCodeGit(ctx, token, commit) {
  const root = ctx.ROOT;
  const cacheDir = updateCacheDir(root, commit);
  const repoDir = path.join(cacheDir, 'repo');
  fs.mkdirSync(cacheDir, { recursive: true });
  try {
    const base = path.join(root, 'data', 'update-cache');
    for (const d of fs.readdirSync(base)) {
      if (path.join(base, d) !== cacheDir) fs.rmSync(path.join(base, d), { recursive: true, force: true });
    }
  } catch (e) {}
  const resumed = fs.existsSync(path.join(repoDir, '.git'));
  let cachedBytes = 0;
  try { cachedBytes = resumed ? countBytes(repoDir) : 0; } catch (e) {}
  const report = (gitPercent, done, total) => setStage('baixando', {
    percent: gitPercent == null ? null
      : Math.max(gitPercent > 0 ? 1 : 0, Math.min(70, Math.floor(70 * gitPercent / 100))),
    bytesDownloaded: null, bytesTotal: null,
    filesDone: done, filesTotal: total, cachedBytes,
  });
  report(resumed ? 1 : 0, null, null);
  const url = updateRemoteUrl(ctx, token);
  const sparsePatterns = [...CODE_ENTRIES.map((e) => '/' + e), '/*.md'];
  // Git leve: aparelho de 1,75 GB — clone da atualização não pode
  // estourar memória e derrubar o painel no meio (igual ao Reparar).
  const light = ['-c', 'pack.threads=1', '-c', 'index.threads=1',
    '-c', 'core.deltaBaseCacheLimit=16m'];
  let r;
  if (!resumed) {
    fs.rmSync(repoDir, { recursive: true, force: true });
    r = await runGitProgress(cacheDir, [...light,
      'clone', '--depth', '1', '--filter=blob:none', '--sparse', '--no-checkout',
      '--progress', '--branch', UPDATE_BRANCH, url, repoDir,
    ], 10 * 60 * 1000, report);
  } else {
    r = await runGitProgress(repoDir, [...light,
      'fetch', '--depth', '1', '--filter=blob:none', '--progress', url,
      '+refs/heads/' + UPDATE_BRANCH + ':refs/remotes/origin/' + UPDATE_BRANCH,
    ], 10 * 60 * 1000, report);
  }
  if (r.code !== 0) {
    const e = new Error(gitErrorText(r, token));
    e.cachedBytes = cachedBytes;
    writeUpdateErrorLog(root, { stage: 'baixando', commit, message: cleanUpdateText(e.message, token), cachedBytes });
    throw e;
  }
  // Token nunca fica gravado no cache.
  await runGit(repoDir, ['remote', 'set-url', 'origin', cleanRemoteUrl(ctx)]);
  await runGit(repoDir, ['sparse-checkout', 'set', '--no-cone', ...sparsePatterns]);
  // Checkout do commit conferido: busca só os blobs do sparse (código).
  r = await runGitProgress(repoDir, [...light, 'checkout', '--progress', '-f', commit], 10 * 60 * 1000, report);
  if (r.code !== 0) {
    // Branch andou entre o check e o clone: busca o commit exato e tenta 1x.
    const f = await runGitProgress(repoDir, [...light, 'fetch', '--depth', '1', '--filter=blob:none', '--progress', url, commit], 10 * 60 * 1000, report);
    if (f.code === 0) r = await runGitProgress(repoDir, [...light, 'checkout', '--progress', '-f', commit], 10 * 60 * 1000, report);
  }
  if (r.code !== 0) {
    const e = new Error(gitErrorText(r, token));
    writeUpdateErrorLog(root, { stage: 'baixando', commit, message: cleanUpdateText(e.message, token), cachedBytes });
    throw e;
  }
  if (!fs.existsSync(path.join(repoDir, 'server.js')) ||
      !fs.existsSync(path.join(repoDir, 'services', 'update.js')) ||
      !fs.existsSync(path.join(repoDir, 'panel', 'index.html'))) {
    throw new Error('pacote inválido: código da VPS ausente');
  }
  if (fs.existsSync(path.join(repoDir, 'panel', 'index.min.html'))) {
    fs.rmSync(path.join(repoDir, 'panel', 'index.min.html'), { force: true });
  }
  const files = countFiles(repoDir) - countFiles(path.join(repoDir, '.git'));
  setStage('baixando', { percent: 70, filesDone: files, filesTotal: files, cachedBytes });
  return { cacheDir, repoDir, files, cachedBytes, resumed };
}
function countBytes(src) {
  const st = fs.statSync(src);
  if (st.isDirectory()) return fs.readdirSync(src).reduce((n, f) => n + countBytes(path.join(src, f)), 0);
  return st.isFile() ? st.size : 0;
}

// Sucesso deixa progress active em 'aplicando' (99): quem chama (rota)
// decide reiniciando/concluido. Erro/upToDate já fecham o progress aqui.
async function applyTarball(ctx, token) {
  beginProgress('tarball');
  try {
    const check = await checkTarball(ctx, token);
    if (check.error) throw new Error(check.error);
    if (!check.updateAvailable) {
      finishUpToDate();
      return { upToDate: true, from: check.localHead, to: check.remoteHead };
    }
    const dl = await downloadCodeGit(ctx, token, check.remoteHead);
    const staging = path.join(ctx.ROOT, 'data', 'update-staging-' + process.pid);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    for (const e of codeEntriesPresent(dl.repoDir)) {
      copyTree(path.join(dl.repoDir, e), path.join(staging, e));
    }
    const result = await applyFromStaging(ctx.ROOT, staging, check.remoteHead,
      dl.files, null, (stage, done, total) => setStageCounted(stage, done, total));
    fs.rmSync(dl.cacheDir, { recursive: true, force: true }); // sucesso: cache não precisa ficar
    return result;
  } catch (e) {
    const detail = cleanUpdateText(e.message, token);
    writeUpdateErrorLog(ctx.ROOT, { stage: progress.stage, message: detail, httpStatus: e.httpStatus || null });
    try { if (ctx.onTelemetry) ctx.onTelemetry('atualizacao', new Error(detail), { stage: progress.stage }); } catch (err) {}
    const friendly = friendlyUpdateError(e, token);
    failProgress(friendly);
    setStage('erro', { error: friendly, errorDetail: friendly });
    const out = new Error(friendly); out.httpStatus = e.httpStatus || null;
    throw out;
  }
}

// Verifica atualização (com fetch) e guarda o resultado em cache.
// Usável no boot: require('./services/update').checkUpdate(ctx).
async function checkUpdate(ctx) {
  const root = ctx.ROOT;
  const token = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;
  const result = {
    isRepo: false, mode: 'git', branch: null, localHead: null, remoteHead: null,
    behind: 0, ahead: 0, updateAvailable: false, remote: null,
    checkedAt: new Date().toISOString(), error: null,
  };
  // pendingHealth NÃO limpa aqui: o check roda 3s depois do boot e
  // limpar cedo demais desarmava o rollback automático do shell
  // Android se o código novo caísse em loop depois disso. Quem limpa
  // é markHealthy(), chamado pelo servidor após 65s de pé.
  try {
    const chk = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (chk.code !== 0 || chk.stdout.trim() !== 'true') {
      // Instalação do APK: código extraído, sem .git. Atualiza por tarball
      // do GitHub com o token conectado — sem reinstalar nada.
      return checkTarball(ctx, token);
    }
    result.isRepo = true;
    result.branch = await branchOf(root);
    result.localHead = await headOf(root);
    const remote = await originOf(root);
    result.remote = remote ? redact(remote, token) : null;
    if (!result.localHead) {
      result.error = 'nenhuma versão publicada ainda';
      lastCheck = result;
      return result;
    }
    if (!remote) {
      result.error = 'canal de atualização ainda não configurado';
      lastCheck = result;
      return result;
    }
    if (!result.branch) {
      result.error = 'atualização indisponível nesta instalação';
      lastCheck = result;
      return result;
    }
    // Fetch: com token quando o remote é https do GitHub (repo privado),
    // atualizando a ref de tracking; senão fetch normal do origin.
    const tokenUrl = githubTokenUrl(remote, token);
    const fetchArgs = tokenUrl
      ? ['fetch', tokenUrl, '+refs/heads/' + result.branch + ':refs/remotes/origin/' + result.branch]
      : ['fetch', 'origin'];
    const fetched = await runGit(root, fetchArgs, FETCH_TIMEOUT_MS);
    if (fetched.code !== 0) {
      result.error = 'falha ao buscar atualizações (sem internet ou remote inacessível): ' +
        gitErrorText(fetched, token);
      // Ainda compara com o que já existe localmente, mas o error acima
      // deixa claro que pode estar desatualizado.
    }
    const remoteRef = await remoteRefOf(root, result.branch);
    if (remoteRef) {
      const rh = await runGit(root, ['rev-parse', '--verify', '-q', remoteRef]);
      result.remoteHead = rh.code === 0 && rh.stdout.trim() ? rh.stdout.trim() : null;
      const counts = await runGit(root, ['rev-list', '--left-right', '--count', 'HEAD...' + remoteRef]);
      if (counts.code === 0) {
        const parts = counts.stdout.trim().split(/\s+/);
        result.ahead = Number(parts[0]) || 0;
        result.behind = Number(parts[1]) || 0;
      }
    } else if (!result.error) {
      result.error = 'nenhuma versão publicada ainda';
    }
    result.updateAvailable = result.behind > 0;
    if (result.updateAvailable && remoteRef) {
      const log = await runGit(root, ['log', '--format=%s', '-5', 'HEAD..' + remoteRef]);
      if (log.code === 0) result.changelog = cleanChangelog(log.stdout.split('\n'), token);
    }
  } catch (e) {
    result.error = 'erro ao verificar atualização: ' + redact(e.message, token);
  }
  lastCheck = result;
  return result;
}

function createRoutes(ctx) {
  // Reinício 500ms depois da resposta; se recusado, progress sai de
  // 'reiniciando' p/ 'concluido' (aplicado, reinício manual) e libera a trava.
  function scheduleRestart(authUser, ref) {
    setTimeout(() => {
      let restarted = false;
      try { restarted = ctx.requestRestart() !== false; } catch (e) { restarted = false; }
      if (!restarted) {
        finishProgress('concluido', { error: 'reinício automático falhou — reinicie manualmente' });
        try {
          ctx.audit(authUser, 'update_restart', ref, 'fail',
            'requestRestart retornou false — reinicie o VPS manualmente');
        } catch (e) {}
        console.error('[update] atualização aplicada, mas o reinício automático falhou — reinicie o VPS manualmente.');
      }
    }, 500);
  }
  return async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const known = ['/api/update/check', '/api/update/status', '/api/update/progress', '/api/update/apply', '/api/update/rollback'];
    if (!known.includes(pathname)) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    if (!ctx.requireAdmin(authUser, res, pathname)) return true;
    const token = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;

    try {
      if (pathname === '/api/update/check' && req.method === 'GET') {
        const result = await checkUpdate(ctx);
        ctx.send(res, 200, publicCheck(result, token));
        return true;
      }

      if (pathname === '/api/update/status' && req.method === 'GET') {
        ctx.send(res, 200, {
          lastCheck: lastCheck ? lastCheck.checkedAt : null,
          updateAvailable: lastCheck ? lastCheck.updateAvailable : false,
          behind: lastCheck ? lastCheck.behind : 0,
          ahead: lastCheck ? lastCheck.ahead : 0,
          localHead: lastCheck ? lastCheck.localHead : null,
          remoteHead: lastCheck ? lastCheck.remoteHead : null,
          error: lastCheck && lastCheck.error ? cleanUpdateText(lastCheck.error, token) : null,
          mode: lastCheck ? lastCheck.mode : null,
          changelog: lastCheck ? cleanChangelog(lastCheck.changelog, token) : [],
          result: publicCheck(lastCheck, token),
          progress: getProgress(),
        });
        return true;
      }

      if (pathname === '/api/update/progress' && req.method === 'GET') {
        ctx.send(res, 200, getProgress());
        return true;
      }

      if (pathname === '/api/update/rollback' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        if (!body || body.confirm !== true) {
          ctx.send(res, 400, { error: 'confirme o rollback enviando {confirm:true}' });
          return true;
        }
        if (progress.active) {
          ctx.send(res, 409, { error: 'atualização já em andamento', progress: getProgress() });
          return true;
        }
        beginProgress(null);
        setStage('aplicando', { percent: null });
        try {
          const r = await rollbackCode(ctx.ROOT);
          ctx.audit(authUser, 'update_rollback', UPDATE_BRANCH, 'ok',
            'código restaurado do backup ' + r.backup);
          const canRestart = typeof ctx.requestRestart === 'function';
          finishProgress(canRestart ? 'reiniciando' : 'concluido');
          ctx.send(res, 200, { ok: true, ...r, restarting: canRestart, progress: getProgress() });
          if (canRestart) scheduleRestart(authUser, UPDATE_BRANCH);
        } catch (e) {
          failProgress('não consegui voltar para a versão anterior');
          ctx.send(res, 400, { error: 'não consegui voltar para a versão anterior', progress: getProgress() });
        }
        return true;
      }

      if (pathname === '/api/update/apply' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        if (!body || body.confirm !== true) {
          ctx.send(res, 400, { error: 'confirme a atualização enviando {confirm:true}' });
          return true;
        }
        if (progress.active) {
          ctx.send(res, 409, { error: 'atualização já em andamento', progress: getProgress() });
          return true;
        }
        beginProgress(null); // etapa verificando, % null até haver medida real
        const root = ctx.ROOT;
        const chk = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
        if (chk.code !== 0 || chk.stdout.trim() !== 'true') {
          // Modo tarball (APK): baixa do GitHub, valida, backup, troca só
          // o código preservando dados, reinicia. Sem reinstalar o app.
          try {
            const r = await applyTarball(ctx, token);
            if (r.upToDate) {
              ctx.send(res, 200, { ok: true, mode: 'tarball', upToDate: true, from: r.from, to: r.to, restarting: false, progress: getProgress() });
              return true;
            }
            ctx.audit(authUser, 'update_apply', UPDATE_BRANCH, 'ok',
              'tarball ' + String(r.from || 'apk').slice(0, 12) + ' -> ' +
              String(r.to).slice(0, 12) + '; backup código: ' + r.backupDir);
            if (lastCheck) lastCheck = { ...lastCheck, localHead: r.to, behind: 0, updateAvailable: false, error: null };
            const canRestart = typeof ctx.requestRestart === 'function';
            finishProgress(canRestart ? 'reiniciando' : 'concluido');
            ctx.send(res, 200, {
              ok: true, mode: 'tarball', from: r.from, to: r.to,
              restarting: canRestart, backupDir: r.backupDir, progress: getProgress(),
              ...(canRestart ? {} : { restartManual: true }),
            });
            if (canRestart) scheduleRestart(authUser, UPDATE_BRANCH);
          } catch (e) {
            failProgress('falha ao atualizar — o servidor continua na versão atual. Tente de novo.');
            ctx.audit(authUser, 'update_apply', UPDATE_BRANCH, 'fail', redact(e.message, token));
            ctx.send(res, 400, {
              error: friendlyUpdateError(e, token),
              progress: getProgress(),
            });
          }
          return true;
        }
        // Modo git: sem sub-progresso mensurável — percent/bytes null nas
        // etapas, 100 só em reiniciando/concluido. Nunca % inventado.
        beginProgress('git');
        const branch = await branchOf(root);
        if (!branch) {
          failProgress('atualização indisponível nesta instalação');
          ctx.send(res, 400, { error: 'atualização indisponível nesta instalação', progress: getProgress() });
          return true;
        }
        const remote = await originOf(root);
        if (!remote) {
          failProgress('canal de atualização ainda não configurado');
          ctx.send(res, 400, { error: 'canal de atualização ainda não configurado', progress: getProgress() });
          return true;
        }
        // Árvore suja: recusa listando a quantidade, salvo force:true.
        // force NÃO apaga nada: só tenta o pull, e o próprio git protege
        // alterações locais em conflito (falha honesta, servidor continua).
        const status = await runGit(root, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1']);
        // Só alterações em arquivos versionados bloqueiam. Não rastreados (??)
        // são o estado de runtime (data/, projects/, logs/, .vps/) — o pull
        // --ff-only não os apaga e o git falha honestamente se houver conflito.
        const dirtyLines = status.code === 0
          ? status.stdout.split('\n').filter((l) => l.trim() && !l.startsWith('??')) : [];
        if (dirtyLines.length > 0 && body.force !== true) {
          ctx.audit(authUser, 'update_apply', branch, 'denied',
            'árvore suja com ' + dirtyLines.length + ' arquivo(s)');
          failProgress('há ' + dirtyLines.length + ' arquivo(s) com alterações locais não commitadas');
          ctx.send(res, 409, {
            error: 'há ' + dirtyLines.length + ' arquivo(s) com alterações locais não commitadas — ' +
              'commite ou descarte antes de atualizar (ou envie force:true para tentar mesmo assim)',
            dirtyFiles: dirtyLines.length,
            files: dirtyLines.slice(0, 50).map((l) => l.slice(3)),
            progress: getProgress(),
          });
          return true;
        }
        // Backup ANTES de atualizar: pacote completo verificado em
        // data/backups/pre-update-*.tar.gz (mantém os 5 últimos). Se o
        // backup falhar, a atualização NÃO acontece.
        let preUpdateBackup = null;
        setStage('backup', { percent: null, bytesDownloaded: null, bytesTotal: null });
        try {
          const portability = require('./portability');
          const backupsDir = path.join(root, 'data', 'backups');
          fs.mkdirSync(backupsDir, { recursive: true });
          const name = 'pre-update-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) +
            '-' + Math.random().toString(16).slice(2, 6) + '.tar.gz';
          const r = await portability.exportPackage(root, { destDir: backupsDir, name, includeSecrets: false });
          const v = await portability.verifyPackage(r.path);
          try { fs.rmSync(v.staging, { recursive: true, force: true }); } catch (e) {}
          preUpdateBackup = name;
          const olds = fs.readdirSync(backupsDir).filter((n) => /^pre-update-.*\.tar\.gz$/.test(n))
            .map((n) => ({ n, m: fs.statSync(path.join(backupsDir, n)).mtimeMs }))
            .sort((a, b) => b.m - a.m).slice(5);
          for (const o of olds) { try { fs.unlinkSync(path.join(backupsDir, o.n)); } catch (e) {} }
        } catch (e) {
          failProgress('backup antes de atualizar falhou, então nada foi atualizado');
          ctx.audit(authUser, 'update_apply', branch, 'fail', 'backup pré-atualização falhou: ' + e.message);
          ctx.send(res, 500, { error: 'Backup antes de atualizar falhou, então nada foi atualizado: ' + e.message, progress: getProgress() });
          return true;
        }
        const from = await headOf(root);
        const tokenUrl = githubTokenUrl(remote, token);
        const pullArgs = tokenUrl
          ? ['pull', '--ff-only', tokenUrl, branch]
          : ['pull', '--ff-only', 'origin', branch];
        setStage('baixando', { percent: null, bytesDownloaded: null, bytesTotal: null });
        const pulled = await runGit(root, pullArgs, PULL_TIMEOUT_MS);
        if (pulled.code !== 0) {
          const errText = gitErrorText(pulled, token);
          failProgress('falha ao atualizar — o servidor continua na versão atual. Tente de novo.');
          ctx.audit(authUser, 'update_apply', branch, 'fail', errText);
          ctx.send(res, 400, {
            error: 'falha ao atualizar (o servidor continua rodando na versão atual): ' + errText,
            output: redact(((pulled.stdout || '') + (pulled.stderr || '')).trim(), token).slice(0, 2000),
            progress: getProgress(),
          });
          return true;
        }
        setStage('aplicando', { percent: null });
        const to = await headOf(root);
        const changed = !!from && !!to && from !== to;
        if (lastCheck) {
          lastCheck = {
            ...lastCheck, localHead: to, behind: 0,
            updateAvailable: false, checkedAt: new Date().toISOString(), error: null,
          };
        }
        ctx.audit(authUser, 'update_apply', branch, 'ok',
          (changed ? (from.slice(0, 12) + ' -> ' + to.slice(0, 12)) : 'já estava atualizado') +
          '; backup prévio: data/backups/' + preUpdateBackup);
        if (!changed) {
          finishUpToDate();
          ctx.send(res, 200, { ok: true, from, to, upToDate: true, restarting: false, preUpdateBackup, progress: getProgress() });
          return true;
        }
        const canRestart = typeof ctx.requestRestart === 'function';
        finishProgress(canRestart ? 'reiniciando' : 'concluido');
        ctx.send(res, 200, {
          ok: true, from, to, restarting: canRestart, preUpdateBackup, progress: getProgress(),
          ...(canRestart ? {} : { restartManual: true }),
        });
        if (canRestart) scheduleRestart(authUser, branch);
        return true;
      }

      ctx.send(res, 405, { error: 'método não permitido' });
      return true;
    } catch (e) {
      if (progress.active) failProgress('falha ao atualizar — o servidor continua na versão atual. Tente de novo.');
      if (!res.headersSent) {
        ctx.send(res, e.status || 500, { error: e.status ? e.message : 'erro interno: ' + redact(e.message, token), progress: getProgress() });
      }
      return true;
    }
  };
}

// Servidor ficou de pé tempo suficiente depois de atualizar: desarma
// o rollback automático do shell Android.
function markHealthy(root) {
  try {
    const st = readState(root);
    if (st.pendingHealth) {
      writeState(root, { ...st, pendingHealth: false, healthyAt: new Date().toISOString() });
      return true;
    }
  } catch (e) {}
  return false;
}

module.exports = {
  createRoutes, checkUpdate, getProgress, markHealthy,
  _test: {
    applyFromTarball, rollbackCode, extractCodeTarball, checkTarball, applyTarball, readState,
    getProgress, resetProgress, beginProgress, setStage, downloadCodeSparse, downloadCodeGit, downloadTarball, friendlyUpdateError, cleanUpdateText, cleanChangelog, fetchChangelog,
  },
};
