// services/githubpush.js — "Subir tudo pro GitHub" pelo próprio aparelho.
//
// Ferramenta do DONO (admin), para quando ele está sem PC: um toque sobe
// código E binários de todos os projetos deste aparelho para o GitHub,
// criando repo PRIVADO quando o projeto ainda não tem um (só com a
// confirmação dele na tela, projeto a projeto).
//
// Segurança (SEGURANÇA / manual MORAIS):
// - token só vem do painel (data/github.json, chmod 600), nunca do chat,
//   nunca aparece em resposta, erro, auditoria ou na config do git
//   (origin fica sem token; o token só entra na URL do push, redigida);
// - varredura de segredos ANTES do commit, sobre exatamente o que seria
//   enviado (arquivos staged): achou segredo, o projeto NÃO sobe e a tela
//   mostra o arquivo (nunca o valor);
// - .gitignore ganha o bloco mínimo de segredos se faltar;
// - arquivo > 95 MB não entra (GitHub recusa > 100 MB): fica de fora e é
//   declarado na tela, nunca fingido como enviado;
// - push nunca é forçado: divergiu do GitHub, erro honesto na tela.
// Progresso % real: vem do `git push --progress` (Writing objects: N%).
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const GIT_TIMEOUT_MS = 120 * 1000;
const PUSH_TIMEOUT_MS = 30 * 60 * 1000; // binário grande em rede móvel demora
const MAX_FILE_BYTES = 95 * 1024 * 1024;
const SCAN_MAX_BYTES = 2 * 1024 * 1024;

// Nomes de repo já conhecidos (o restante vira slug do nome da pasta).
const KNOWN_REPOS = {
  'fabrica-de-videos': 'Fabrica-de-videos',
  'fabrica': 'Fabrica-de-videos',
  'quadro': 'Quadro',
  'vps-android': 'VPS-ANDROID',
  'morais-store-site': 'morais-store-site',
  'loja': 'morais-store-site',
  'morais-design-system': 'morais-design-system',
  'design-system': 'morais-design-system',
  'otimizador-windows': 'morais-otimizador-windows',
  'otimizador': 'morais-otimizador-windows',
  'morais-store-discord': 'morais-store-bot',
  'morais-store-bot': 'morais-store-bot',
  'bot-discord': 'morais-store-bot',
};

const GITIGNORE_BLOCK = [
  '',
  '# Segredos — nunca subir (botão Subir tudo pro GitHub)',
  '.env',
  '.env.*',
  '!.env.example',
  '*.pem',
  '*.key',
  '*.p12',
  'node_modules/',
  '',
].join('\n');

const SECRET_PATTERNS = [
  [/ghp_[A-Za-z0-9]{30,}/, 'token do GitHub'],
  [/github_pat_[A-Za-z0-9_]{30,}/, 'token do GitHub'],
  [/sk_(live|test)_[A-Za-z0-9]{16,}/, 'chave secreta da Stripe'],
  [/rk_(live|test)_[A-Za-z0-9]{16,}/, 'chave restrita da Stripe'],
  [/whsec_[A-Za-z0-9]{16,}/, 'segredo de webhook da Stripe'],
  [/AKIA[0-9A-Z]{16}/, 'chave da AWS'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'chave privada'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'token do Slack'],
  [/AIza[0-9A-Za-z_-]{30,}/, 'chave de API do Google'],
];

function isSecretPath(rel) {
  const base = path.posix.basename(rel);
  if (base === '.env.example' || base === '.env.sample') return false;
  if (/^\.env($|\.)/.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  if (/^id_(rsa|ed25519|ecdsa)/.test(base)) return true;
  if (/^(credentials|service-account|github|stripe)\.json$/i.test(base)) return true;
  return false;
}

// Varre um conteúdo (string) atrás de segredo. Devolve o tipo, nunca o valor.
function scanText(text) {
  for (const [re, label] of SECRET_PATTERNS) {
    if (re.test(text)) return label;
  }
  return null;
}

function slugRepo(name) {
  const key = String(name || '').toLowerCase();
  if (KNOWN_REPOS[key]) return KNOWN_REPOS[key];
  const slug = key.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'projeto';
}

// "Writing objects:  45% (123/273), 4.20 MiB | 1.00 MiB/s" -> 45
function parsePushPercent(text) {
  const m = String(text || '').match(/(?:Writing objects|Compressing objects|Total)\s*:\s*(\d{1,3})%/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.min(100, n) : null;
}

function redact(text, token) {
  let out = String(text == null ? '' : text);
  if (token) out = out.split(token).join('***');
  out = out.replace(/https:\/\/[^@\s/'"]+@/g, 'https://***@');
  return out;
}

function runGit(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs || GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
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
    .split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/^(remote:\s*)?(Counting|Compressing|Writing|Total|Delta|Enumerating|hint:)/i.test(l));
  const fatal = lines.find((l) => /^(fatal|error|!)/i.test(l));
  return (fatal || lines[lines.length - 1] || 'git retornou código ' + r.code).slice(0, 500);
}

// Push com progresso real: spawn + leitura do stderr do --progress.
function pushWithProgress(cwd, args, token, onPercent) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, PUSH_TIMEOUT_MS);
    const onData = (buf) => {
      const s = buf.toString('utf8');
      out += s;
      if (out.length > 200000) out = out.slice(-100000);
      const pct = parsePushPercent(s);
      if (pct != null && onPercent) onPercent(pct);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: -1, stdout: '', stderr: out,
        spawnError: err.code === 'ENOENT'
          ? 'git não encontrado no aparelho (instale com: pkg install git)'
          : 'falha ao rodar o git: ' + redact(err.message, token),
      });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code == null ? 1 : code, stdout: '', stderr: out, spawnError: null });
    });
  });
}

function createGithubPush(ctx, deps) {
  const fetchImpl = (deps && deps.fetchImpl) || fetch;
  const STATE_FILE = path.join(ctx.DATA_DIR, 'github-push.json');
  let job = null; // job atual/último, em memória (espelhado em STATE_FILE)

  function saveJob() {
    try {
      fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(job, null, 2), { mode: 0o600 });
    } catch (e) {}
  }
  function loadJob() {
    if (job) return job;
    try { job = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { job = null; }
    if (job && job.running) { // painel reiniciou no meio: declara, não finge
      job.running = false;
      job.interrupted = true;
      job.finishedAt = job.finishedAt || new Date().toISOString();
    }
    return job;
  }

  function projectDirs() {
    const items = [];
    // A própria VPS (este app) também pode subir: repo VPS-ANDROID.
    items.push({ id: '__vps__', name: 'VPS Android (este app)', dir: ctx.ROOT, repo: 'VPS-ANDROID', self: true });
    let names = [];
    try {
      names = fs.readdirSync(ctx.PROJECTS_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch (e) {}
    for (const name of names) {
      if (!ctx.validName(name)) continue;
      items.push({ id: name, name, dir: path.join(ctx.PROJECTS_DIR, name), repo: slugRepo(name), self: false });
    }
    return items;
  }

  async function isRepoRoot(dir) {
    const r = await runGit(dir, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0 || !r.stdout.trim()) return false;
    let top = r.stdout.trim();
    let self = dir;
    try { top = fs.realpathSync(top); } catch (e) {}
    try { self = fs.realpathSync(dir); } catch (e) {}
    return top === self;
  }

  async function originUrl(dir) {
    const r = await runGit(dir, ['remote', 'get-url', 'origin']);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  function dirSizeBytes(dir) {
    let total = 0;
    (function walk(d) {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        const p = path.join(d, e.name);
        try {
          if (e.isDirectory()) walk(p);
          else total += fs.statSync(p).size;
        } catch (err) {}
      }
    })(dir);
    return total;
  }

  // Arquivos que subiriam (modificados/novos), p/ varredura prévia do plano.
  async function pendingFiles(item) {
    if (!(await isRepoRoot(item.dir))) {
      const files = [];
      (function walk(d, rel) {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
        for (const e of entries) {
          if (e.name === 'node_modules' || e.name === '.git') continue;
          // Na própria VPS sem .git (instalação pelo APK), estado e segredos
          // do aparelho nunca entram no plano nem no envio.
          if (item.self && !rel && ['data', 'logs', '.vps', 'projects'].includes(e.name)) continue;
          const r = rel ? rel + '/' + e.name : e.name;
          if (e.isDirectory()) walk(path.join(d, e.name), r);
          else files.push(r);
        }
      })(item.dir, '');
      return files;
    }
    const st = await runGit(item.dir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const files = [];
    if (st.code === 0) {
      const fields = st.stdout.split('\0');
      for (let i = 0; i < fields.length; i++) {
        const entry = fields[i];
        if (!entry || entry.length < 4) continue;
        const code = entry.slice(0, 2);
        if (code.includes('R') || code.includes('C')) i++;
        if (code.includes('D')) continue;
        files.push(entry.slice(3));
      }
    }
    return files;
  }

  // Varredura de segredos numa lista de caminhos relativos. Só nome + tipo.
  function scanFiles(dir, rels) {
    const hits = [];
    for (const rel of rels.slice(0, 5000)) {
      if (isSecretPath(rel)) { hits.push({ file: rel, kind: 'arquivo de segredo' }); continue; }
      const abs = path.join(dir, rel);
      let st = null;
      try { st = fs.statSync(abs); } catch (e) { continue; }
      if (!st.isFile() || st.size > SCAN_MAX_BYTES) continue;
      let buf = null;
      try { buf = fs.readFileSync(abs); } catch (e) { continue; }
      if (buf.includes(0)) continue; // binário: só o nome foi conferido
      const kind = scanText(buf.toString('utf8'));
      if (kind) hits.push({ file: rel, kind });
      if (hits.length >= 20) break;
    }
    return hits;
  }

  async function plan() {
    const token = ctx.getGithubToken();
    const projects = [];
    for (const item of projectDirs()) {
      const repo = await isRepoRoot(item.dir);
      const remote = repo ? await originUrl(item.dir) : null;
      const files = await pendingFiles(item);
      const hits = scanFiles(item.dir, files);
      projects.push({
        id: item.id,
        name: item.name,
        repo: item.repo,
        isRepo: repo,
        remote: remote ? redact(remote, token) : null,
        needsCreate: !remote,
        pendingFiles: files.length,
        sizeMB: Math.max(0, Math.round(dirSizeBytes(item.dir) / (1024 * 1024))),
        secretHits: hits,
      });
    }
    return { connected: !!token, projects };
  }

  async function githubApi(token, method, apiPath, body) {
    const r = await fetchImpl('https://api.github.com' + apiPath, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        'User-Agent': 'VPS-ANDROID',
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    let json = null;
    try { json = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, json };
  }

  // Cria (ou reaproveita) o repo privado e devolve owner/nome.
  async function ensureRemoteRepo(token, repoName) {
    const me = await githubApi(token, 'GET', '/user');
    if (!me.ok || !me.json || !me.json.login) {
      throw new Error(me.status === 401
        ? 'token do GitHub inválido ou expirado — reconecte em Ajustes > Conexões'
        : 'GitHub não respondeu (HTTP ' + me.status + ')');
    }
    const owner = me.json.login;
    const existing = await githubApi(token, 'GET', '/repos/' + owner + '/' + repoName);
    if (existing.ok) return { owner, repo: repoName, created: false };
    const created = await githubApi(token, 'POST', '/user/repos', {
      name: repoName,
      private: true,
      description: 'Projeto MORAIS (subido pelo app VPS)',
      auto_init: false,
    });
    if (!created.ok) {
      const msg = created.json && created.json.message ? created.json.message : 'HTTP ' + created.status;
      throw new Error('não consegui criar o repo privado ' + repoName + ': ' + msg
        + ' (o token precisa do escopo repo)');
    }
    return { owner, repo: repoName, created: true };
  }

  // Tira do staged sem apagar do disco. Repo ainda sem commit não tem HEAD
  // para o restore/reset, então cai para rm --cached (seguro: nada foi
  // commitado ainda, não vira deleção).
  async function unstage(dir, rels) {
    const head = await runGit(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
    if (head.code === 0) return runGit(dir, ['restore', '--staged', '--', ...rels]);
    return runGit(dir, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...rels]);
  }

  function ensureGitignore(dir, extraLines) {
    const file = path.join(dir, '.gitignore');
    let current = '';
    try { current = fs.readFileSync(file, 'utf8'); } catch (e) {}
    let block = '';
    if (!current.includes('botão Subir tudo pro GitHub')) block += GITIGNORE_BLOCK;
    for (const line of extraLines || []) {
      if (!current.split('\n').includes(line)) block += line + '\n';
    }
    if (!block) return false;
    fs.writeFileSync(file, current + block);
    return true;
  }

  async function pushProject(item, entry, opts) {
    const token = ctx.getGithubToken();
    const set = (patch) => { Object.assign(entry, patch); saveJob(); };
    set({ state: 'preparando', percent: 2, message: 'Preparando…' });

    // 1) repo local
    if (!(await isRepoRoot(item.dir))) {
      let r = await runGit(item.dir, ['init', '-b', 'main']);
      if (r.code !== 0) r = await runGit(item.dir, ['init']);
      if (r.code !== 0) throw new Error('git init falhou: ' + gitErrorText(r, token));
    }
    ensureGitignore(item.dir, item.self
      ? ['data/', 'logs/', '.vps/', 'projects/*', '!projects/README.md']
      : []);

    // 2) remote: existente, ou cria privado com a confirmação dele
    let remote = await originUrl(item.dir);
    if (!remote) {
      if (!opts.confirmCreate) {
        set({
          state: 'aguardando-confirmacao', percent: 100,
          message: 'Sem repo no GitHub ainda. Confirme na tela para criar o repo privado "' + item.repo + '".',
        });
        return;
      }
      set({ state: 'criando-repo', percent: 5, message: 'Criando repo privado ' + item.repo + '…' });
      const made = await ensureRemoteRepo(token, item.repo);
      remote = 'https://github.com/' + made.owner + '/' + made.repo + '.git';
      const add = await runGit(item.dir, ['remote', 'add', 'origin', remote]);
      if (add.code !== 0) throw new Error('falha ao ligar o repo: ' + gitErrorText(add, token));
      entry.repoCreated = made.created;
      entry.remote = remote;
    } else {
      entry.remote = redact(remote, token);
    }

    // 3) add de tudo (código + binários), menos o que o .gitignore barra.
    //    Na própria VPS, projects/ e data/ nunca entram por aqui.
    set({ state: 'preparando', percent: 8, message: 'Separando arquivos (código e binários)…' });
    // O .gitignore (conferido acima) é quem barra data/, projects/ e segredos.
    const addArgs = ['add', '-A', '--', '.'];
    let r = await runGit(item.dir, addArgs, GIT_TIMEOUT_MS);
    if (r.code !== 0) throw new Error('git add falhou: ' + gitErrorText(r, token));

    const staged = await runGit(item.dir, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '-z']);
    let stagedFiles = staged.code === 0 ? staged.stdout.split('\0').filter(Boolean) : [];

    // 4) arquivo gigante: GitHub recusa > 100 MB — fica de fora, declarado.
    const tooBig = [];
    for (const rel of stagedFiles) {
      try {
        const st = fs.statSync(path.join(item.dir, rel));
        if (st.size > MAX_FILE_BYTES) tooBig.push({ file: rel, sizeMB: Math.round(st.size / (1024 * 1024)) });
      } catch (e) {}
    }
    if (tooBig.length) {
      await unstage(item.dir, tooBig.map((b) => b.file));
      stagedFiles = stagedFiles.filter((f) => !tooBig.some((b) => b.file === f));
      entry.skippedBigFiles = tooBig;
    }

    // 5) varredura de segredos no que REALMENTE subiria
    set({ state: 'verificando', percent: 12, message: 'Conferindo se não vai nenhum segredo…' });
    const hits = scanFiles(item.dir, stagedFiles);
    if (hits.length) {
      await unstage(item.dir, ['.']);
      set({
        state: 'bloqueado', percent: 100, secretHits: hits,
        message: 'NÃO subiu: segredo encontrado em ' + hits.map((h) => h.file).join(', ')
          + '. Tire o segredo do arquivo (ou apague o arquivo) e tente de novo.',
      });
      return;
    }

    // 6) commit (se houver mudança)
    const branchR = await runGit(item.dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
    const branch = branchR.stdout.trim() || 'main';
    if (stagedFiles.length) {
      const nameCfg = await runGit(item.dir, ['config', '--local', 'user.name']);
      if (nameCfg.code !== 0 || !nameCfg.stdout.trim()) {
        await runGit(item.dir, ['config', '--local', 'user.name', String(opts.username || 'Morais')]);
      }
      const emailCfg = await runGit(item.dir, ['config', '--local', 'user.email']);
      if (emailCfg.code !== 0 || !emailCfg.stdout.trim()) {
        await runGit(item.dir, ['config', '--local', 'user.email', String(opts.username || 'morais') + '@vps.local']);
      }
      const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
      r = await runGit(item.dir, ['commit', '-m', 'Subir tudo pelo app VPS — ' + when]);
      if (r.code !== 0) throw new Error('git commit falhou: ' + gitErrorText(r, token));
      entry.committedFiles = stagedFiles.length;
    }

    // 7) push com % real (token só na URL do comando, nunca gravado)
    const m = remote.match(/^https:\/\/(?:[^@\s/]+@)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
    const pushTarget = m && token ? 'https://' + token + '@github.com/' + m[1] + '.git' : 'origin';
    set({ state: 'enviando', percent: 15, message: 'Enviando para o GitHub…' });
    const push = await pushWithProgress(
      item.dir,
      ['push', '--progress', '-u', pushTarget, 'HEAD:refs/heads/' + branch],
      token,
      (pct) => set({ percent: 15 + Math.round(pct * 0.85), message: 'Enviando para o GitHub… ' + pct + '%' }),
    );
    if (push.code !== 0) {
      const err = gitErrorText(push, token);
      if (/non-fast-forward|fetch first|rejected/i.test(push.stderr || '')) {
        throw new Error('o GitHub tem versão mais nova deste projeto. Baixe primeiro (git pull no projeto) e suba de novo — nada foi forçado.');
      }
      throw new Error('push falhou: ' + err);
    }
    const head = await runGit(item.dir, ['rev-parse', '--short', 'HEAD']);
    set({
      state: 'pronto', percent: 100,
      head: head.code === 0 ? head.stdout.trim() : null,
      message: stagedFiles.length
        ? 'Subiu: ' + stagedFiles.length + ' arquivo(s)' + (entry.skippedBigFiles ? ' (' + entry.skippedBigFiles.length + ' gigante(s) ficaram de fora)' : '') + '.'
        : 'Já estava tudo no GitHub.',
    });
  }

  async function runJob(selected, confirmCreateIds, username) {
    const items = projectDirs().filter((i) => selected.includes(i.id));
    job = {
      id: Date.now().toString(36),
      running: true,
      interrupted: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      percent: 0,
      projects: items.map((i) => ({
        id: i.id, name: i.name, repo: i.repo,
        state: 'na-fila', percent: 0, message: 'Na fila…',
      })),
    };
    saveJob();
    const refreshOverall = () => {
      const list = job.projects;
      job.percent = list.length
        ? Math.round(list.reduce((s, p) => s + (p.percent || 0), 0) / list.length)
        : 100;
      saveJob();
    };
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const entry = job.projects[idx];
      try {
        await pushProject(item, entry, {
          confirmCreate: confirmCreateIds.includes(item.id),
          username,
        });
      } catch (e) {
        entry.state = 'erro';
        entry.percent = 100;
        entry.message = redact(e.message, ctx.getGithubToken());
        saveJob();
      }
      refreshOverall();
    }
    job.running = false;
    job.percent = 100;
    job.finishedAt = new Date().toISOString();
    saveJob();
  }

  async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const known = ['/api/github/push-all/plan', '/api/github/push-all/start', '/api/github/push-all/status'];
    if (!known.includes(pathname)) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    if (!ctx.requireAdmin(authUser, res, 'subir tudo pro GitHub')) return true;

    try {
      if (pathname === '/api/github/push-all/plan' && req.method === 'GET') {
        ctx.send(res, 200, await plan());
        return true;
      }
      if (pathname === '/api/github/push-all/status' && req.method === 'GET') {
        ctx.send(res, 200, { connected: !!ctx.getGithubToken(), job: loadJob() });
        return true;
      }
      if (pathname === '/api/github/push-all/start' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        if (!ctx.getGithubToken()) {
          ctx.send(res, 400, { error: 'GitHub não conectado — conecte em Ajustes > Conexões primeiro (token clássico, escopo repo).' });
          return true;
        }
        const current = loadJob();
        if (current && current.running) {
          ctx.send(res, 409, { error: 'já tem um envio rodando — acompanhe o progresso na tela.' });
          return true;
        }
        const all = projectDirs().map((i) => i.id);
        const selected = Array.isArray(body.projects) && body.projects.length
          ? body.projects.filter((id) => all.includes(id))
          : all;
        if (!selected.length) {
          ctx.send(res, 400, { error: 'nenhum projeto selecionado' });
          return true;
        }
        const confirmCreateIds = Array.isArray(body.confirmCreate)
          ? body.confirmCreate.filter((id) => all.includes(id))
          : [];
        ctx.audit(authUser, 'github_push_all', selected.join(','), 'ok',
          confirmCreateIds.length ? 'criar repos: ' + confirmCreateIds.join(',') : 'sem criar repo');
        // Roda em background; a tela acompanha pelo /status com % real.
        runJob(selected, confirmCreateIds, authUser.username).catch(() => {});
        ctx.send(res, 202, { ok: true, projects: selected });
        return true;
      }
      ctx.send(res, 405, { error: 'método não permitido' });
      return true;
    } catch (e) {
      if (!res.headersSent) ctx.send(res, e.status || 500, { error: redact(e.message, ctx.getGithubToken()) });
      return true;
    }
  }

  return { handler, _test: { plan, runJob, loadJob: () => job, projectDirs } };
}

module.exports = {
  createGithubPush,
  _test: { scanText, isSecretPath, slugRepo, parsePushPercent, redact },
};
