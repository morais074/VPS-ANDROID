// VPS-ANDROID — backend real do painel
// Só módulos built-in do Node (http, fs, child_process, path, url).
// Sem npm install. Roda no Termux:  node server.js
// Porta 8080 — painel em http://localhost:8080
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, exec, execSync } = require('child_process');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const PANEL_DIR = path.join(ROOT, 'panel');
const PROJECTS_DIR = path.join(ROOT, 'projects');
const LOGS_DIR = path.join(ROOT, 'logs');
const VPS_DIR = path.join(ROOT, '.vps');
const DATA_DIR = path.join(ROOT, 'data');
const KEYS_FILE = path.join(DATA_DIR, 'keys.json');
const DB_FILE = path.join(DATA_DIR, 'vps-data.json');
const DEVICES_FILE = path.join(VPS_DIR, 'projects.json');
const GITHUB_FILE = path.join(DATA_DIR, 'github.json');
const STRIPE_FILE = path.join(DATA_DIR, 'stripe.json');
let ghStatusCache = { at: 0, data: null };
let stripeStatusCache = { at: 0, data: null };
const STARTED_AT = Date.now();

const PROVIDERS = ['NVIDIA NIM', 'Google', 'OpenRouter'];
const PROVIDER_IDS = { 'NVIDIA NIM': 'nvidia', 'nvidia': 'nvidia', 'Google': 'google', 'google': 'google', 'OpenRouter': 'openrouter', 'openrouter': 'openrouter' };

for (const d of [PROJECTS_DIR, LOGS_DIR, VPS_DIR, DATA_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
}

// ---------- helpers ----------
function send(res, code, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 5 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}
function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJsonFile(file, obj, mode) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
  if (mode) { try { fs.chmodSync(file, mode); } catch (e) {} }
}
function getGithubToken() {
  const g = readJsonFile(GITHUB_FILE, {});
  return g.token || null;
}
function getStripeKey() {
  // A chave guardada no painel tem prioridade; a variável de ambiente é o fallback.
  const s = readJsonFile(STRIPE_FILE, {});
  return s.key || process.env.STRIPE_TEST_SECRET || '';
}
function githubCloneUrl(repo, token) {
  const m = repo.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return token ? 'https://' + token + '@github.com/' + m[1] + '.git' : repo;
}
function validName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..';
}
function pidFile(name) { return path.join(VPS_DIR, name + '.pid'); }
function isAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return false; }
}
function readPid(name) {
  try { return parseInt(fs.readFileSync(pidFile(name), 'utf8').trim(), 10); } catch (e) { return null; }
}
function projectDeviceMap() { return readJsonFile(DEVICES_FILE, {}); }
function saveProjectDevice(name, device) {
  const m = projectDeviceMap();
  m[name] = { device: device || 'Este aparelho' };
  writeJsonFile(DEVICES_FILE, m);
}
function dirSizeMB(dir) {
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
  return Math.max(1, Math.round(total / (1024 * 1024)));
}
function listProjects() {
  const map = projectDeviceMap();
  let names = [];
  try {
    names = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (e) {}
  return names.map((name) => {
    const pid = readPid(name);
    const online = isAlive(pid);
    return {
      name,
      online,
      pid: online ? pid : null,
      memoryMB: dirSizeMB(path.join(PROJECTS_DIR, name)),
      device: (map[name] && map[name].device) || 'Este aparelho',
    };
  });
}
function resolveProjectPath(name, rel) {
  const base = path.resolve(path.join(PROJECTS_DIR, name));
  const target = path.resolve(base, rel || '');
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}
function listFilesRecursive(dir, base) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFilesRecursive(p, base));
    else out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out.sort();
}
function systemInfo() {
  let hostname = process.env.HOSTNAME || 'android';
  try { hostname = execSync('hostname', { encoding: 'utf8' }).trim() || hostname; } catch (e) {}
  let freeMB = null, totalMB = null;
  try {
    const mem = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => { const m = mem.match(new RegExp(k + ':\\s+(\\d+)')); return m ? Math.round(Number(m[1]) / 1024) : null; };
    freeMB = get('MemAvailable'); totalMB = get('MemTotal');
  } catch (e) {}
  let sysUptime = null;
  try { sysUptime = Math.floor(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0])); } catch (e) {}
  return { hostname, freeMB, totalMB, systemUptimeSec: sysUptime, uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000) };
}

// ---------- AI ----------
async function callAI(providerRaw, prompt) {
  const keys = readJsonFile(KEYS_FILE, {});
  // Chaves guardadas pelo nome do painel ("NVIDIA NIM", "Google", "OpenRouter")
  // ou pelo id ("nvidia", "google", "openrouter").
  const key = keys[providerRaw] || keys[PROVIDER_IDS[providerRaw]] || null;
  if (!key) return { error: 'no_key' };
  const id = PROVIDER_IDS[providerRaw] || 'openrouter';
  try {
    if (id === 'google') {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=' + encodeURIComponent(key);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { error: (j.error && j.error.message) || ('Google: HTTP ' + r.status) };
      const text = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts
        ? j.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
      return { answer: text || 'Sem resposta da IA.' };
    }
    const url = id === 'nvidia'
      ? 'https://integrate.api.nvidia.com/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const model = id === 'nvidia' ? 'meta/llama-3.1-8b-instruct' : 'openrouter/auto';
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 1024 }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: (j.error && (j.error.message || j.error)) || ('HTTP ' + r.status) };
    const text = j.choices && j.choices[0] && j.choices[0].message ? (j.choices[0].message.content || '') : '';
    return { answer: text || 'Sem resposta da IA.' };
  } catch (e) {
    return { error: 'Falha ao falar com a IA: ' + e.message };
  }
}

// ---------- conexões (GitHub / Stripe) ----------
async function githubStatus() {
  const token = getGithubToken();
  if (!token) return { connected: false };
  if (Date.now() - ghStatusCache.at < 60000 && ghStatusCache.data) return ghStatusCache.data;
  try {
    const r = await fetch('https://api.github.com/user', { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'VPS-ANDROID', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(25000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { connected: false, error: r.status === 401 ? 'Token inválido ou expirado' : 'GitHub: HTTP ' + r.status };
    const data = { connected: true, login: j.login, name: j.name || j.login };
    ghStatusCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { connected: false, error: 'Falha ao falar com o GitHub: ' + e.message };
  }
}
async function stripeStatus() {
  const key = getStripeKey();
  if (!key) return { connected: false };
  if (Date.now() - stripeStatusCache.at < 60000 && stripeStatusCache.data) return stripeStatusCache.data;
  try {
    const r = await fetch('https://api.stripe.com/v1/account', { headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64') }, signal: AbortSignal.timeout(25000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { connected: false, error: (j.error && j.error.message) || ('Stripe: HTTP ' + r.status) };
    const data = { connected: true, name: j.display_name || j.id, livemode: !!j.livemode, currency: j.default_currency || null };
    stripeStatusCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { connected: false, error: 'Falha ao falar com a Stripe: ' + e.message };
  }
}

// ---------- start de projeto ----------
function startProject(name) {
  const dir = path.join(PROJECTS_DIR, name);
  let cmd, args;
  const has = (f) => fs.existsSync(path.join(dir, f));
  if (has('start.sh')) { cmd = 'bash'; args = ['start.sh']; }
  else if (has('package.json')) {
    let start = null;
    try { const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); start = pkg.scripts && pkg.scripts.start; } catch (e) {}
    if (start) { cmd = 'npm'; args = ['start']; }
    else if (has('server-app.js')) { cmd = 'node'; args = ['server-app.js']; }
    else if (has('index.js')) { cmd = 'node'; args = ['index.js']; }
    else { return { error: 'package.json sem script start e sem server-app.js' }; }
  }
  else if (has('server-app.js')) { cmd = 'node'; args = ['server-app.js']; }
  else if (has('index.js')) { cmd = 'node'; args = ['index.js']; }
  else if (has('main.py')) { cmd = 'python3'; args = ['main.py']; }
  else if (has('app.py')) { cmd = 'python3'; args = ['app.py']; }
  else { return { error: 'Não sei como iniciar este projeto (sem start.sh, package.json, server-app.js ou main.py)' }; }

  const logPath = path.join(LOGS_DIR, name + '.log');
  ensureDir(LOGS_DIR);
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn(cmd, args, { cwd: dir, detached: true, stdio: ['ignore', logFd, logFd], env: { ...process.env, PORT: '3000' } });
  child.unref();
  fs.closeSync(logFd);
  ensureDir(VPS_DIR);
  fs.writeFileSync(pidFile(name), String(child.pid), 'utf8');
  fs.appendFileSync(logPath, '\n[' + new Date().toISOString() + '] ' + name + ' iniciado (pid ' + child.pid + ', ' + cmd + ' ' + args.join(' ') + ')\n');
  return { ok: true, pid: child.pid, command: cmd + ' ' + args.join(' ') };
}

// ---------- servidor ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const pathname = u.pathname;

    // --- estáticos do painel ---
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = path.resolve(PANEL_DIR, rel);
      if (file !== PANEL_DIR && !file.startsWith(PANEL_DIR + path.sep)) { res.writeHead(403); return res.end('Acesso negado'); }
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404); return res.end('Não encontrado');
    }

    // --- API ---
    if (pathname === '/api/status' && req.method === 'GET') {
      const info = systemInfo();
      const projects = listProjects();
      return send(res, 200, { ...info, projectsOnline: projects.filter((p) => p.online).length, projectsTotal: projects.length });
    }

    if (pathname === '/api/projects' && req.method === 'GET') {
      return send(res, 200, { projects: listProjects() });
    }

    if (pathname === '/api/projects' && req.method === 'POST') {
      const body = await readBody(req);
      const name = (body.name || '').trim();
      if (!validName(name)) return send(res, 400, { error: 'Nome de projeto inválido (use letras, números, - e _)' });
      const dir = path.join(PROJECTS_DIR, name);
      if (fs.existsSync(dir)) return send(res, 400, { error: 'Projeto já existe' });
      const repo = (body.repo || '').trim();
      if (repo) {
        if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?\/?$/.test(repo)) {
          return send(res, 400, { error: 'Link do GitHub inválido (use https://github.com/dono/repo)' });
        }
        const token = getGithubToken();
        const cloneUrl = githubCloneUrl(repo, token);
        // spawn com argumentos (sem shell): o link não pode injetar comandos.
        const errMsg = await new Promise((resolve) => {
          const child = spawn('git', ['clone', cloneUrl, dir], { timeout: 120000 });
          let errOut = '';
          child.stderr.on('data', (d) => { errOut += d; });
          child.on('error', (e) => resolve('Falha ao rodar git: ' + e.message));
          child.on('close', (code) => {
            if (code === 0) return resolve(null);
            let msg = errOut.split('\n').find((l) => l.includes('fatal') || l.includes('error')) || 'verifique o link e a conexão';
            if (token) msg = msg.split(token).join('***'); // o token nunca aparece numa resposta
            resolve('Falha ao clonar: ' + msg.trim());
          });
        });
        if (errMsg) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
          return send(res, 400, { error: errMsg });
        }
      } else {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (body.device) saveProjectDevice(name, body.device);
      const created = listProjects().find((p) => p.name === name);
      return send(res, 201, { project: created || { name, online: false, memoryMB: 1, device: 'Este aparelho' } });
    }

    const m = pathname.match(/^\/api\/projects\/([^/]+)\/(start|stop|move|files|file)$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      const action = m[2];
      if (!validName(name)) return send(res, 400, { error: 'Projeto inválido' });
      const dir = path.join(PROJECTS_DIR, name);
      if (!fs.existsSync(dir)) return send(res, 404, { error: 'Projeto não encontrado' });

      if (action === 'start' && req.method === 'POST') {
        const existing = readPid(name);
        if (isAlive(existing)) return send(res, 200, { ok: true, pid: existing, alreadyRunning: true });
        const r = startProject(name);
        if (r.error) return send(res, 400, { error: r.error });
        return send(res, 200, r);
      }
      if (action === 'stop' && req.method === 'POST') {
        const pid = readPid(name);
        if (pid && isAlive(pid)) {
          // Mata o grupo inteiro (o filho foi criado com detached:true);
          // só o PID deixaria filhos órfãos (ex: npm start deixa o node vivo).
          try { process.kill(-pid, 'SIGTERM'); } catch (e) { try { process.kill(pid, 'SIGTERM'); } catch (e2) {} }
          setTimeout(() => { try { if (isAlive(pid)) process.kill(-pid, 'SIGKILL'); } catch (e) {} }, 1500);
        }
        try { fs.unlinkSync(pidFile(name)); } catch (e) {}
        ensureDir(LOGS_DIR);
        fs.appendFileSync(path.join(LOGS_DIR, name + '.log'), '\n[' + new Date().toISOString() + '] ' + name + ' parado\n');
        return send(res, 200, { ok: true });
      }
      if (action === 'move' && req.method === 'POST') {
        const body = await readBody(req);
        saveProjectDevice(name, body.device || 'Este aparelho');
        return send(res, 200, { ok: true, name, device: body.device || 'Este aparelho' });
      }
      if (action === 'files' && req.method === 'GET') {
        return send(res, 200, { files: listFilesRecursive(dir, dir) });
      }
      if (action === 'file' && req.method === 'GET') {
        const rel = u.searchParams.get('path') || '';
        const target = resolveProjectPath(name, rel);
        if (!target) return send(res, 400, { error: 'Caminho inválido' });
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return send(res, 404, { error: 'Arquivo não encontrado' });
        if (fs.statSync(target).size > 1024 * 1024) return send(res, 400, { error: 'Arquivo muito grande para editar no painel (mais de 1 MB)' });
        return send(res, 200, { path: rel, content: fs.readFileSync(target, 'utf8') });
      }
      if (action === 'file' && req.method === 'POST') {
        const body = await readBody(req);
        const rel = body.path || '';
        const target = resolveProjectPath(name, rel);
        if (!target) return send(res, 400, { error: 'Caminho inválido' });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body.content || '', 'utf8');
        if (body.message) { ensureDir(LOGS_DIR); fs.appendFileSync(path.join(LOGS_DIR, name + '.log'), '[' + new Date().toISOString() + '] ' + name + ': ' + body.message + ' (' + rel + ')\n'); }
        return send(res, 200, { ok: true, path: rel });
      }
      return send(res, 405, { error: 'Método não permitido' });
    }

    if (pathname === '/api/exec' && req.method === 'POST') {
      const body = await readBody(req);
      const command = (body.command || '').trim();
      if (!command) return send(res, 200, { output: '' });
      if (command === 'pm2 list') {
        const text = listProjects().map((p) => p.name + '  ' + (p.online ? 'online' : 'parado') + '  ' + p.memoryMB + ' MB  ' + p.device).join('\n') || '(nenhum projeto)';
        return send(res, 200, { output: text });
      }
      if (command === 'ajuda') {
        return send(res, 200, { output: 'comandos: ajuda, pm2 list, limpar, ou qualquer comando do shell (ex: ls, pwd, node -v)' });
      }
      exec(command, { timeout: 10000, maxBuffer: 1024 * 1024, cwd: ROOT }, (err, stdout, stderr) => {
        const out = (stdout || '') + (stderr || '');
        send(res, 200, { output: out, code: err ? (err.code || 1) : 0 });
      });
      return;
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      const errorsOnly = u.searchParams.get('errors_only') === '1';
      let lines = [];
      try {
        for (const f of fs.readdirSync(LOGS_DIR)) {
          if (!f.endsWith('.log')) continue;
          const content = fs.readFileSync(path.join(LOGS_DIR, f), 'utf8');
          lines.push(...content.split('\n').filter(Boolean).map((l) => '[' + f.replace(/\.log$/, '') + '] ' + l));
        }
      } catch (e) {}
      if (errorsOnly) lines = lines.filter((l) => l.toLowerCase().includes('erro'));
      return send(res, 200, { logs: lines.slice(-200).join('\n') });
    }

    if (pathname === '/api/db' && req.method === 'GET') {
      const db = readJsonFile(DB_FILE, {});
      return send(res, 200, { keys: Object.keys(db).map((k) => ({ key: k, has_value: true })) });
    }
    if (pathname === '/api/db' && req.method === 'POST') {
      const body = await readBody(req);
      const key = (body.key || '').trim();
      if (!key || !/^[A-Za-z0-9_]+$/.test(key)) return send(res, 400, { error: 'Chave inválida' });
      const db = readJsonFile(DB_FILE, {});
      db[key] = String(body.value ?? '');
      writeJsonFile(DB_FILE, db);
      return send(res, 200, { ok: true, key });
    }

    if (pathname === '/api/keys' && req.method === 'GET') {
      const keys = readJsonFile(KEYS_FILE, {});
      return send(res, 200, { keys: PROVIDERS.map((p) => ({ provider: p, has_key: Boolean(keys[p] || keys[PROVIDER_IDS[p]]) })) });
    }
    if (pathname === '/api/keys' && req.method === 'POST') {
      const body = await readBody(req);
      const provider = body.provider || '';
      if (!PROVIDERS.includes(provider) && !Object.values(PROVIDER_IDS).includes(provider)) {
        return send(res, 400, { error: 'Provedor inválido' });
      }
      const keys = readJsonFile(KEYS_FILE, {});
      keys[provider] = String(body.key || '');
      writeJsonFile(KEYS_FILE, keys, 0o600);
      return send(res, 200, { ok: true, provider });
    }
    if (pathname === '/api/keys' && req.method === 'DELETE') {
      const provider = u.searchParams.get('provider') || '';
      const keys = readJsonFile(KEYS_FILE, {});
      delete keys[provider]; delete keys[PROVIDER_IDS[provider]];
      writeJsonFile(KEYS_FILE, keys, 0o600);
      return send(res, 200, { ok: true });
    }

    if (pathname === '/api/ai' && req.method === 'POST') {
      const body = await readBody(req);
      const prompt = (body.prompt || '').trim();
      if (!prompt) return send(res, 400, { error: 'Escreva um pedido' });
      const result = await callAI(body.provider || 'OpenRouter', prompt);
      if (result.error) return send(res, 200, result);
      return send(res, 200, { answer: result.answer });
    }

    // --- conexões GitHub / Stripe (persistentes em data/, chmod 600) ---
    if (pathname === '/api/connections' && req.method === 'GET') {
      const [github, stripe] = await Promise.all([githubStatus(), stripeStatus()]);
      return send(res, 200, { github, stripe });
    }
    if (pathname === '/api/github/status' && req.method === 'GET') {
      return send(res, 200, await githubStatus());
    }
    if (pathname === '/api/github/connect' && req.method === 'POST') {
      const body = await readBody(req);
      const token = (body.token || '').trim();
      if (!token) return send(res, 400, { error: 'Cole o token do GitHub' });
      try {
        const r = await fetch('https://api.github.com/user', { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'VPS-ANDROID', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(25000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, 400, { error: r.status === 401 ? 'Token inválido — verifique o token e o escopo repo' : 'GitHub: HTTP ' + r.status });
        writeJsonFile(GITHUB_FILE, { token, login: j.login, name: j.name || j.login }, 0o600);
        ghStatusCache = { at: Date.now(), data: { connected: true, login: j.login, name: j.name || j.login } };
        return send(res, 200, { connected: true, login: j.login, name: j.name || j.login });
      } catch (e) {
        return send(res, 400, { error: 'Falha ao falar com o GitHub: ' + e.message });
      }
    }
    if (pathname === '/api/github/disconnect' && req.method === 'POST') {
      try { fs.unlinkSync(GITHUB_FILE); } catch (e) {}
      ghStatusCache = { at: 0, data: null };
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/stripe/status' && req.method === 'GET') {
      return send(res, 200, await stripeStatus());
    }
    if (pathname === '/api/stripe/connect' && req.method === 'POST') {
      const body = await readBody(req);
      const key = (body.key || '').trim();
      if (!key.startsWith('sk_test_') && !key.startsWith('sk_live_')) {
        return send(res, 400, { error: 'Chave inválida — use uma Secret key sk_test_ (testes) ou sk_live_' });
      }
      try {
        const r = await fetch('https://api.stripe.com/v1/account', { headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64') }, signal: AbortSignal.timeout(25000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, 400, { error: (j.error && j.error.message) || ('Stripe: HTTP ' + r.status) });
        writeJsonFile(STRIPE_FILE, { key, livemode: !!j.livemode, name: j.display_name || j.id }, 0o600);
        stripeStatusCache = { at: Date.now(), data: { connected: true, name: j.display_name || j.id, livemode: !!j.livemode, currency: j.default_currency || null } };
        return send(res, 200, { connected: true, name: j.display_name || j.id, livemode: !!j.livemode, currency: j.default_currency || null, warning: j.livemode ? 'ATENÇÃO: chave LIVE — pagamentos reais!' : null });
      } catch (e) {
        return send(res, 400, { error: 'Falha ao falar com a Stripe: ' + e.message });
      }
    }
    if (pathname === '/api/stripe/disconnect' && req.method === 'POST') {
      try { fs.unlinkSync(STRIPE_FILE); } catch (e) {}
      stripeStatusCache = { at: 0, data: null };
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/stripe/checkout' && req.method === 'POST') {
      const body = await readBody(req);
      const key = getStripeKey();
      if (!key) return send(res, 400, { error: 'Stripe não conectada — conecte uma chave em Ajustes > Conexões' });
      const amount = Math.round(Number(body.amount));
      const currency = String(body.currency || 'brl').toLowerCase();
      const method = body.method === 'pix' ? 'pix' : body.method === 'boleto' ? 'boleto' : 'card';
      if (!amount || amount <= 0) return send(res, 400, { error: 'Valor inválido (em centavos)' });
      const params = new URLSearchParams({
        mode: 'payment',
        'payment_method_types[0]': method,
        'line_items[0][price_data][currency]': currency,
        'line_items[0][price_data][unit_amount]': String(amount),
        'line_items[0][price_data][product_data][name]': String(body.product || 'Produto MORAIS STORE'),
        'line_items[0][quantity]': '1',
        success_url: 'https://example.com/success?session_id={CHECKOUT_SESSION_ID}',
        cancel_url: 'https://example.com/cancelled',
      });
      try {
        const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          signal: AbortSignal.timeout(20000),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, 400, { error: (j.error && j.error.message) || ('Stripe: HTTP ' + r.status) });
        return send(res, 200, { url: j.url, id: j.id });
      } catch (e) {
        return send(res, 400, { error: 'Falha ao falar com a Stripe: ' + e.message });
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Rota não encontrada: ' + pathname }));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: e.message || 'Erro interno' });
  }
});

server.listen(PORT, () => {
  console.log('VPS server online em http://localhost:' + PORT);
});
