'use strict';
// tests/catalog.test.js — catálogo de serviços de um clique (inspirado no
// Homedroid, implementação nossa): só admin, serviço fora do catálogo não
// existe, hospedagem web sobe/serve/para de verdade, inviável declarado.
// Rodar: node --test tests/catalog.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.VPS_CATALOG_WEB_PORT = '18080'; // 8080 pode estar ocupada na máquina de teste
const { createRoutes, CATALOG } = require('../services/catalog');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-catalog-'));
  const ctx = {
    DATA_DIR: path.join(dir, 'data'), LOGS_DIR: path.join(dir, 'logs'),
    send(res, code, obj) { res.code = code; res.body = obj; },
    async readBody() { return {}; },
    requireAdmin(user, res) {
      if (user && user.role === 'admin') return true;
      res.code = 403; res.body = { error: 'acesso negado pela política' };
      return false;
    },
    audit() {},
  };
  fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
  return { dir, handler: createRoutes(ctx) };
}
const admin = { username: 'admin', role: 'admin' };
const user = { username: 'comum', role: 'user' };
async function call(handler, method, p, who) {
  const res = {};
  const handled = await handler({ method }, res, new URL('http://x' + p), who);
  return { handled, code: res.code, body: res.body };
}

test('catálogo: só admin, lista completa com vitais e inviável declarado', async () => {
  const { handler } = env();
  assert.equal((await call(handler, 'GET', '/api/catalog', user)).code, 403);
  const r = await call(handler, 'GET', '/api/catalog', admin);
  assert.equal(r.code, 200);
  assert.equal(r.body.services.length, CATALOG.length);
  const immich = r.body.services.find((s) => s.id === 'immich');
  assert.equal(immich.support, 'inviavel');
  assert.equal(immich.canInstall, false);
  assert.ok(immich.note.length > 10);
  assert.ok(r.body.vitals.memory.totalMB > 0);
  assert.ok('battery' in r.body.vitals && 'temperatureC' in r.body.vitals);
});

test('serviço fora do catálogo e ação inventada não executam nada', async () => {
  const { handler } = env();
  assert.equal((await call(handler, 'POST', '/api/catalog/rm-rf/start', admin)).code, 404);
  assert.equal((await call(handler, 'POST', '/api/catalog/aria2/exec', admin)).handled, true);
  assert.equal((await call(handler, 'GET', '/api/catalog/aria2/start', admin)).code, 405);
  const inst = await call(handler, 'POST', '/api/catalog/immich/install', admin);
  assert.equal(inst.code, 400);
});

test('hospedagem web: inicia, serve a página, bloqueia traversal e para', async () => {
  const { handler } = env();
  const started = await call(handler, 'POST', '/api/catalog/hospedagem-web/start', admin);
  assert.equal(started.code, 200);
  assert.equal(started.body.service.running, true);
  try {
    const page = await fetch('http://127.0.0.1:18080/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Site no ar/);
    const trav = await fetch('http://127.0.0.1:18080/%2e%2e%2f%2e%2e%2fserver.js');
    assert.ok([403, 404].includes(trav.status));
  } finally {
    const stopped = await call(handler, 'POST', '/api/catalog/hospedagem-web/stop', admin);
    assert.equal(stopped.code, 200);
  }
  const log = await call(handler, 'GET', '/api/catalog/hospedagem-web/logs', admin);
  assert.match(log.body.log, /hospedagem-web servindo/);
});
