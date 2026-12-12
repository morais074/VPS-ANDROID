// services/cluster.js — vários aparelhos trabalhando juntos (nós de processamento).
//
// O tablet central orquestra; outros aparelhos (celular velho, PC, outro
// tablet) entram com código de pareamento/QR e executam TAREFAS da fila:
// render, hash/verificação de backup, tarefas de bot, etc. Cada aparelho
// reporta CPU, RAM e armazenamento; o painel mostra quem está online e o que
// cada um está fazendo.
//
// Verdade simples: isto divide TAREFAS entre aparelhos. Não existe "somar a
// RAM" de vários aparelhos num programa só — cada tarefa roda inteira num
// aparelho, usando a CPU/RAM/disco dele. É assim que nuvem de verdade escala
// também: mais máquinas = mais tarefas ao mesmo tempo.
//
// Segurança: código de pareamento curto expira em 10 min e é guardado como
// hash; cada nó ganha token próprio (hash guardado); tarefas são de uma lista
// fechada de tipos — nó nunca recebe comando livre do painel.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { qrSvg } = require('./qrcode');

const JOB_TYPES = ['hash', 'render', 'backup-verify', 'bot-task', 'system-info'];
const PAIR_TTL_MS = 10 * 60 * 1000;
const NODE_ONLINE_MS = 45 * 1000;

function sha256(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || '')); const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

const joinAttempts = new Map(); // ip -> [timestamps de falha]
function createCluster(ctx) {
  const file = path.join(ctx.DATA_DIR, 'cluster.json');
  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { nodes: raw.nodes || {}, jobs: raw.jobs || [], pair: raw.pair || null };
    } catch (e) { return { nodes: {}, jobs: [], pair: null }; }
  }
  function save(state) {
    fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
    require('./atomicjson').writeJsonAtomic(file, state, 0o600);
  }

  // Métricas do nó: só campos conhecidos e numéricos (nada de objeto gigante
  // gravado no cluster.json a cada heartbeat).
  function cleanMetrics(m) {
    if (!m || typeof m !== 'object') return {};
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    return {
      cpuCores: num(m.cpuCores), load1: num(m.load1),
      ramTotalMB: num(m.ramTotalMB), ramFreeMB: num(m.ramFreeMB),
      storageFreeMB: num(m.storageFreeMB),
      platform: typeof m.platform === 'string' ? m.platform.slice(0, 40) : null,
    };
  }
  function publicNode(n) {
    const online = Date.now() - (n.lastSeen || 0) < NODE_ONLINE_MS;
    return {
      id: n.id, name: n.name, online, lastSeen: n.lastSeen ? new Date(n.lastSeen).toISOString() : null,
      cpuCores: n.metrics?.cpuCores ?? null, load1: n.metrics?.load1 ?? null,
      ramTotalMB: n.metrics?.ramTotalMB ?? null, ramFreeMB: n.metrics?.ramFreeMB ?? null,
      storageFreeMB: n.metrics?.storageFreeMB ?? null, platform: n.metrics?.platform || null,
      jobsDone: n.jobsDone || 0, currentJob: n.currentJob || null,
    };
  }
  function status() {
    const state = load();
    const nodes = Object.values(state.nodes).map(publicNode);
    const jobs = state.jobs.slice(-30).reverse().map((j) => ({
      id: j.id, type: j.type, label: j.label, status: j.status, nodeId: j.nodeId || null,
      createdAt: new Date(j.createdAt).toISOString(),
      finishedAt: j.finishedAt ? new Date(j.finishedAt).toISOString() : null,
      result: j.result || null, error: j.error || null,
    }));
    const online = nodes.filter((n) => n.online);
    return {
      nodes, jobs, jobTypes: JOB_TYPES,
      totals: {
        devices: nodes.length, online: online.length,
        cpuCores: online.reduce((s, n) => s + (n.cpuCores || 0), 0),
        ramFreeMB: online.reduce((s, n) => s + (n.ramFreeMB || 0), 0),
        storageFreeMB: online.reduce((s, n) => s + (n.storageFreeMB || 0), 0),
        queued: state.jobs.filter((j) => j.status === 'queued').length,
        running: state.jobs.filter((j) => j.status === 'running').length,
      },
      explanation: 'Cada aparelho executa tarefas inteiras com a própria CPU, RAM e disco. Mais aparelhos = mais tarefas ao mesmo tempo. Não é soma de RAM num programa só.',
    };
  }
  function authNode(req) {
    const token = String(req.headers['x-node-token'] || '');
    if (!token) return null;
    const state = load();
    const hash = sha256(token);
    for (const n of Object.values(state.nodes)) {
      if (timingSafeEqualStr(n.tokenHash, hash)) return { state, node: n };
    }
    return null;
  }

  async function handler(req, res, url, authUser) {
    const p = url.pathname;
    if (!p.startsWith('/api/cluster/')) return false;

    // ---- rotas do nó (token próprio, sem sessão do painel) ----
    if (p === '/api/cluster/node/join' && req.method === 'POST') {
      const joinIp = String((req.socket && req.socket.remoteAddress) || 'unknown');
      const recentJoins = (joinAttempts.get(joinIp) || []).filter((t) => Date.now() - t < 15 * 60 * 1000);
      if (recentJoins.length >= 5) {
        ctx.audit(null, 'cluster_join', null, 'denied', 'muitas tentativas de pareamento');
        ctx.send(res, 429, { error: 'Muitas tentativas. Tente novamente em 15 minutos.' });
        return true;
      }
      const body = await ctx.readBody(req);
      const state = load();
      const code = String(body.code || '').trim().toUpperCase();
      if (!state.pair || state.pair.expiresAt < Date.now() || !timingSafeEqualStr(state.pair.codeHash, sha256(code))) {
        recentJoins.push(Date.now()); joinAttempts.set(joinIp, recentJoins);
        ctx.audit(null, 'cluster_join', null, 'denied', 'código inválido/expirado');
        ctx.send(res, 403, { error: 'Código de pareamento inválido ou expirado. Gere outro no painel.' });
        return true;
      }
      const name = String(body.name || 'Aparelho').trim().slice(0, 60) || 'Aparelho';
      const id = 'node_' + crypto.randomBytes(6).toString('hex');
      const token = crypto.randomBytes(32).toString('hex');
      state.nodes[id] = { id, name, tokenHash: sha256(token), createdAt: Date.now(), lastSeen: Date.now(), metrics: cleanMetrics(body.metrics), jobsDone: 0, currentJob: null };
      state.pair = null; // código de uso único
      joinAttempts.delete(joinIp);
      save(state);
      ctx.audit(null, 'cluster_join', name, 'ok', 'nó ' + id);
      ctx.send(res, 201, { ok: true, nodeId: id, nodeToken: token });
      return true;
    }
    if (p.startsWith('/api/cluster/node/')) {
      const auth = authNode(req);
      if (!auth) { ctx.send(res, 401, { error: 'token de nó inválido' }); return true; }
      const { state, node } = auth;
      if (p === '/api/cluster/node/heartbeat' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        node.lastSeen = Date.now();
        if (body.metrics && typeof body.metrics === 'object') node.metrics = cleanMetrics(body.metrics);
        save(state);
        ctx.send(res, 200, { ok: true });
        return true;
      }
      if (p === '/api/cluster/node/claim' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        node.lastSeen = Date.now();
        if (body.metrics) node.metrics = cleanMetrics(body.metrics);
        // Tarefa travada num nó que sumiu volta pra fila depois de 5 min.
        for (const j of state.jobs) {
          if (j.status === 'running' && Date.now() - (j.claimedAt || 0) > 5 * 60 * 1000) {
            j.status = 'queued'; j.nodeId = null;
            const owner = state.nodes[j.nodeId];
            if (owner) owner.currentJob = null;
          }
        }
        const job = state.jobs.find((j) => j.status === 'queued');
        if (!job) { save(state); ctx.send(res, 200, { job: null }); return true; }
        job.status = 'running'; job.nodeId = node.id; job.claimedAt = Date.now();
        node.currentJob = job.id;
        save(state);
        ctx.send(res, 200, { job: { id: job.id, type: job.type, label: job.label, payload: job.payload } });
        return true;
      }
      const doneMatch = p.match(/^\/api\/cluster\/node\/jobs\/([^/]+)\/complete$/);
      if (doneMatch && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const job = state.jobs.find((j) => j.id === doneMatch[1]);
        if (!job || job.nodeId !== node.id) { ctx.send(res, 404, { error: 'tarefa não encontrada para este nó' }); return true; }
        job.status = body.ok === false ? 'failed' : 'done';
        job.finishedAt = Date.now();
        job.result = body.result != null ? String(JSON.stringify(body.result)).slice(0, 2000) : null;
        job.error = body.error ? String(body.error).slice(0, 500) : null;
        node.currentJob = null;
        node.lastSeen = Date.now();
        if (job.status === 'done') node.jobsDone = (node.jobsDone || 0) + 1;
        save(state);
        ctx.audit(null, 'cluster_job', job.type, job.status === 'done' ? 'ok' : 'fail', 'nó ' + node.name);
        ctx.send(res, 200, { ok: true });
        return true;
      }
      ctx.send(res, 404, { error: 'Rota de nó não encontrada' });
      return true;
    }

    // ---- rotas do painel (admin) ----
    if (!ctx.requireAdmin(authUser, res, p)) return true;
    if (p === '/api/cluster/status' && req.method === 'GET') { ctx.send(res, 200, status()); return true; }
    if (p === '/api/cluster/pair' && req.method === 'POST') {
      const state = load();
      const code = crypto.randomBytes(4).toString('hex').toUpperCase(); // 8 caracteres
      state.pair = { codeHash: sha256(code), expiresAt: Date.now() + PAIR_TTL_MS };
      save(state);
      ctx.audit(authUser, 'cluster_pair', null, 'ok', 'código gerado (10 min)');
      let qr = null;
      try { qr = qrSvg('MORAIS-NODE:' + code); } catch (e) {}
      ctx.send(res, 200, { ok: true, code, expiresInSec: PAIR_TTL_MS / 1000, qrSvg: qr,
        instructions: 'No outro aparelho, rode: node scripts/worker-node.js --central http://IP-DESTE-APARELHO:8080 --code ' + code + ' --name "Nome do aparelho"' });
      return true;
    }
    if (p === '/api/cluster/jobs' && req.method === 'POST') {
      const body = await ctx.readBody(req);
      const type = String(body.type || '');
      if (!JOB_TYPES.includes(type)) { ctx.send(res, 400, { error: 'Tipo de tarefa inválido. Tipos: ' + JOB_TYPES.join(', ') }); return true; }
      const state = load();
      const job = {
        id: 'job_' + crypto.randomBytes(6).toString('hex'), type,
        label: String(body.label || type).slice(0, 120),
        payload: body.payload != null ? JSON.parse(JSON.stringify(body.payload).slice(0, 20000)) : null,
        status: 'queued', nodeId: null, createdAt: Date.now(),
      };
      state.jobs.push(job);
      if (state.jobs.length > 200) state.jobs = state.jobs.slice(-200);
      save(state);
      ctx.audit(authUser, 'cluster_job_create', type, 'ok', job.label);
      ctx.send(res, 201, { ok: true, job: { id: job.id, type: job.type, status: job.status } });
      return true;
    }
    const delMatch = p.match(/^\/api\/cluster\/nodes\/([^/]+)$/);
    if (delMatch && req.method === 'DELETE') {
      const state = load();
      const node = state.nodes[delMatch[1]];
      if (!node) { ctx.send(res, 404, { error: 'nó não encontrado' }); return true; }
      delete state.nodes[delMatch[1]];
      save(state);
      ctx.audit(authUser, 'cluster_node_remove', node.name, 'ok');
      ctx.send(res, 200, { ok: true });
      return true;
    }
    ctx.send(res, 404, { error: 'Rota não encontrada: ' + p });
    return true;
  }

  return { handler, status, JOB_TYPES };
}

module.exports = { createCluster, JOB_TYPES };
