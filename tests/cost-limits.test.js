'use strict';
// tests/cost-limits.test.js — tetos de custo/abuso (13 erros de fatura):
// rate limit que não cresce, trial/preço com teto, reembolso corta acesso,
// anúncio sem furar teto com header forjado, lista de contas paginada.
// Rodar: node --test tests/cost-limits.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sec = require('../services/security');
const dbSvc = require('../services/db');
const billingSvc = require('../services/billing');
const { createAds } = require('../services/ads');
const { createProductUsers } = require('../services/productusers');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vps-cost-')); }

test('ApiLimiter: bloqueia no teto e a lista não cresce com robô martelando', () => {
  const lim = new sec.ApiLimiter(3, 60000);
  assert.equal(lim.check('1.2.3.4').allowed, true);
  assert.equal(lim.check('1.2.3.4').allowed, true);
  assert.equal(lim.check('1.2.3.4').allowed, true);
  for (let i = 0; i < 1000; i++) assert.equal(lim.check('1.2.3.4').allowed, false);
  assert.equal(lim.hits.get('1.2.3.4').length, 3);
});

function billingEnv(calls) {
  const dir = tmp();
  const dataDir = path.join(dir, 'data');
  const db = dbSvc.openDb(dataDir, {});
  const ctx = {
    DATA_DIR: dataDir, db,
    send(res, code, obj) { res.code = code; res.body = obj; },
    async readBody(req) { return req.body || {}; },
    requireAdmin(user, res) {
      if (user && user.role === 'admin') return true;
      res.code = 403; res.body = { error: 'acesso negado pela política' };
      return false;
    },
    audit() {},
  };
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ path: new URL(url).pathname, body: opts.body || '' });
    return { ok: true, status: 200, json: async () => ({
      id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      mode: 'subscription', status: 'open', payment_status: 'unpaid',
      amount_total: 5000, currency: 'gbp', livemode: false, customer: null,
    }) };
  };
  // Chave de teste fictícia só p/ o mock (nunca sai daqui).
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'stripe.json'),
    JSON.stringify({ key: 'sk_test_mock', livemode: false }), { mode: 0o600 });
  return { db, billing: billingSvc.createBilling(ctx, { fetchImpl, env: {} }) };
}

test('checkout: usuário comum não inventa preço e trial tem teto de 7 dias', async () => {
  const calls = [];
  const { billing } = billingEnv(calls);
  const user = { id: 2, username: 'comum', role: 'user' };
  const admin = { id: 1, username: 'dono', role: 'admin' };
  const base = { mode: 'subscription', success_url: 'https://loja.morais-store.com.br/ok',
    cancel_url: 'https://loja.morais-store.com.br/no' };
  await assert.rejects(
    () => billing.createCheckout(user, { ...base, trial_days: 730,
      price_data: { currency: 'gbp', unit_amount: 5000, product_name: 'Master' } }),
    /catálogo/);
  await billing.createCheckout(user, { ...base, price_id: 'price_1', trial_days: 730, quantity: 99 });
  let p = new URLSearchParams(calls[calls.length - 1].body);
  assert.equal(p.get('subscription_data[trial_period_days]'), '7');
  assert.equal(p.get('line_items[0][quantity]'), '1');
  await billing.createCheckout(admin, { ...base, trial_days: 730,
    price_data: { currency: 'gbp', unit_amount: 5000, product_name: 'Master' } });
  p = new URLSearchParams(calls[calls.length - 1].body);
  assert.equal(p.get('subscription_data[trial_period_days]'), '30');
});

test('reembolso total cancela o acesso local da assinatura', async () => {
  const { db, billing } = billingEnv([]);
  db.billingUpsertSubscription({ stripe_id: 'sub_1', customer_id: 'cus_1',
    owner_id: 2, status: 'trialing', amount: 5000, currency: 'gbp', livemode: false });
  await billing.processEvent({ id: 'evt_r', type: 'charge.refunded', livemode: false,
    data: { object: { id: 'ch_1', customer: 'cus_1', amount: 5000, amount_refunded: 5000, currency: 'gbp' } } });
  assert.equal(db.billingGetSubscription('sub_1').status, 'canceled');
});

test('anúncio: header forjado não fura o teto diário do link', async () => {
  const dir = tmp();
  let last = null;
  const ads = createAds({
    DATA_DIR: dir,
    send(res, code, obj) { last = { code, obj }; },
    async readBody(req) { return req.body || {}; },
    requireAdmin() { return false; },
    audit() {},
    getClientIp: () => '9.9.9.9', // IP real resolvido pelo servidor
    extendTempLink: () => ({ url: 'https://exemplo/t/abc/' }),
  });
  for (let i = 0; i < 12; i++) {
    const req = { method: 'POST', headers: { 'x-forwarded-for': '1.1.1.' + i },
      socket: { remoteAddress: '9.9.9.9' }, body: { app: 'vps-link' } };
    await ads.handler(req, {}, new URL('http://x/api/ads/claim'), null);
    assert.equal(last.code, 200, 'claim ' + i);
  }
  const req = { method: 'POST', headers: { 'x-forwarded-for': '2.2.2.2' },
    socket: { remoteAddress: '9.9.9.9' }, body: { app: 'vps-link' } };
  await ads.handler(req, {}, new URL('http://x/api/ads/claim'), null);
  assert.equal(last.code, 429);
});

test('usuários por produto: lista paginada com total', async () => {
  const dir = tmp();
  let last = null;
  const svc = createProductUsers({
    send(res, code, obj) { last = { code, obj }; },
    async readBody(req) { return req.body || {}; },
    requireAdmin(u) { return Boolean(u && u.role === 'admin'); },
    audit() {}, DATA_DIR: dir,
  });
  const tok = svc._serviceToken();
  for (let i = 0; i < 5; i++) {
    await svc.handler({ method: 'POST', headers: { 'x-vps-users-token': tok },
      body: { product: 'quadro', appAccountId: 'a' + i, login: 'u' + i + '@x.com' } },
      {}, new URL('http://x/api/product-users/events'), null);
  }
  await svc.handler({ method: 'GET', headers: {}, body: {} }, {},
    new URL('http://x/api/product-users?limit=2&offset=0'),
    { id: 1, username: 'dono', role: 'admin' });
  assert.equal(last.obj.accounts.length, 2);
  assert.equal(last.obj.total, 5);
});
