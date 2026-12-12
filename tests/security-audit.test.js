'use strict';
// Regressão da auditoria 2026-12-12 (vetores hacker em app feito com IA).
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const sec = require('../services/security');
const dbSvc = require('../services/db');
const { createBilling } = require('../services/billing');
const { createProductUsers } = require('../services/productusers');
const { stripImageMetadata } = require('../services/workspace');
const { createAds } = require('../services/ads');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-sec-'));

(async () => {
  // 1) login: hash descartável verifica (mesmo custo) e nunca aceita
  ok(sec.verifyDummyPassword('qualquer123') === false, 'dummy hash nunca aceita senha');

  // 3/19/22) checkout: comum não define preço/trial/customer; -1 recusado
  const db = dbSvc.openDb(dir, {});
  const ctx = { send: () => {}, readBody: async (r) => r._body || {}, requireAdmin: (u) => u && u.role === 'admin', audit: () => {}, DATA_DIR: dir, db, sec };
  const billing = createBilling(ctx, { env: { STRIPE_SECRET_KEY: 'sk_test_fakefakefake' }, fetchImpl: async () => ({ ok: true, json: async () => ({ id: 'cs_1', url: 'https://checkout.stripe.com/x', mode: 'subscription', status: 'open', payment_status: 'unpaid', amount_total: 5000, currency: 'gbp', livemode: false }) }) });
  const comum = { id: 2, username: 'comum', role: 'user' };
  const urls = { success_url: 'https://loja-real.com/ok', cancel_url: 'https://loja-real.com/no' };
  await assert.rejects(() => billing.createCheckout(comum, { mode: 'subscription', trial_days: 730, price_data: { currency: 'gbp', unit_amount: 5000, product_name: 'Master' }, ...urls }), /acesso negado/);
  ok(true, 'comum não cria assinatura com preço/trial próprios');
  await assert.rejects(() => billing.createCheckout(comum, { mode: 'payment', price_id: 'price_1', customer_id: 'cus_alheio', ...urls }), /acesso negado/);
  ok(true, 'comum não usa customer_id alheio nem promoção');
  await assert.rejects(() => billing.createCheckout({ id: 1, role: 'admin' }, { mode: 'payment', price_data: { currency: 'brl', unit_amount: -1, product_name: 'X' }, ...urls }), /unit_amount/);
  ok(true, 'comprar -1 recusado');

  // 4) reembolso total cancela assinatura local; parcial não
  db.billingUpsertSubscription({ stripe_id: 'sub_1', customer_id: 'cus_1', owner_id: 2, status: 'active', amount: 5000, currency: 'gbp', current_period_end: Math.floor(Date.now() / 1000) + 86400, livemode: false });
  await billing.processEvent({ id: 'evt_p', type: 'charge.refunded', livemode: false, data: { object: { id: 'ch_1', customer: 'cus_1', amount: 5000, amount_refunded: 1000, refunded: false } } });
  ok(db.billingGetSubscription('sub_1').status === 'active', 'reembolso parcial não cancela');
  await billing.processEvent({ id: 'evt_f', type: 'charge.refunded', livemode: false, data: { object: { id: 'ch_1', customer: 'cus_1', amount: 5000, amount_refunded: 5000, refunded: true } } });
  ok(db.billingGetSubscription('sub_1').status === 'canceled', 'reembolso total derruba o premium');

  // 3/14/23) product-users: plano fora da lista ignorado, reset expira/revoga, ack por produto
  let last = null;
  const pu = createProductUsers({ send: (r, c, o) => { last = { c, o }; }, readBody: async (r) => r._body || {}, requireAdmin: (u) => u && u.role === 'admin', audit: () => {}, DATA_DIR: dir });
  const tok = pu._serviceToken(); const admin = { id: 1, role: 'admin' };
  const req = (m, body, headers) => ({ method: m, headers: headers || {}, _body: body, socket: {} });
  await pu.handler(req('POST', { product: 'quadro', appAccountId: 'a1', login: 'v@x.com', plan: 'deus', status: 'admin' }, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/events'), null);
  ok(last.o.account.plan === 'free' && last.o.account.status === 'ativo', 'mass assignment de plano/status barrado');
  const id = last.o.account.id;
  await pu.handler(req('POST', { action: 'reset' }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(!!last.o.tempPassword, 'reset gera temporária uma vez');
  await pu.handler(req('GET', null, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/commands?product=quadro'), null);
  const cmd = last.o.commands[0];
  ok(cmd.revokeSessions === true && cmd.expiresAt > Date.now() && cmd.expiresAt <= Date.now() + 15 * 60 * 1000, 'reset revoga sessões e expira em 15 min');
  await pu.handler(req('POST', { ids: [cmd.id], product: 'fabrica' }, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/commands/ack'), null);
  ok(last.o.acked === 0, 'ack de outro produto não confirma comando');
  await pu.handler(req('POST', { ids: [cmd.id], product: 'quadro' }, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/commands/ack'), null);
  ok(last.o.acked === 1, 'ack do próprio produto confirma e apaga');

  // 9) EXIF/GPS fora de JPEG (APP1) e PNG (eXIf)
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x12]), Buffer.from('Exif\0\0GPSDATA123')]);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 2, 3, 4, 5, 6, 0xff, 0xd9])]);
  const cleanJpg = stripImageMetadata(jpg, '.jpg');
  ok(cleanJpg.removed && !cleanJpg.buf.includes('GPSDATA'), 'JPEG perde EXIF/GPS');
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8); return b; };
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.alloc(13)), chunk('eXIf', Buffer.from('GPSDATA')), chunk('IEND', Buffer.alloc(0))]);
  const cleanPng = stripImageMetadata(png, '.png');
  ok(cleanPng.removed && !cleanPng.buf.includes('GPSDATA'), 'PNG perde eXIf/GPS');

  // 22) ads: X-Forwarded-For forjado não muda a identidade do teto diário
  let adsLast = null;
  const ads = createAds({ send: (r, c, o) => { adsLast = { c, o }; }, readBody: async (r) => r._body || {}, requireAdmin: () => false, audit: () => {}, DATA_DIR: dir, getClientIp: () => '203.0.113.7', extendTempLink: () => null });
  await ads.handler(req('POST', { app: 'vps-link', country: 'BE' }, { 'x-forwarded-for': '10.9.9.9' }), {}, new URL('http://x/api/ads/claim'), null);
  ok(adsLast.o.credit && adsLast.o.credit.userKey === '203.0.113.7', 'claim usa IP confiável, não XFF forjado');

  // Pierre (seção 31): headers completos (incl. HSTS) e arquivo sensível
  // nunca sai pelo estático do painel (.env/backup/.git via HTTP)
  const H = sec.SECURITY_HEADERS;
  ok(H['Content-Security-Policy'] && H['X-Content-Type-Options'] === 'nosniff'
    && H['X-Frame-Options'] === 'DENY' && H['Referrer-Policy']
    && H['Permissions-Policy'] && /max-age=\d+/.test(H['Strict-Transport-Security'] || ''),
    'headers de segurança completos, com HSTS');
  ok(['.env', '.git/config', 'backup.zip', 'dump.sql', 'chave.pem', 'x.tar.gz', '.hidden/ok.html']
    .every((p) => sec.isSensitiveStaticPath(p)), '.env/.git/backup/segredo barrados no estático');
  ok(['index.html', 'app.js', 'style.css', 'logo.png'].every((p) => !sec.isSensitiveStaticPath(p)),
    'arquivo normal do painel não é barrado');

  console.log('\nsecurity-audit: ' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
