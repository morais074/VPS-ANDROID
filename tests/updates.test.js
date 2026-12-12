'use strict';
/* Central de Atualizações (OTA): manifesto assinado, rollout, force,
   registro/check com GitHub mockado (fetch injetado), auth admin e
   manifesto público sem segredos. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert'); const crypto = require('crypto');
const { createUpdates, verifyManifest, manifestHashOf, rolloutBucket } = require('../services/updates');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
let last = null;
const audits = [];
const SHA_NEW = 'a'.repeat(40);
const SHA_OLD = 'b'.repeat(40);
let githubMode = 'ok'; // ok | 404 | ratelimit | offline
const seenAuth = [];
function mockFetch(url, init) {
  seenAuth.push((init && init.headers && init.headers.Authorization) || null);
  if (githubMode === 'offline') return Promise.reject(new Error('getaddrinfo ENOTFOUND api.github.com'));
  const resp = (status, body, headers) => Promise.resolve({
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (headers || {})[k.toLowerCase()] || null },
    json: async () => body,
  });
  if (githubMode === '404') return resp(404, { message: 'Not Found' });
  if (githubMode === 'ratelimit') return resp(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
  const commit = (sha, message, date) => ({ sha, commit: { message, author: { date }, committer: { date } } });
  if (/\/commits\/main$/.test(url)) return resp(200, commit(SHA_NEW, 'feat: tela nova\n\ndetalhes', '2026-12-11T20:00:00Z'));
  if (/\/commits\?/.test(url)) return resp(200, [
    commit(SHA_NEW, 'feat: tela nova', '2026-12-11T20:00:00Z'),
    commit(SHA_OLD, 'fix: ajuste', '2026-12-10T20:00:00Z'),
  ]);
  return resp(404, { message: 'Not Found' });
}
const ctx = {
  send: (res, code, obj) => { last = { code, obj }; },
  readBody: async (req) => req._body || {},
  requireAdmin: (u, res) => { if (u && u.role === 'admin') return true; last = { code: 403, obj: { error: 'acesso negado pela política' } }; return false; },
  audit: (user, action, target, result, detail) => audits.push({ action, target, result, detail }),
  DATA_DIR: dir,
  getGithubToken: () => 'TOKEN-SECRETO-NAO-ECOAR',
};
const svc = createUpdates(ctx, { fetchImpl: mockFetch, pollMs: 15 * 60 * 1000 });
const admin = { id: 1, username: 'dono', role: 'admin' };
const user = { id: 2, username: 'comum', role: 'user' };
const req = (method, body) => ({ method, headers: {}, _body: body });
const call = (method, url, body, authUser) => svc.handler(req(method, body), {}, new URL('http://x' + url), authUser);

(async () => {
  let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };

  // defaults registrados (otimizador sem repo confirmado -> vazio editável)
  const apps0 = svc.listApps().apps;
  ok(apps0.length === 5 && apps0.find((a) => a.id === 'quadro').channelConfigured === true, 'apps padrão registrados');
  ok(apps0.find((a) => a.id === 'otimizador').channelConfigured === false, 'otimizador sem canal configurado');
  ok(apps0.find((a) => a.id === 'bot').channelConfigured === true, 'bot registrado');
  ok((fs.statSync(path.join(dir, 'updates.json')).mode & 0o777) === 0o600, 'updates.json em modo 600');
  ok((fs.statSync(path.join(dir, 'updates-signing-key.json')).mode & 0o777) === 0o600, 'chave de assinatura em modo 600');
  ok(!fs.readFileSync(path.join(dir, 'updates.json'), 'utf8').includes('TOKEN-SECRETO'), 'token nunca guardado no updates.json');

  // manifesto público: forma, hash canônico e assinatura verificável
  await call('GET', '/api/updates/manifest?app=quadro&current=' + SHA_OLD + '&device=dev1', null, null);
  ok(last.code === 200 && last.obj.ok === true, 'manifesto público sem login');
  const m0 = last.obj;
  for (const k of ['appId', 'name', 'latestVersion', 'latestCommit', 'currentVersion',
    'updateAvailable', 'force', 'rolloutPercent', 'changelog', 'downloadUrl', 'sha256',
    'publishedAt', 'checkedAt', 'manifestHash', 'signature', 'publicKey']) {
    assert(k in m0, 'campo ausente: ' + k);
  }
  ok(true, 'manifesto tem todos os campos do contrato');
  ok(manifestHashOf(m0) === m0.manifestHash, 'manifestHash = sha256 do JSON canônico sem hash/assinatura/chave');
  ok(verifyManifest(m0), 'assinatura Ed25519 verifica com a publicKey do manifesto');
  ok(!verifyManifest({ ...m0, force: true }), 'manifesto adulterado não verifica');
  ok(typeof m0.latestVersion === 'string' && typeof m0.latestCommit === 'string' && typeof m0.currentVersion === 'string',
    'versões/commit do manifesto são strings (vazio = ainda não verificado)');
  const pub = crypto.createPublicKey({ key: Buffer.from(m0.publicKey, 'base64'), format: 'der', type: 'spki' });
  ok(crypto.verify(null, Buffer.from(m0.manifestHash), pub, Buffer.from(m0.signature, 'base64')),
    'publicKey é SPKI DER base64 e signature é base64 sobre o manifestHash');
  ok(!JSON.stringify(m0).includes('TOKEN-SECRETO') && !JSON.stringify(m0).includes('privateKey'),
    'manifesto público sem segredos');
  await call('GET', '/api/updates/manifest?app=inexistente', null, null);
  ok(last.code === 404, 'manifesto de app desconhecido = 404');
  await call('GET', '/api/updates/manifest', null, null);
  ok(last.code === 400, 'manifesto sem ?app= = 400');

  // admin exige auth + papel admin
  await call('GET', '/api/updates/apps', null, null);
  ok(last.code === 401, 'GET apps sem login = 401');
  await call('GET', '/api/updates/apps', null, user);
  ok(last.code === 403, 'GET apps como usuário comum = 403');
  await call('POST', '/api/updates/check', {}, null);
  ok(last.code === 401, 'POST check sem login = 401');
  await call('POST', '/api/updates/publish', { appId: 'quadro' }, user);
  ok(last.code === 403, 'POST publish como usuário comum = 403');
  await call('GET', '/api/updates/history', null, null);
  ok(last.code === 401, 'GET history sem login = 401');

  // registro/validação
  await call('POST', '/api/updates/apps', { id: 'quadro', currentVersion: SHA_OLD, rolloutPercent: 100 }, admin);
  ok(last.code === 200 && last.obj.app.currentVersion === SHA_OLD, 'registrar/atualizar app');
  await call('POST', '/api/updates/apps', { id: 'quadro', repo: 'sem-barra' }, admin);
  ok(last.code === 400, 'repo inválido recusado');
  await call('POST', '/api/updates/apps', { id: 'quadro', sha256: 'xyz' }, admin);
  ok(last.code === 400, 'sha256 inválido recusado');
  await call('POST', '/api/updates/apps', { id: 'quadro', downloadUrl: 'http://inseguro.example/app.zip' }, admin);
  ok(last.code === 400, 'downloadUrl http recusada (só https)');

  // check com GitHub mockado: publica automaticamente e monta changelog
  await call('POST', '/api/updates/check', { appId: 'quadro' }, admin);
  ok(last.code === 200 && last.obj.results[0].ok && last.obj.results[0].latestCommit === SHA_NEW, 'check lê o commit da branch no GitHub');
  ok(seenAuth.some((a) => a === 'Bearer TOKEN-SECRETO-NAO-ECOAR'), 'token do painel usado na chamada ao GitHub');
  ok(!JSON.stringify(last.obj).includes('TOKEN-SECRETO'), 'token nunca ecoado na resposta do check');
  const quadro = svc.listApps().apps.find((a) => a.id === 'quadro');
  ok(quadro.publishedCommit === SHA_NEW && quadro.changelog.length === 2 &&
    quadro.changelog[0].message === 'feat: tela nova', 'check publica e guarda changelog (1ª linha)');
  ok(quadro.hasUpdate === true, 'hasUpdate vs currentVersion registrada');

  // updateAvailable: versão velha sim, atual não, prefixo de sha não
  let m = svc.manifest('quadro', SHA_OLD, 'dev1');
  ok(m.updateAvailable === true && m.latestCommit === SHA_NEW && m.downloadUrl === '/api/updates/download?app=quadro',
    'manifesto oferece download pelo próprio servidor');
  ok(!/github|morais074/i.test(JSON.stringify(m)), 'manifesto white-label: sem origem nem endereço do canal');
  ok(svc.manifest('quadro', SHA_NEW, 'dev1').updateAvailable === false, 'já no commit novo = sem atualização');
  ok(svc.manifest('quadro', SHA_NEW.slice(0, 12), 'dev1').updateAvailable === false, 'prefixo do sha conta como atualizado');

  // rollout determinístico: 0% ninguém, 100% todos; bucket estável
  svc.registerApp({ id: 'quadro', rolloutPercent: 0, force: false }, admin);
  ok(svc.manifest('quadro', SHA_OLD, 'dev1').updateAvailable === false, 'rollout 0% bloqueia');
  ok(rolloutBucket('dev1', 'quadro') === rolloutBucket('dev1', 'quadro'), 'bucket de rollout determinístico');
  const bucket = rolloutBucket('dev1', 'quadro');
  svc.registerApp({ id: 'quadro', rolloutPercent: bucket }, admin);
  ok(svc.manifest('quadro', SHA_OLD, 'dev1').updateAvailable === false, 'rollout == bucket bloqueia (hash < rollout)');
  svc.registerApp({ id: 'quadro', rolloutPercent: bucket + 1 }, admin);
  ok(svc.manifest('quadro', SHA_OLD, 'dev1').updateAvailable === true, 'rollout == bucket+1 libera');

  // force ignora rollout
  svc.registerApp({ id: 'quadro', rolloutPercent: 0, force: true }, admin);
  m = svc.manifest('quadro', SHA_OLD, 'dev1');
  ok(m.updateAvailable === true && m.force === true, 'force ignora o rollout');
  ok(svc.manifest('quadro', SHA_NEW, 'dev1').updateAvailable === false, 'force não inventa atualização p/ quem já está atual');

  // publish explícito (versão + sha256 + force/rollout)
  await call('POST', '/api/updates/publish', {
    appId: 'quadro', latestVersion: '2.0.0', latestCommit: SHA_NEW,
    sha256: 'c'.repeat(64), force: false, rolloutPercent: 50,
    downloadUrl: 'https://example.com/quadro-2.0.0.zip',
  }, admin);
  ok(last.code === 200 && last.obj.app.publishedVersion === '2.0.0', 'publish define versão publicada');
  m = svc.manifest('quadro', '1.9.0', 'dev-fora-do-rollout');
  ok(m.latestVersion === '2.0.0' && m.sha256 === 'c'.repeat(64) && m.downloadUrl === '/api/updates/download?app=quadro',
    'manifesto traz versão/sha256 e download interno, sem endereço de origem');
  ok(svc.manifest('quadro', '2.0.0', 'dev1').updateAvailable === false, 'semver igual = sem atualização');
  ok(svc.manifest('quadro', '2.1.0', 'dev1').updateAvailable === false, 'semver maior = sem atualização');

  // erros honestos do GitHub: 404, rate limit, offline, sem repo
  githubMode = '404';
  let r = await svc.checkApp('fabrica', admin);
  ok(!r.ok && r.status === 'nao-encontrado' && !/github|404/i.test(r.error), 'erro genérico white-label, sem origem');
  githubMode = 'ratelimit';
  r = await svc.checkApp('fabrica', admin);
  ok(!r.ok && r.status === 'rate-limit', 'erro honesto rate limit');
  githubMode = 'offline';
  r = await svc.checkApp('fabrica', admin);
  ok(!r.ok && r.status === 'offline' && !r.error.includes('TOKEN-SECRETO'), 'erro honesto offline sem ecoar token');
  githubMode = 'ok';
  r = await svc.checkApp('otimizador', admin);
  ok(!r.ok && r.status === 'sem-repo', 'app sem repo: erro honesto, sem inventar versão');

  // histórico + auditoria
  await call('GET', '/api/updates/history?app=quadro', null, admin);
  const actions = last.obj.history.map((h) => h.action);
  ok(actions.includes('register_update') && actions.includes('check') && actions.includes('publish') && actions.includes('force_change'),
    'histórico com register/check/publish/force_change');
  ok(audits.some((a) => a.action === 'updates_publish') && audits.some((a) => a.action === 'updates_force_change'),
    'auditoria do painel recebe as ações');
  const rawState = fs.readFileSync(path.join(dir, 'updates.json'), 'utf8');
  ok(!rawState.includes('TOKEN-SECRETO'), 'estado persistido continua sem token');

  console.log('\n' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
