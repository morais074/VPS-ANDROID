'use strict';
/* Progresso REAL da atualização: % só de bytes/arquivos contados, etapas em
   ordem, total desconhecido fica no piso com contador de bytes, erro fecha
   em stage 'erro', apply concorrente = 409 com progress, endpoint admin. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert'); const zlib = require('zlib');
const update = require('../services/update');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };

function makeTarGz(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100); h.write('0000644\0', 100, 8);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    h.write('00000000000\0', 136, 12); h.write('        ', 148, 8);
    h.write('0', 156, 1); h.write('ustar\0', 257, 6);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    chunks.push(h, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}
// Padding pseudo-aleatório (gzip não comprime) p/ passar de 1024 bytes
// e render vários chunks de download.
let seed = 42;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
const PAD = Array.from({ length: 6000 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[rand() % 36]).join('');
const codeFiles = (marker) => ({
  'repo-x/server.js': `// ${marker}\n// ${PAD}\nconsole.log('${marker}');\n`,
  'repo-x/services/update.js': `// update ${marker}\nmodule.exports={};\n`,
  'repo-x/services/extra.js': `// extra ${marker}\nmodule.exports={};\n`,
  'repo-x/panel/index.html': `<html>${marker}</html>`,
  'repo-x/README.md': `# ${marker}\n`,
});
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'updprog-'));
  fs.mkdirSync(path.join(root, 'services'), { recursive: true });
  fs.mkdirSync(path.join(root, 'panel'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), '// VELHO\n');
  fs.writeFileSync(path.join(root, 'services', 'update.js'), '// VELHO\n');
  fs.writeFileSync(path.join(root, 'panel', 'index.html'), '<html>VELHO</html>');
  return root;
}
function splitChunks(buf, size) {
  const out = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out;
}
// fetch mock: 1ª chamada = check (json), 2ª = tarball em streaming.
// onRead(snapshot) roda a cada read() — enxerga o progresso do chunk anterior.
function mockFetch(tarball, { contentLength = true, onRead = null, chunkSize = 256 } = {}) {
  const chunks = splitChunks(tarball, chunkSize);
  return async (url) => {
    if (!String(url).includes('/tarball/')) {
      return { ok: true, status: 200, json: async () => ({ sha: 'd'.repeat(40) }) };
    }
    let i = 0;
    return {
      ok: true, status: 200,
      headers: { get: (k) => (contentLength && k === 'content-length' ? String(tarball.length) : null) },
      body: {
        getReader: () => ({
          read: async () => {
            if (onRead) onRead(update._test.getProgress());
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: new Uint8Array(chunks[i++]) };
          },
        }),
      },
    };
  };
}

(async () => {
  // 1) download streaming com content-length: % sobe pelos bytes reais
  update._test.resetProgress();
  const root1 = makeRoot();
  const tar1 = makeTarGz(codeFiles('NOVO1'));
  const snaps = [];
  const ctx1 = { ROOT: root1, fetchImpl: mockFetch(tar1, { onRead: (p) => snaps.push(p) }) };
  const r1 = await update._test.applyTarball(ctx1, 'tok');
  ok(r1.to === 'd'.repeat(40), 'applyTarball streaming aplica');
  const dl = snaps.filter((p) => p.stage === 'baixando' && p.bytesDownloaded > 0);
  ok(dl.length >= 2, 'progresso observado durante o download (' + dl.length + ' snapshots)');
  ok(dl.every((p, i) => i === 0 || p.bytesDownloaded > dl[i - 1].bytesDownloaded),
    'bytesDownloaded só cresce, chunk a chunk');
  ok(dl.every((p) => p.bytesTotal === tar1.length), 'bytesTotal = content-length real');
  ok(dl.every((p) => p.percent === Math.floor(70 * Math.min(p.bytesDownloaded / tar1.length, 1))),
    'percent do download = 70 * bytes/total (peso documentado), sem inventar');
  ok(dl.some((p, i) => i > 0 && p.percent > dl[0].percent), 'percent sobe conforme os bytes chegam');
  const p1 = update._test.getProgress();
  ok(p1.stage === 'aplicando' && p1.percent === 99 && p1.active === true,
    'sucesso para em aplicando/99 aguardando reinício da rota');
  ok(p1.bytesDownloaded === tar1.length && p1.filesDone === p1.filesTotal && p1.filesTotal > 0,
    'contadores finais reais (bytes e arquivos)');
  ok(p1.mode === 'tarball' && p1.startedAt && p1.updatedAt && p1.error === null, 'shape do progress completo');

  // 2) onProgress de applyFromTarball: etapas em ordem, contagens reais
  update._test.resetProgress();
  const root2 = makeRoot();
  const events = [];
  await update._test.applyFromTarball(root2, makeTarGz(codeFiles('NOVO2')), 'e'.repeat(40),
    (stage, done, total) => events.push({ stage, done, total }));
  const order = [...new Set(events.map((e) => e.stage))];
  ok(JSON.stringify(order) === JSON.stringify(['verificando', 'backup', 'aplicando']),
    'etapas em ordem: verificando -> backup -> aplicando');
  for (const stage of order) {
    const evs = events.filter((e) => e.stage === stage && e.total != null);
    ok(evs.length >= 2 && evs[evs.length - 1].done === evs[evs.length - 1].total,
      stage + ': done chega ao total real (' + evs[evs.length - 1].total + ' arquivos)');
    ok(evs.every((e, i) => i === 0 || e.done >= evs[i - 1].done), stage + ': done nunca anda para trás');
  }

  // 3) sem content-length: percent fica no piso (0), bytes andam
  update._test.resetProgress();
  const root3 = makeRoot();
  const tar3 = makeTarGz(codeFiles('NOVO3'));
  const snaps3 = [];
  const ctx3 = { ROOT: root3, fetchImpl: mockFetch(tar3, { contentLength: false, onRead: (p) => snaps3.push(p) }) };
  await update._test.applyTarball(ctx3, 'tok');
  const dl3 = snaps3.filter((p) => p.stage === 'baixando' && p.bytesDownloaded > 0);
  ok(dl3.length >= 2 && dl3.every((p) => p.percent === 0 && p.bytesTotal === null),
    'sem content-length: percent no piso da etapa, bytesTotal null (nada inventado)');
  ok(dl3[dl3.length - 1].bytesDownloaded > dl3[0].bytesDownloaded, 'contador de bytes anda mesmo sem total');
  ok(update._test.getProgress().bytesTotal === tar3.length, 'ao fim do download bytesTotal vira o total real recebido');

  // 4) fallback arrayBuffer (sem getReader): aplica e registra bytes no fim
  update._test.resetProgress();
  const root4 = makeRoot();
  const tar4 = makeTarGz(codeFiles('NOVO4'));
  const ctx4 = {
    ROOT: root4,
    fetchImpl: async (url) => (String(url).includes('/tarball/')
      ? { ok: true, status: 200, headers: { get: () => String(tar4.length) },
          arrayBuffer: async () => tar4.buffer.slice(tar4.byteOffset, tar4.byteOffset + tar4.length) }
      : { ok: true, status: 200, json: async () => ({ sha: 'f'.repeat(40) }) }),
  };
  await update._test.applyTarball(ctx4, 'tok');
  ok(update._test.getProgress().bytesDownloaded === tar4.length, 'fallback arrayBuffer registra bytes reais');
  ok(fs.readFileSync(path.join(root4, 'server.js'), 'utf8').includes('NOVO4'), 'fallback aplica o código');

  // 5) erro no download: stage erro, active false, sem revelar origem
  update._test.resetProgress();
  const root5 = makeRoot();
  const ctx5 = {
    ROOT: root5,
    fetchImpl: async (url) => (String(url).includes('/tarball/')
      ? { ok: false, status: 502 }
      : { ok: true, status: 200, json: async () => ({ sha: 'a'.repeat(40) }) }),
  };
  let threw = false;
  try { await update._test.applyTarball(ctx5, 'tok'); } catch (e) { threw = true; }
  const p5 = update._test.getProgress();
  ok(threw && p5.stage === 'erro' && p5.active === false && !!p5.error, 'falha fecha em stage erro');
  ok(!/github/i.test(p5.error + p5.stageLabel), 'erro/label sem revelar a origem (white-label)');

  // 6) modo git: percent/bytes null (sem % fake)
  update._test.resetProgress();
  update._test.beginProgress('git');
  update._test.setStage('baixando', { percent: null, bytesDownloaded: null, bytesTotal: null });
  const p6 = update._test.getProgress();
  ok(p6.mode === 'git' && p6.percent === null && p6.bytesDownloaded === null && p6.bytesTotal === null,
    'git: baixando com percent/bytes null');

  // 7) rotas: progress admin, status com progress, apply concorrente 409
  update._test.resetProgress();
  const root7 = makeRoot();
  const tar7 = makeTarGz(codeFiles('NOVO7'));
  let release; const gate = new Promise((res) => { release = res; });
  let firstChunkSent = false;
  const ctx7 = {
    ROOT: root7,
    getGithubToken: () => 'tok',
    requireAdmin: (u, res) => { if (u && u.admin) return true; ctx7.send(res, 403, { error: 'admin' }); return false; },
    send: (res, status, obj) => { res.status = status; res.body = obj; res.headersSent = true; },
    readBody: async () => ({ confirm: true }),
    audit: () => {},
    fetchImpl: async (url) => {
      if (!String(url).includes('/tarball/')) {
        return { ok: true, status: 200, json: async () => ({ sha: 'b'.repeat(40) }) };
      }
      const chunks = splitChunks(tar7, 512);
      let i = 0;
      return {
        ok: true, status: 200,
        headers: { get: (k) => (k === 'content-length' ? String(tar7.length) : null) },
        body: { getReader: () => ({ read: async () => {
          if (i === 1 && !firstChunkSent) { firstChunkSent = true; await gate; } // segura no meio
          if (i >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: new Uint8Array(chunks[i++]) };
        } }) },
      };
    },
  };
  const handler = update.createRoutes(ctx7);
  const call = async (method, pathname, user) => {
    const res = { headersSent: false };
    await handler({ method }, res, new URL('http://x' + pathname), user);
    return res;
  };
  const admin = { admin: true };
  ok((await call('GET', '/api/update/progress', null)).status === 401, 'progress sem login = 401');
  ok((await call('GET', '/api/update/progress', { admin: false })).status === 403, 'progress não-admin = 403');
  const idle = await call('GET', '/api/update/progress', admin);
  ok(idle.status === 200 && idle.body.active === false && idle.body.stage === null, 'progress idle responde shape');

  const applyPromise = call('POST', '/api/update/apply', admin);
  // espera o download começar e segurar no gate
  for (let i = 0; i < 200 && !firstChunkSent; i++) await new Promise((r) => setTimeout(r, 10));
  ok(firstChunkSent, 'download em andamento (gate)');
  const mid = await call('GET', '/api/update/progress', admin);
  ok(mid.body.active === true && mid.body.stage === 'baixando' && mid.body.bytesDownloaded === 512,
    'progress no meio: baixando com bytes reais (' + mid.body.bytesDownloaded + ')');
  ok(mid.body.percent === Math.floor(70 * 512 / tar7.length), 'percent no meio = bytes/total na faixa 0-70');
  const statusMid = await call('GET', '/api/update/status', admin);
  ok(statusMid.body.progress && statusMid.body.progress.stage === 'baixando', 'status inclui progress');
  const concurrent = await call('POST', '/api/update/apply', admin);
  ok(concurrent.status === 409 && concurrent.body.progress.stage === 'baixando',
    'apply concorrente = 409 com progress');
  release();
  const applied = await applyPromise;
  ok(applied.status === 200 && applied.body.ok === true, 'apply conclui após liberar o download');
  const done7 = await call('GET', '/api/update/progress', admin);
  ok(done7.body.stage === 'concluido' && done7.body.percent === 100 && done7.body.active === false,
    'sem requestRestart: concluido/100/inativo');
  ok(fs.readFileSync(path.join(root7, 'server.js'), 'utf8').includes('NOVO7'), 'código novo no lugar');

  console.log(`\n${n} PASS`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
