#!/usr/bin/env node
// scripts/worker-node.js — transforma este aparelho num nó de processamento.
// Ele entra na VPS central com código de pareamento e executa tarefas da fila
// usando a CPU/RAM/disco DESTE aparelho.
//
// Uso (primeira vez):
//   node scripts/worker-node.js --central http://192.168.0.10:8080 --code ABCD1234 --name "Celular velho"
// Depois ele guarda o token em ~/.morais-node.json e é só rodar sem --code.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const stateFile = path.join(os.homedir(), '.morais-node.json');
let state = {};
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) {}
const central = (args.central || state.central || '').replace(/\/$/, '');
if (!central) { console.error('Informe --central http://IP-DA-VPS:8080'); process.exit(1); }

function metrics() {
  let storageFreeMB = null;
  try {
    const st = fs.statfsSync(os.homedir());
    storageFreeMB = Math.round((st.bavail * st.bsize) / (1024 * 1024));
  } catch (e) {}
  return {
    cpuCores: os.cpus().length,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
    ramTotalMB: Math.round(os.totalmem() / (1024 * 1024)),
    ramFreeMB: Math.round(os.freemem() / (1024 * 1024)),
    storageFreeMB,
    platform: os.platform() + ' ' + os.arch(),
  };
}
async function api(pathname, body, token) {
  const r = await fetch(central + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-node-token': token } : {}) },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

// Tarefas de lista fechada — nunca comando livre vindo da rede.
const handlers = {
  async hash(payload) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload || '');
    return { sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: Buffer.byteLength(data) };
  },
  async 'system-info'() { return metrics(); },
  async 'backup-verify'(payload) {
    // payload: {sha256Esperado, conteudo} ou {arquivo} dentro da pasta do nó.
    if (payload && payload.arquivo) {
      const file = path.resolve(os.homedir(), String(payload.arquivo));
      if (!file.startsWith(os.homedir())) throw new Error('arquivo fora da pasta permitida');
      const data = fs.readFileSync(file);
      const sha = crypto.createHash('sha256').update(data).digest('hex');
      return { arquivo: payload.arquivo, sha256: sha, ok: !payload.sha256Esperado || payload.sha256Esperado === sha };
    }
    const r = await handlers.hash(payload && payload.conteudo);
    return { ...r, ok: !payload?.sha256Esperado || payload.sha256Esperado === r.sha256 };
  },
  async render(payload) {
    // Render de verdade usa o ffmpeg deste aparelho quando existe; sem ele,
    // erro honesto (nada de fingir que renderizou).
    const input = payload && payload.entrada ? path.resolve(os.homedir(), String(payload.entrada)) : null;
    if (!input || !input.startsWith(os.homedir()) || !fs.existsSync(input)) {
      throw new Error('render: arquivo de entrada não encontrado na pasta do nó');
    }
    const output = input.replace(/\.[^.]+$/, '') + '-render.mp4';
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', output],
        { timeout: 30 * 60 * 1000 }, (err) => (err ? reject(new Error('ffmpeg: ' + err.message)) : resolve()));
    });
    return { saida: path.basename(output), bytes: fs.statSync(output).size };
  },
  async 'bot-task'(payload) {
    // Tarefa leve de bot: espera/processa lote de itens e devolve contagem+hash.
    const items = Array.isArray(payload?.itens) ? payload.itens : [];
    const wait = Math.min(60000, Number(payload?.esperaMs || 0));
    if (wait) await new Promise((r) => setTimeout(r, wait));
    return { processados: items.length, sha256: crypto.createHash('sha256').update(JSON.stringify(items)).digest('hex') };
  },
};

async function main() {
  if (!state.nodeToken || args.code) {
    if (!args.code) { console.error('Primeira vez precisa de --code (gere no painel: Ajustes > Dispositivos).'); process.exit(1); }
    const joined = await api('/api/cluster/node/join', { code: args.code, name: args.name || os.hostname(), metrics: metrics() });
    state = { central, nodeId: joined.nodeId, nodeToken: joined.nodeToken, name: args.name || os.hostname() };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    try { fs.chmodSync(stateFile, 0o600); } catch (e) {}
    console.log('Aparelho conectado à VPS central como "' + state.name + '".');
  }
  console.log('Nó trabalhando. Ctrl+C para parar.');
  for (;;) {
    try {
      const { job } = await api('/api/cluster/node/claim', { metrics: metrics() }, state.nodeToken);
      if (!job) { await new Promise((r) => setTimeout(r, 5000)); continue; }
      console.log('Tarefa:', job.type, job.label);
      try {
        const handler = handlers[job.type];
        if (!handler) throw new Error('tipo de tarefa desconhecido: ' + job.type);
        const result = await handler(job.payload);
        await api('/api/cluster/node/jobs/' + job.id + '/complete', { ok: true, result }, state.nodeToken);
        console.log('Tarefa concluída.');
      } catch (e) {
        await api('/api/cluster/node/jobs/' + job.id + '/complete', { ok: false, error: e.message }, state.nodeToken).catch(() => {});
        console.log('Tarefa falhou:', e.message);
      }
    } catch (e) {
      console.log('Sem contato com a central (' + e.message + ') — tentando de novo em 10s.');
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
}
main();
