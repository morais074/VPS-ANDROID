// tests/own-infra.test.js — nosso túnel (link fixo) + nós de processamento.
// Prova local completa: relay -> cliente -> aplicativo com conta/login/plano,
// como o cliente na Bélgica acessando pelo link fixo. Sem internet externa.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const sec = require('../services/security');
const { createRelay, createOwnTunnel, pickRoute, validRoute } = require('../services/owntunnel');
const { createCluster } = require('../services/cluster');
const { createAds } = require('../services/ads');

let pass = 0;
function ok(name, cond) { assert(cond, name); pass++; console.log('PASS', name); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
async function req(port, pathname, opts = {}) {
  const r = await fetch('http://127.0.0.1:' + port + pathname, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, text, json, headers: r.headers };
}

async function main() {
  ok('rota por caminho escolhe a mais específica',
    pickRoute([validRoute({ host: '*', pathPrefix: '/', port: 1 }), validRoute({ host: '*', pathPrefix: '/quadro', port: 2 })], 'app.exemplo.com', '/quadro/app').port === 2);
  ok('rota inválida recusada', validRoute({ host: 'mal host', pathPrefix: '/', port: 80 }) === null);

  // ---- aplicativo falso com conta, login, sessão e plano (tipo Quadro) ----
  const users = new Map(); const sessions = new Map();
  const app = http.createServer(async (rq, rs) => {
    let data = ''; rq.on('data', (c) => { data += c; });
    rq.on('end', () => {
      const body = data ? JSON.parse(data) : {};
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(obj)); };
      if (rq.url === '/api/auth/signup' && rq.method === 'POST') {
        if (users.has(body.email)) return send(409, { error: 'conta existe' });
        users.set(body.email, { email: body.email, country: body.country, pass: sec.hashPassword(body.password), plan: 'free' });
        return send(201, { ok: true, plan: 'free', remote: rq.headers['x-morais-remote'] === '1', from: rq.headers['x-forwarded-for'] });
      }
      if (rq.url === '/api/auth/login' && rq.method === 'POST') {
        const u = users.get(body.email);
        if (!u || !sec.verifyPassword(body.password, u.pass)) return send(401, { error: 'inválido' });
        const token = sec.randomToken(); sessions.set(token, u.email);
        return send(200, { ok: true, token, plan: u.plan, country: u.country });
      }
      if (rq.url === '/api/me') {
        const email = sessions.get(String(rq.headers.authorization || '').replace('Bearer ', ''));
        if (!email) return send(401, { error: 'sem sessão' });
        const u = users.get(email);
        return send(200, { email: u.email, plan: u.plan, features: u.plan === 'free' ? ['manual'] : ['manual', 'ia'] });
      }
      if (rq.url === '/') { rs.writeHead(200, { 'Content-Type': 'text/html' }); return rs.end('<h1>Quadro</h1>'); }
      send(404, { error: 'não encontrado' });
    });
  });
  const appPort = await listen(app);

  // ---- relay + cliente do nosso túnel ----
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-own-infra-'));
  const dataDir = path.join(root, 'data'); const logsDir = path.join(root, 'logs');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(logsDir, { recursive: true });
  const token = 'token-de-teste-com-mais-de-24-caracteres';
  const relay = createRelay({ token, publicPort: 0, controlPort: 0, log: () => {} });
  const ports = await relay.listen();
  const audits = [];
  const ctx = {
    ROOT: root, DATA_DIR: dataDir, LOGS_DIR: logsDir, PORT: 18080, sec,
    send(res, code, obj, extra) { res.statusCode = code; res.headers = extra || {}; res.body = JSON.stringify(obj); res.ended = true; },
    async readBody(r) { return r.body || {}; },
    requireAdmin(user, res) { if (user && user.role === 'admin') return true; this.send(res, 403, { error: 'admin' }); return false; },
    audit(user, action, target, result, detail) { audits.push({ action, target, result, detail }); },
  };
  let currentPlan = { tier: 'master', name: 'Master', amount: 5000, status: 'active' };
  const own = createOwnTunnel({ ...ctx, getPlanState: () => currentPlan });
  const admin = { id: 1, username: 'dono', role: 'admin' };
  async function callOwn(method, pathname, body, user) {
    const res = { statusCode: null, headers: {}, body: '' };
    await own.handler({ method, body: body || {}, headers: {} }, res, new URL('http://localhost' + pathname), user || admin);
    return { res, json: JSON.parse(res.body || '{}') };
  }
  let r = await callOwn('GET', '/api/owntunnel/status', {}, { id: 2, role: 'user' });
  ok('status do nosso túnel exige admin', r.res.statusCode === 403);
  r = await callOwn('POST', '/api/owntunnel/config', {
    relayHost: '127.0.0.1', relayPort: ports.controlPort, relayTls: false, token,
    publicHost: 'app.morais.example', publicScheme: 'https',
    routes: [
      { name: 'Quadro', host: '*', pathPrefix: '/quadro', port: appPort, stripPrefix: true },
      { name: 'Painel', host: '*', pathPrefix: '/', port: appPort, stripPrefix: false },
    ],
  });
  ok('configuração salva', r.res.statusCode === 200 && r.json.status.publicUrl === 'https://app.morais.example');
  ok('status não vaza token', !JSON.stringify(r.json).includes(token));
  const cfgMode = (fs.statSync(path.join(dataDir, 'owntunnel.json')).mode & 0o777).toString(8);
  ok('owntunnel.json em modo 600', cfgMode === '600');
  r = await callOwn('POST', '/api/owntunnel/enable');
  ok('ligar nosso túnel aceito', r.res.statusCode === 200);
  await sleep(500);
  ok('cliente conectado no relay', own.status().connected && relay.status().clientConnected);

  // Cliente na Bélgica: cria conta, login, sessão e plano pelo link fixo.
  let pub = await req(ports.publicPort, '/quadro/api/auth/signup', {
    method: 'POST', headers: { Host: 'app.morais.example' },
    body: { email: 'cliente@belgica.example', password: 'senha123', country: 'BE' },
  });
  ok('cliente cria conta pelo link fixo', pub.status === 201 && pub.json.plan === 'free' && pub.json.remote === true);
  pub = await req(ports.publicPort, '/quadro/api/auth/login', {
    method: 'POST', headers: { Host: 'app.morais.example' },
    body: { email: 'cliente@belgica.example', password: 'senha123' },
  });
  ok('cliente faz login de qualquer lugar', pub.status === 200 && pub.json.country === 'BE' && Boolean(pub.json.token));
  const session = pub.json.token;
  pub = await req(ports.publicPort, '/quadro/api/me', { headers: { Host: 'app.morais.example', Authorization: 'Bearer ' + session } });
  ok('sessão + plano respeitados pelo túnel', pub.status === 200 && pub.json.plan === 'free' && pub.json.features.includes('manual'));
  pub = await req(ports.publicPort, '/quadro/api/me', { headers: { Host: 'app.morais.example' } });
  ok('sem sessão continua barrado', pub.status === 401);
  ok('prova HMAC do túnel verificável no painel', own.verifyProof({ headers: { 'x-morais-remote-proof': require('../services/owntunnel').remoteProof(token) } }));
  ok('prova falsa recusada', !own.verifyProof({ headers: { 'x-morais-remote-proof': 'forjada' } }));

  // Relay recusa cliente com token errado.
  const badOwn = createOwnTunnel({ ...ctx, DATA_DIR: path.join(root, 'data2') });
  fs.mkdirSync(path.join(root, 'data2'), { recursive: true });
  const res2 = { statusCode: null, body: '' };
  await badOwn.handler({ method: 'POST', body: { relayHost: '127.0.0.1', relayPort: ports.controlPort, relayTls: false, token: 'token-errado-com-mais-de-24-chars', routes: [{ name: 'X', host: '*', pathPrefix: '/', port: appPort }] }, headers: {} },
    res2, new URL('http://localhost/api/owntunnel/config'), admin);
  await badOwn.handler({ method: 'POST', body: {}, headers: {} }, res2, new URL('http://localhost/api/owntunnel/enable'), admin);
  await sleep(400);
  ok('relay recusa token errado', !badOwn.status().connected);
  badOwn.stopAll();

  // ---- nós de processamento ----
  const cluster = createCluster(ctx);
  async function callCluster(method, pathname, body, user, headers) {
    const res = { statusCode: null, headers: {}, body: '' };
    await cluster.handler({ method, body: body || {}, headers: headers || {} }, res, new URL('http://localhost' + pathname), user || admin);
    return { res, json: JSON.parse(res.body || '{}') };
  }
  r = await callCluster('POST', '/api/cluster/pair');
  ok('código de pareamento gerado com QR', r.res.statusCode === 200 && r.json.code.length === 8 && String(r.json.qrSvg).includes('<svg'));
  const code = r.json.code;
  r = await callCluster('POST', '/api/cluster/node/join', { code: 'ERRADO12', name: 'Invasor' }, null);
  ok('pareamento com código errado recusado', r.res.statusCode === 403);
  r = await callCluster('POST', '/api/cluster/node/join', {
    code, name: 'Tablet da sala',
    metrics: { cpuCores: 8, load1: 0.4, ramTotalMB: 8192, ramFreeMB: 4096, storageFreeMB: 64000, platform: 'android arm64' },
  }, null);
  ok('segundo aparelho entra na VPS', r.res.statusCode === 201 && Boolean(r.json.nodeToken));
  const nodeToken = r.json.nodeToken;
  r = await callCluster('POST', '/api/cluster/node/join', { code, name: 'Reuso' }, null);
  ok('código é de uso único', r.res.statusCode === 403);
  r = await callCluster('POST', '/api/cluster/jobs', { type: 'comando-livre', label: 'perigo' });
  ok('tipo de tarefa fora da lista recusado', r.res.statusCode === 400);
  r = await callCluster('POST', '/api/cluster/jobs', { type: 'hash', label: 'verificar backup', payload: { conteudo: 'dados-do-cliente' } });
  ok('tarefa entra na fila', r.res.statusCode === 201);
  const jobId = r.json.job.id;
  r = await callCluster('POST', '/api/cluster/node/claim', { metrics: { cpuCores: 8, ramFreeMB: 4000 } }, null, { 'x-node-token': 'errado' });
  ok('nó sem token válido não pega tarefa', r.res.statusCode === 401);
  r = await callCluster('POST', '/api/cluster/node/claim', { metrics: { cpuCores: 8, ramTotalMB: 8192, ramFreeMB: 4000, storageFreeMB: 63000 } }, null, { 'x-node-token': nodeToken });
  ok('segundo aparelho pega a tarefa', r.json.job && r.json.job.id === jobId);
  const crypto = require('crypto');
  const expected = crypto.createHash('sha256').update('dados-do-cliente').digest('hex');
  r = await callCluster('POST', '/api/cluster/node/jobs/' + jobId + '/complete',
    { ok: true, result: { sha256: expected } }, null, { 'x-node-token': nodeToken });
  ok('tarefa concluída pelo segundo aparelho', r.res.statusCode === 200);
  r = await callCluster('GET', '/api/cluster/status');
  ok('painel mostra aparelho online + totais',
    r.json.totals.online === 1 && r.json.totals.cpuCores === 8 && r.json.jobs[0].status === 'done');
  ok('status do cluster não vaza token/hash', !JSON.stringify(r.json).includes(nodeToken) && !JSON.stringify(r.json).includes('tokenHash'));
  const clusterMode = (fs.statSync(path.join(dataDir, 'cluster.json')).mode & 0o777).toString(8);
  ok('cluster.json em modo 600', clusterMode === '600');

  // ---- gating por plano: fixo só no Master; resto expira ----
  currentPlan = { tier: 'pro', name: 'Pro', amount: 2000, status: 'active' };
  pub = await req(ports.publicPort, '/quadro/api/me', { headers: { Host: 'app.morais.example', Authorization: 'Bearer ' + session } });
  ok('plano Pro sem link temporário cai na página de upgrade', pub.status === 402 && pub.text.includes('link fixo permanente'));
  r = await callOwn('POST', '/api/owntunnel/temp-link/regenerate');
  ok('gera link temporário no Pro', r.res.statusCode === 200 && r.json.status.tempLink && r.json.status.tempLink.secondsLeft > 0);
  ok('contagem regressiva aparece no status', r.json.status.tempLink.expiresAt && r.json.status.plan.fixedLink === false);
  const tempUrl = new URL(r.json.status.tempLink.url);
  pub = await req(ports.publicPort, tempUrl.pathname + 'quadro/api/me', { headers: { Host: 'app.morais.example', Authorization: 'Bearer ' + session } });
  ok('link temporário válido acessa o app', pub.status === 200 && pub.json.plan === 'free');
  r = await callOwn('POST', '/api/owntunnel/temp-link/regenerate');
  ok('regenerar dentro do cooldown é barrado', r.res.statusCode === 429);
  // expira na marra editando a config (simula o tempo passar)
  const cfgPath = path.join(dataDir, 'owntunnel.json');
  const cfgNow = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfgNow.tempLink.expiresAt = Date.now() - 1000;
  fs.writeFileSync(cfgPath, JSON.stringify(cfgNow));
  pub = await req(ports.publicPort, tempUrl.pathname + 'quadro/api/me', { headers: { Host: 'app.morais.example', Authorization: 'Bearer ' + session } });
  ok('link expirado para de funcionar com página de upgrade', pub.status === 402 && pub.text.includes('Este link expirou'));
  r = await callOwn('POST', '/api/owntunnel/temp-link/regenerate');
  ok('depois de expirar pode gerar outro', r.res.statusCode === 200 && r.json.status.tempLink.secondsLeft > 0);
  currentPlan = { tier: 'master', name: 'Master', amount: 5000, status: 'active' };
  pub = await req(ports.publicPort, '/quadro/api/me', { headers: { Host: 'app.morais.example', Authorization: 'Bearer ' + session } });
  ok('Master usa o link fixo direto, sem token', pub.status === 200);
  r = await callOwn('POST', '/api/owntunnel/temp-link/regenerate');
  ok('Master não gera link temporário', r.res.statusCode === 400);

  // ---- anúncios: +20 min empilhável, tier-1, teto, SSV ----
  currentPlan = { tier: 'pro', name: 'Pro', amount: 2000, status: 'active' };
  const ads = createAds({ ...ctx, extendTempLink: (m) => own.extendTempLink(m) });
  async function callAds(method, pathname, body, user, headers) {
    const res = { statusCode: null, headers: {}, body: '' };
    await ads.handler({ method, body: body || {}, headers: headers || {}, socket: { remoteAddress: '203.0.113.9' } }, res, new URL('http://localhost' + pathname), user === undefined ? admin : user);
    return { res, json: JSON.parse(res.body || '{}') };
  }
  r = await callAds('GET', '/api/ads/config');
  ok('painel central lista os 5 apps em modo teste', r.json.config.testMode === true && Object.keys(r.json.config.apps).length === 5 && r.json.config.apps['vps-link'].rewardMinutes === 20);
  r = await callAds('POST', '/api/ads/claim', { app: 'vps-link', country: 'BE' }, null);
  ok('anúncio dá +20 min no link (teste rotulado)', r.res.statusCode === 200 && r.json.credit.minutes === 20 && r.json.link && r.json.link.secondsLeft >= 19 * 60);
  const left1 = r.json.link.secondsLeft;
  r = await callAds('POST', '/api/ads/claim', { app: 'vps-link', country: 'BE' }, null);
  ok('+20 empilha sobre +20', r.json.link.secondsLeft >= left1 + 19 * 60);
  r = await callAds('POST', '/api/ads/claim', { app: 'vps-link', country: 'BR' }, null);
  ok('país fora do tier-1 não recebe anúncio caro', r.res.statusCode === 403);
  r = await callAds('POST', '/api/ads/config', { apps: { quadro: { dailyCap: 1 } } });
  r = await callAds('POST', '/api/ads/app-token', { app: 'quadro' });
  const appToken = r.json.token;
  r = await callAds('GET', '/api/ads/config/quadro', {}, null, { 'x-app': 'quadro', 'x-app-token': appToken });
  ok('app lê config central com token próprio', r.res.statusCode === 200 && r.json.rewardMinutes === 20 && r.json.tier1Only === true);
  r = await callAds('POST', '/api/ads/claim', { app: 'quadro', userKey: 'u1', country: 'GB' }, null, { 'x-app': 'quadro', 'x-app-token': appToken });
  ok('crédito no Quadro via config central', r.res.statusCode === 200);
  r = await callAds('POST', '/api/ads/claim', { app: 'quadro', userKey: 'u1', country: 'GB' }, null, { 'x-app': 'quadro', 'x-app-token': appToken });
  ok('teto diário barra', r.res.statusCode === 429);
  r = await callAds('GET', '/api/ads/stats');
  ok('estatísticas honestas: receita zero em teste', r.json.totalViews >= 3 && Object.keys(r.json.revenue).length === 0);
  // live: claim direto barrado, SSV assinado credita, replay barrado
  await callAds('POST', '/api/ads/config', { testMode: false, network: { ssvSecret: 'segredo-ssv-de-teste' } });
  r = await callAds('POST', '/api/ads/claim', { app: 'vps-link', country: 'BE' }, null);
  ok('modo live barra crédito sem SSV', r.res.statusCode === 403);
  const crypto2 = require('crypto');
  const ssvHash = crypto2.createHash('sha256').update('segredo-ssv-de-teste').digest('hex');
  const payload = ['vps-link', '203.0.113.9', 'tx-1', 'BE', '0.02', 'EUR'].join('|');
  const sig = crypto2.createHmac('sha256', ssvHash).update(payload).digest('hex');
  r = await callAds('GET', '/api/ads/ssv?app=vps-link&user_key=203.0.113.9&transaction_id=tx-1&country=BE&revenue=0.02&currency=EUR&signature=' + sig, {}, null);
  ok('SSV assinado credita +20 e registra receita da rede', r.res.statusCode === 200 && r.json.credit.revenue === 0.02);
  r = await callAds('GET', '/api/ads/ssv?app=vps-link&user_key=203.0.113.9&transaction_id=tx-1&country=BE&revenue=0.02&currency=EUR&signature=' + sig, {}, null);
  ok('SSV repetido (replay) barrado', r.res.statusCode === 409);
  const adsMode = (fs.statSync(path.join(dataDir, 'ads.json')).mode & 0o777).toString(8);
  ok('ads.json em modo 600', adsMode === '600');


  own.stopAll();
  await relay.close();
  await new Promise((res) => app.close(res));
  console.log('\nown-infra: ' + pass + ' PASS');
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
