// tests/billing.test.js — Stripe billing sem chave real: API mockada,
// assinatura de webhook com secret de teste, RLS e preço regional.
// Rodar: node --test tests/billing.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const dbSvc = require('../services/db');
const billingSvc = require('../services/billing');
const { regionalQuote, verifyWebhookSignature, signWebhookPayload, flattenParams } = billingSvc;

function makeEnv(fetchImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-billing-test-'));
  const dataDir = path.join(dir, 'data');
  const db = dbSvc.openDb(dataDir, {});
  const audits = [];
  const ctx = {
    DATA_DIR: dataDir,
    db,
    send(res, code, obj) { res.code = code; res.body = obj; },
    async readBody(req) { return req.body || {}; },
    requireAdmin(user, res) {
      if (user && user.role === 'admin') return true;
      res.code = 403; res.body = { error: 'acesso negado pela política' };
      return false;
    },
    audit(user, action, target, result, detail) { audits.push({ user, action, target, result, detail }); },
  };
  const billing = billingSvc.createBilling(ctx, { fetchImpl, env: {} });
  const admin = { id: 1, username: 'admin', role: 'admin' };
  const user = { id: 2, username: 'comum', role: 'user' };
  return { dir, dataDir, db, ctx, billing, audits, admin, user };
}

function jsonResponse(obj, ok = true, status = 200) {
  return { ok, status, json: async () => obj };
}

// Mock da API da Stripe: registra chamadas e responde como a API real.
function stripeMock(calls) {
  return async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: opts.method || 'GET', body: opts.body || '', headers: opts.headers || {} });
    if (u.pathname === '/v1/account') {
      return jsonResponse({ id: 'acct_test123', display_name: 'MORAIS STORE', livemode: false, default_currency: 'gbp', country: 'GB' });
    }
    if (u.pathname === '/v1/products') {
      return jsonResponse({ has_more: false, data: [
        { id: 'prod_1', name: 'Quadro Pro', active: true, livemode: false, metadata: {} },
        { id: 'prod_2', name: 'Bot Pagamentos', active: true, livemode: false, metadata: {} },
      ] });
    }
    if (u.pathname === '/v1/prices') {
      return jsonResponse({ has_more: false, data: [
        { id: 'price_1', product: 'prod_1', currency: 'brl', unit_amount: 2000, type: 'recurring',
          recurring: { interval: 'month', interval_count: 1 }, active: true, livemode: false },
        { id: 'price_2', product: 'prod_2', currency: 'gbp', unit_amount: 2000, type: 'one_time',
          recurring: null, active: true, livemode: false },
      ] });
    }
    if (u.pathname === '/v1/checkout/sessions') {
      return jsonResponse({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123',
        mode: (opts.body || '').includes('mode=subscription') ? 'subscription' : 'payment',
        status: 'open', payment_status: 'unpaid', amount_total: 2000, currency: 'brl', livemode: false, customer: null });
    }
    if (u.pathname === '/v1/billing_portal/sessions') {
      return jsonResponse({ id: 'bps_123', url: 'https://billing.stripe.com/p/session/test', livemode: false });
    }
    if (u.pathname.startsWith('/v1/subscriptions/')) {
      return jsonResponse({ id: u.pathname.split('/').pop(), customer: 'cus_123', status: 'active',
        livemode: false, cancel_at_period_end: false, current_period_end: 1893456000,
        metadata: { vps_owner_id: '1' },
        items: { data: [{ price: { id: 'price_1', product: 'prod_1', currency: 'brl', unit_amount: 2000 } }] } });
    }
    return jsonResponse({ error: { message: 'rota mock não mapeada: ' + u.pathname } }, false, 404);
  };
}

async function callRoute(billing, method, pathname, user, body) {
  const req = { method, headers: {}, body };
  const res = {};
  const handled = await billing.handler(req, res, new URL('http://localhost' + pathname), user);
  return { handled, code: res.code, body: res.body };
}

function webhookReq(payload, signature) {
  const req = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.headers = signature ? { 'stripe-signature': signature } : {};
  return req;
}

test('preço regional: Brasil fixo, LatAm nível BRL, resto em libra', () => {
  const br = regionalQuote({ country: 'BR', brl_amount: 2000, gbp_amount: 2000 });
  assert.equal(br.currency, 'brl');
  assert.equal(br.unit_amount, 2000);
  assert.deepEqual(br.payment_method_types_hint, ['pix', 'boleto', 'card']);

  // México: R$ 20,00 com fx 3,40 MXN por BRL => 68,00 MXN = 6800 centavos.
  const mx = regionalQuote({ country: 'MX', brl_amount: 2000, gbp_amount: 2000, fx_rate: 3.4 });
  assert.equal(mx.region, 'latam');
  assert.equal(mx.currency, 'mxn');
  assert.equal(mx.unit_amount, 6800);

  // Chile (zero-decimal): R$ 20,00 com fx 165 CLP por BRL => 3300 CLP inteiros.
  const cl = regionalQuote({ country: 'CL', brl_amount: 2000, fx_rate: 165 });
  assert.equal(cl.currency, 'clp');
  assert.equal(cl.unit_amount, 3300);

  const gb = regionalQuote({ country: 'GB', gbp_amount: 2000 });
  assert.equal(gb.currency, 'gbp');
  assert.equal(gb.unit_amount, 2000);

  // EUA: £20,00 com fx 1,30 USD por GBP => $26,00 = 2600.
  const us = regionalQuote({ country: 'US', gbp_amount: 2000, fx_rate: 1.3 });
  assert.equal(us.region, 'mundo');
  assert.equal(us.currency, 'usd');
  assert.equal(us.unit_amount, 2600);

  assert.throws(() => regionalQuote({ country: 'MX', brl_amount: 2000 }), /fx_rate/);
  assert.throws(() => regionalQuote({ country: 'US', gbp_amount: 2000 }), /fx_rate/);
  assert.throws(() => regionalQuote({ country: 'XX', gbp_amount: 2000 }), /moeda não mapeada/);
});

test('assinatura do webhook: válida aceita, falsa/expirada recusada', () => {
  const secret = 'whsec_testsecret123456';
  const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
  const header = signWebhookPayload(payload, secret);
  assert.equal(verifyWebhookSignature(Buffer.from(payload), header, secret).ok, true);
  assert.equal(verifyWebhookSignature(Buffer.from(payload), header, 'whsec_outro').ok, false);
  assert.equal(verifyWebhookSignature(Buffer.from(payload + ' '), header, secret).ok, false);
  const old = signWebhookPayload(payload, secret, Math.floor(Date.now() / 1000) - 3600);
  const verdict = verifyWebhookSignature(Buffer.from(payload), old, secret);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /replay/);
  assert.equal(verifyWebhookSignature(Buffer.from(payload), null, secret).ok, false);
});

test('flattenParams codifica objetos aninhados no formato da Stripe', () => {
  const qs = flattenParams({ mode: 'subscription', automatic_tax: { enabled: false },
    line_items: [{ price: 'price_1', quantity: 2 }] }).toString();
  const params = new URLSearchParams(qs);
  assert.equal(params.get('mode'), 'subscription');
  assert.equal(params.get('automatic_tax[enabled]'), 'false');
  assert.equal(params.get('line_items[0][price]'), 'price_1');
  assert.equal(params.get('line_items[0][quantity]'), '2');
});

test('connect valida na API, guarda 600 e status nunca vaza a chave', async () => {
  const calls = [];
  const { billing, admin, user, dataDir } = makeEnv(stripeMock(calls));

  const denied = await callRoute(billing, 'POST', '/api/stripe/connect', user, { key: 'sk_test_abc123' });
  assert.equal(denied.code, 403);

  const bad = await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'chave-qualquer' });
  assert.equal(bad.code, 400);

  const ok = await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });
  assert.equal(ok.code, 200);
  assert.equal(ok.body.connected, true);
  assert.equal(ok.body.mode, 'test');
  assert.ok(!JSON.stringify(ok.body).includes('sk_test_abc123'));

  const mode = (fs.statSync(path.join(dataDir, 'stripe.json')).mode & 0o777).toString(8);
  assert.equal(mode, '600');

  const st = await callRoute(billing, 'GET', '/api/stripe/status', user);
  assert.equal(st.body.connected, true);
  assert.equal(st.body.mode, 'test');
  assert.equal(st.body.webhook_configured, false);
  assert.ok(!JSON.stringify(st.body).includes('sk_test_'));
});

test('sync grava produtos/preços no SQLite e lista pelo catálogo', async () => {
  const calls = [];
  const { billing, admin, db } = makeEnv(stripeMock(calls));
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });
  const sync = await callRoute(billing, 'POST', '/api/stripe/sync', admin, {});
  assert.equal(sync.code, 200);
  assert.equal(sync.body.products, 2);
  assert.equal(sync.body.prices, 2);
  assert.equal(db.billingListProducts(false).length, 2);
  const list = await callRoute(billing, 'GET', '/api/billing/prices', admin);
  assert.equal(list.body.prices.length, 2);
  assert.equal(list.body.mode, 'test');
});

test('checkout assinatura e pagamento único (mock), sem Stripe Tax, com dono no metadata', async () => {
  const calls = [];
  const { billing, admin, db } = makeEnv(stripeMock(calls));
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });

  const sub = await callRoute(billing, 'POST', '/api/billing/checkout', admin, {
    mode: 'subscription', price_id: 'price_1', customer_email: 'cliente@exemplo.com.br',
    success_url: 'https://loja.exemplo.com.br/obrigado', cancel_url: 'https://loja.exemplo.com.br/cancelado',
    trial_days: 7,
  });
  assert.equal(sub.code, 200);
  assert.match(sub.body.url, /checkout\.stripe\.com/);
  const subCall = calls.find((c) => c.path === '/v1/checkout/sessions');
  const p = new URLSearchParams(subCall.body);
  assert.equal(p.get('mode'), 'subscription');
  assert.equal(p.get('line_items[0][price]'), 'price_1');
  assert.equal(p.get('automatic_tax[enabled]'), 'false');
  assert.equal(p.get('metadata[vps_owner_id]'), '1');
  assert.equal(p.get('subscription_data[metadata][vps_owner_id]'), '1');
  assert.equal(p.get('subscription_data[trial_period_days]'), '7');
  assert.ok(subCall.headers['Idempotency-Key']);

  const oneTime = await callRoute(billing, 'POST', '/api/billing/checkout', admin, {
    mode: 'payment',
    regional: { country: 'BR', brl_amount: 4990, gbp_amount: 999, product_name: 'Bot Pagamentos' },
    payment_method_types: ['pix', 'card'],
    success_url: 'https://loja.exemplo.com.br/obrigado', cancel_url: 'https://loja.exemplo.com.br/cancelado',
  });
  assert.equal(oneTime.code, 200);
  assert.equal(oneTime.body.quote.currency, 'brl');
  assert.equal(oneTime.body.quote.unit_amount, 4990);
  const payCall = calls.filter((c) => c.path === '/v1/checkout/sessions')[1];
  const p2 = new URLSearchParams(payCall.body);
  assert.equal(p2.get('line_items[0][price_data][currency]'), 'brl');
  assert.equal(p2.get('line_items[0][price_data][unit_amount]'), '4990');
  assert.equal(p2.get('payment_method_types[0]'), 'pix');
  assert.equal(db.billingListPayments(null).length, 1); // mesmo id mock: upsert

  const noUrl = await callRoute(billing, 'POST', '/api/billing/checkout', admin, {
    mode: 'payment', price_id: 'price_2',
  });
  assert.equal(noUrl.code, 400);
  assert.match(noUrl.body.error, /success_url/);
});

test('webhook: sem secret 503, assinatura falsa 400, válida processa e repete idempotente', async () => {
  const calls = [];
  const { billing, admin, db } = makeEnv(stripeMock(calls));
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });

  const event = {
    id: 'evt_checkout_1', type: 'checkout.session.completed', livemode: false,
    data: { object: { id: 'cs_test_999', mode: 'subscription', status: 'complete',
      payment_status: 'paid', amount_total: 2000, currency: 'brl', customer: 'cus_123',
      subscription: 'sub_123', customer_details: { email: 'cliente@exemplo.com.br', name: 'Cliente' },
      metadata: { vps_owner_id: '1' } } },
  };
  const payload = JSON.stringify(event);

  let res = {};
  await billing.webhookHandler(webhookReq(payload, 't=1,v1=abc'), res);
  assert.equal(res.code, 503); // secret ainda não configurado

  const setSecret = await callRoute(billing, 'POST', '/api/stripe/webhook-secret', admin,
    { secret: 'whsec_testsecret123456' });
  assert.equal(setSecret.code, 200);
  assert.ok(!JSON.stringify(setSecret.body).includes('whsec_'));

  res = {};
  await billing.webhookHandler(webhookReq(payload, signWebhookPayload(payload, 'whsec_errado123456')), res);
  assert.equal(res.code, 400);
  assert.equal(db.billingListSubscriptions(null).length, 0);

  res = {};
  await billing.webhookHandler(webhookReq(payload, signWebhookPayload(payload, 'whsec_testsecret123456')), res);
  assert.equal(res.code, 200);
  assert.equal(res.body.received, true);
  const subs = db.billingListSubscriptions(null);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].stripe_id, 'sub_123');
  assert.equal(subs[0].status, 'active'); // buscado na API (mock)
  assert.equal(subs[0].owner_id, 1);
  assert.equal(db.billingGetCustomer('cus_123').email, 'cliente@exemplo.com.br');

  // Reenvio do mesmo evento: duplicado, sem duplicar estado.
  res = {};
  await billing.webhookHandler(webhookReq(payload, signWebhookPayload(payload, 'whsec_testsecret123456')), res);
  assert.equal(res.code, 200);
  assert.equal(res.body.duplicate, true);
  assert.equal(db.billingListSubscriptions(null).length, 1);
  assert.equal(db.billingListEvents(10).length, 1);
});

test('webhook de assinatura atualiza estado e cancelamento', async () => {
  const calls = [];
  const { billing, admin, db } = makeEnv(stripeMock(calls));
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });
  await callRoute(billing, 'POST', '/api/stripe/webhook-secret', admin, { secret: 'whsec_testsecret123456' });
  const send = async (event) => {
    const payload = JSON.stringify(event);
    const res = {};
    await billing.webhookHandler(webhookReq(payload, signWebhookPayload(payload, 'whsec_testsecret123456')), res);
    return res;
  };
  const subObj = { id: 'sub_777', customer: 'cus_777', status: 'trialing', livemode: false,
    cancel_at_period_end: false, current_period_end: 1893456000, metadata: { vps_owner_id: '2' },
    items: { data: [{ price: { id: 'price_1', product: 'prod_1', currency: 'brl', unit_amount: 2000 } }] } };
  let res = await send({ id: 'evt_sub_1', type: 'customer.subscription.created', livemode: false, data: { object: subObj } });
  assert.equal(res.code, 200);
  assert.equal(db.billingGetSubscription('sub_777').status, 'trialing');
  assert.equal(db.billingGetSubscription('sub_777').owner_id, 2);

  res = await send({ id: 'evt_sub_2', type: 'customer.subscription.deleted', livemode: false,
    data: { object: { ...subObj, status: 'canceled' } } });
  assert.equal(res.code, 200);
  assert.equal(db.billingGetSubscription('sub_777').status, 'canceled');
});

test('RLS: usuário comum só vê as próprias assinaturas; portal exige dono', async () => {
  const calls = [];
  const { billing, admin, user, db } = makeEnv(stripeMock(calls));
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });
  db.billingUpsertCustomer({ stripe_id: 'cus_admin', owner_id: 1, email: 'a@exemplo.com', livemode: false });
  db.billingUpsertCustomer({ stripe_id: 'cus_user', owner_id: 2, email: 'u@exemplo.com', livemode: false });
  db.billingUpsertSubscription({ stripe_id: 'sub_admin', customer_id: 'cus_admin', owner_id: 1, status: 'active', livemode: false });
  db.billingUpsertSubscription({ stripe_id: 'sub_user', customer_id: 'cus_user', owner_id: 2, status: 'active', livemode: false });

  const mine = await callRoute(billing, 'GET', '/api/billing/subscriptions', user);
  assert.deepEqual(mine.body.subscriptions.map((s) => s.stripe_id), ['sub_user']);
  const all = await callRoute(billing, 'GET', '/api/billing/subscriptions', admin);
  assert.equal(all.body.subscriptions.length, 2);

  // Política RLS registrada no banco (default-deny + own_only).
  assert.equal(db.checkPolicy(user, 'billing_subscriptions', 'SELECT', { owner_id: 2 }), true);
  assert.equal(db.checkPolicy(user, 'billing_subscriptions', 'SELECT', { owner_id: 1 }), false);
  assert.equal(db.checkPolicy(user, 'billing_events', 'SELECT', { owner_id: 2 }), false);
  assert.equal(db.checkPolicy(user, 'billing_products', 'SELECT', {}), true);

  const portalDenied = await callRoute(billing, 'POST', '/api/billing/portal', user,
    { customer_id: 'cus_admin', return_url: 'https://loja.exemplo.com.br/conta' });
  assert.equal(portalDenied.code, 403);
  const portalOk = await callRoute(billing, 'POST', '/api/billing/portal', user,
    { customer_id: 'cus_user', return_url: 'https://loja.exemplo.com.br/conta' });
  assert.equal(portalOk.code, 200);
  assert.match(portalOk.body.url, /billing\.stripe\.com/);
});

test('trocar test para live limpa o webhook secret antigo e avisa', async () => {
  const calls = [];
  const liveMock = async (url, opts = {}) => {
    const auth = (opts.headers && opts.headers.Authorization) || '';
    const key = Buffer.from(auth.replace('Basic ', ''), 'base64').toString().replace(/:$/, '');
    const live = key.startsWith('sk_live_');
    return jsonResponse({ id: 'acct_x', display_name: 'MORAIS STORE', livemode: live, default_currency: 'gbp' });
  };
  const { billing, admin } = makeEnv(liveMock);
  await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_test_abc123' });
  await callRoute(billing, 'POST', '/api/stripe/webhook-secret', admin, { secret: 'whsec_testsecret123456' });
  const live = await callRoute(billing, 'POST', '/api/stripe/connect', admin, { key: 'sk_live_xyz789' });
  assert.equal(live.code, 200);
  assert.equal(live.body.mode, 'live');
  assert.match(live.body.warning, /LIVE/);
  assert.equal(live.body.webhook_secret_cleared, true);
  assert.equal(live.body.webhook_configured, false);
});
