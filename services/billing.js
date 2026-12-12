// services/billing.js — pagamentos Stripe da VPS (infraestrutura para vender
// produtos/bots/assinaturas a partir da VPS; a VPS em si não é vendida).
// Só módulos built-in do Node: fetch global + crypto. Sem Stripe Tax
// (automatic_tax sempre desligado explicitamente no checkout).
//
// Segredos: chave secreta e webhook secret ficam em data/stripe.json
// (chmod 600), colados no painel (Ajustes > Conexões) ou via ambiente
// (STRIPE_SECRET_KEY / STRIPE_TEST_SECRET / STRIPE_WEBHOOK_SECRET).
// Nunca voltam em resposta, nunca vão para log/auditoria (só o modo test/live).
//
// Rotas (todas exigem sessão, exceto o webhook, que é verificado por
// assinatura HMAC da Stripe):
//   GET  /api/stripe/status            estado honesto: test/live/desconectado
//   POST /api/stripe/connect           (admin) valida a chave na API e guarda
//   POST /api/stripe/disconnect        (admin) apaga chave + webhook secret
//   POST /api/stripe/webhook-secret    (admin) guarda o whsec_ do endpoint
//   DELETE /api/stripe/webhook-secret  (admin)
//   POST /api/stripe/sync              (admin) sincroniza produtos/preços p/ SQLite
//   POST /api/stripe/webhook           (público, assinatura verificada, idempotente)
//   POST /api/stripe/checkout          compat: checkout avulso legado
//   GET  /api/billing/products|prices  catálogo sincronizado
//   POST /api/billing/quote            preço regional (BR fixo, LatAm nível BRL, resto £)
//   POST /api/billing/checkout         assinatura ou pagamento único
//   POST /api/billing/portal           sessão do Customer Portal
//   GET  /api/billing/subscriptions|customers|payments   (RLS por dono)
//   GET  /api/billing/events           (admin) eventos de webhook processados
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API_BASE = 'https://api.stripe.com';
const STRIPE_VERSION = '2024-06-20';
const WEBHOOK_TOLERANCE_SEC = 300; // janela anti-replay da assinatura

// ---------- preço regional ----------
// Regra do dono: Brasil = R$ fixo; América Latina = moeda local no nível do
// preço em BRL (libra na LatAm espanta venda); resto do mundo = £ convertido.
const LATAM_CURRENCY = {
  AR: 'ars', BO: 'bob', CL: 'clp', CO: 'cop', CR: 'crc', CU: 'cup', DO: 'dop',
  EC: 'usd', GT: 'gtq', HN: 'hnl', MX: 'mxn', NI: 'nio', PA: 'usd', PE: 'pen',
  PR: 'usd', PY: 'pyg', SV: 'usd', UY: 'uyu', VE: 'ves',
};
const COUNTRY_CURRENCY = {
  GB: 'gbp', US: 'usd', CA: 'cad', AU: 'aud', NZ: 'nzd', IN: 'inr', JP: 'jpy',
  CH: 'chf', NO: 'nok', SE: 'sek', DK: 'dkk', PL: 'pln', CZ: 'czk', HU: 'huf',
  ZA: 'zar', AE: 'aed', SG: 'sgd', HK: 'hkd', KR: 'krw', IL: 'ils', TR: 'try',
  // Zona do euro
  DE: 'eur', FR: 'eur', ES: 'eur', IT: 'eur', PT: 'eur', NL: 'eur', BE: 'eur',
  AT: 'eur', IE: 'eur', FI: 'eur', GR: 'eur', LU: 'eur', MT: 'eur', CY: 'eur',
  EE: 'eur', LV: 'eur', LT: 'eur', SK: 'eur', SI: 'eur', HR: 'eur',
};
// Moedas sem centavos na Stripe (unit_amount é o valor inteiro).
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga',
  'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
function currencyExponent(currency) { return ZERO_DECIMAL.has(currency) ? 0 : 2; }

function badRequest(message) { const e = new Error(message); e.status = 400; return e; }

// quote({country, brl_amount, gbp_amount, fx_rate, currency})
// - brl_amount/gbp_amount: preço-base em centavos de BRL / pence de GBP.
// - fx_rate: unidades da moeda local (valor cheio) por 1 unidade da moeda-base
//   (1 BRL na LatAm, 1 GBP no resto). Quem chama busca a cotação ao vivo;
//   aqui nada é inventado: sem fx_rate onde precisa converter, erro honesto.
function regionalQuote(input) {
  const country = String((input && input.country) || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw badRequest('country inválido (código ISO de 2 letras, ex: BR, MX, GB)');
  const brlAmount = Math.round(Number(input.brl_amount));
  const gbpAmount = Math.round(Number(input.gbp_amount));
  const fx = Number(input.fx_rate);
  const hint = (c) => (c === 'BR' ? ['pix', 'boleto', 'card'] : c === 'MX' ? ['card', 'oxxo'] : ['card']);

  if (country === 'BR') {
    if (!brlAmount || brlAmount <= 0) throw badRequest('brl_amount inválido (centavos de real, ex: 2000 = R$ 20,00)');
    return { region: 'brasil', country, currency: 'brl', unit_amount: brlAmount, fx_rate: null,
      base: { currency: 'brl', unit_amount: brlAmount }, payment_method_types_hint: hint(country),
      note: 'Brasil: preço fixo em R$, sem conversão.' };
  }
  if (LATAM_CURRENCY[country]) {
    if (!brlAmount || brlAmount <= 0) throw badRequest('brl_amount inválido (centavos de real)');
    const currency = String(input.currency || LATAM_CURRENCY[country]).toLowerCase();
    if (currency === 'brl') {
      return { region: 'latam', country, currency, unit_amount: brlAmount, fx_rate: null,
        base: { currency: 'brl', unit_amount: brlAmount }, payment_method_types_hint: hint(country),
        note: 'América Latina cobrada em BRL no nível do preço brasileiro.' };
    }
    if (!fx || fx <= 0) throw badRequest('fx_rate obrigatório: moeda local por 1 BRL (busque a cotação ao vivo antes de cobrar)');
    const localMajor = (brlAmount / 100) * fx;
    const unit = Math.round(localMajor * Math.pow(10, currencyExponent(currency)));
    if (unit <= 0) throw badRequest('valor convertido inválido — confira o fx_rate');
    return { region: 'latam', country, currency, unit_amount: unit, fx_rate: fx,
      base: { currency: 'brl', unit_amount: brlAmount }, payment_method_types_hint: hint(country),
      note: 'América Latina: preço no nível do BRL, convertido para a moeda local.' };
  }
  // Resto do mundo: base em libra.
  if (!gbpAmount || gbpAmount <= 0) throw badRequest('gbp_amount inválido (pence, ex: 2000 = £20,00)');
  const currency = String(input.currency || COUNTRY_CURRENCY[country] || '').toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) {
    throw badRequest('moeda não mapeada para ' + country + ' — passe currency (ex: usd, eur)');
  }
  if (currency === 'gbp') {
    return { region: 'mundo', country, currency, unit_amount: gbpAmount, fx_rate: null,
      base: { currency: 'gbp', unit_amount: gbpAmount }, payment_method_types_hint: hint(country),
      note: 'Preço em libra, sem conversão.' };
  }
  if (!fx || fx <= 0) throw badRequest('fx_rate obrigatório: moeda local por 1 GBP (busque a cotação ao vivo antes de cobrar)');
  const localMajor = (gbpAmount / 100) * fx;
  const unit = Math.round(localMajor * Math.pow(10, currencyExponent(currency)));
  if (unit <= 0) throw badRequest('valor convertido inválido — confira o fx_rate');
  return { region: 'mundo', country, currency, unit_amount: unit, fx_rate: fx,
    base: { currency: 'gbp', unit_amount: gbpAmount }, payment_method_types_hint: hint(country),
    note: 'Resto do mundo: preço em libra convertido para a moeda local.' };
}

// ---------- assinatura do webhook (HMAC SHA-256, esquema da Stripe) ----------
function verifyWebhookSignature(payload, header, secret, toleranceSec = WEBHOOK_TOLERANCE_SEC, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret) return { ok: false, reason: 'webhook secret não configurado' };
  if (!header || typeof header !== 'string') return { ok: false, reason: 'header Stripe-Signature ausente' };
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = Number(v);
    else if (k === 'v1') signatures.push(v);
  }
  if (!timestamp || !signatures.length) return { ok: false, reason: 'header Stripe-Signature malformado' };
  if (Math.abs(nowSec - timestamp) > toleranceSec) return { ok: false, reason: 'timestamp fora da janela de tolerância (possível replay)' };
  const signed = Buffer.isBuffer(payload) ? Buffer.concat([Buffer.from(timestamp + '.'), payload])
    : Buffer.from(timestamp + '.' + String(payload));
  const expected = crypto.createHmac('sha256', secret).update(signed).digest('hex');
  const expectedBuf = Buffer.from(expected);
  const match = signatures.some((sig) => {
    const buf = Buffer.from(sig);
    return buf.length === expectedBuf.length && crypto.timingSafeEqual(buf, expectedBuf);
  });
  return match ? { ok: true } : { ok: false, reason: 'assinatura não confere' };
}
// Assina um payload como a Stripe faria (para teste local do dono, sem chave real).
function signWebhookPayload(payload, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const body = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
  const sig = crypto.createHmac('sha256', secret).update(timestampSec + '.' + body).digest('hex');
  return 't=' + timestampSec + ',v1=' + sig;
}

// ---------- form-encoding da API da Stripe (objetos aninhados) ----------
function flattenParams(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? prefix + '[' + k + ']' : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === 'object') flattenParams(item, key + '[' + i + ']', out);
        else if (item !== undefined && item !== null) out.append(key + '[' + i + ']', String(item));
      });
    } else if (typeof v === 'object') {
      flattenParams(v, key, out);
    } else if (typeof v === 'boolean') {
      out.append(key, v ? 'true' : 'false');
    } else {
      out.append(key, String(v));
    }
  }
  return out;
}

const PAYMENT_METHOD_TYPES = new Set(['card', 'pix', 'boleto', 'oxxo', 'link', 'paypal',
  'klarna', 'affirm', 'afterpay_clearpay', 'alipay', 'wechat_pay', 'eps', 'ideal',
  'sepa_debit', 'us_bank_account', 'cashapp', 'revolut_pay', 'mb_way', 'multibanco']);

function validReturnUrl(raw, field) {
  const url = String(raw || '').trim();
  if (!url) throw badRequest(field + ' é obrigatório (URL de retorno após o checkout)');
  let u;
  try { u = new URL(url); } catch (e) { throw badRequest(field + ' inválido: não é uma URL'); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    throw badRequest(field + ' precisa ser https:// (http só em localhost, para teste)');
  }
  if (u.hostname === 'example.com' || u.hostname.endsWith('.example.com')) {
    throw badRequest(field + ' não pode ser example.com — passe a URL real da sua página de sucesso/cancelamento');
  }
  return url;
}

function sanitizeMetadata(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw).slice(0, 20)) {
    const key = String(k).slice(0, 40);
    if (!key) continue;
    out[key] = String(v).slice(0, 500);
  }
  return out;
}

function createBilling(ctx, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const apiBase = opts.apiBase || API_BASE;
  const env = opts.env || process.env;
  const stripeFile = path.join(ctx.DATA_DIR, 'stripe.json');
  let statusCache = { at: 0, data: null };

  function readStore() {
    try { return JSON.parse(fs.readFileSync(stripeFile, 'utf8')); } catch (e) { return {}; }
  }
  function writeStore(obj) {
    fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
    require('./atomicjson').writeJsonAtomic(stripeFile, obj, 0o600);
  }
  function getKey() {
    const s = readStore();
    if (s.key) return { key: s.key, source: 'panel' };
    const envKey = env.STRIPE_SECRET_KEY || env.STRIPE_TEST_SECRET || '';
    if (envKey) return { key: envKey, source: 'env' };
    return { key: '', source: null };
  }
  function getWebhookSecret() {
    const s = readStore();
    if (s.webhook_secret) return { secret: s.webhook_secret, source: 'panel' };
    if (env.STRIPE_WEBHOOK_SECRET) return { secret: env.STRIPE_WEBHOOK_SECRET, source: 'env' };
    return { secret: '', source: null };
  }
  function keyMode(key) {
    if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) return 'live';
    if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return 'test';
    return null;
  }
  // Remove qualquer ocorrência de segredo de uma mensagem antes de responder/logar.
  function scrub(text) {
    let out = String(text || '');
    const { key } = getKey();
    const { secret } = getWebhookSecret();
    if (key) out = out.split(key).join('***');
    if (secret) out = out.split(secret).join('***');
    return out.replace(/(sk|rk|whsec)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_***')
      .replace(/whsec_[A-Za-z0-9]+/g, 'whsec_***');
  }

  async function stripeRequest(method, apiPath, params, extra = {}) {
    const { key } = getKey();
    if (!key) { const e = new Error('Stripe não conectada — conecte uma chave em Ajustes > Conexões'); e.status = 400; throw e; }
    const headers = {
      Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'),
      'Stripe-Version': STRIPE_VERSION,
    };
    let url = apiBase + apiPath;
    let body;
    if (method === 'GET') {
      const qs = flattenParams(params || {}).toString();
      if (qs) url += '?' + qs;
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = flattenParams(params || {}).toString();
      if (extra.idempotencyKey) headers['Idempotency-Key'] = String(extra.idempotencyKey).slice(0, 255);
    }
    let r;
    try {
      r = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(25000) });
    } catch (e) {
      const err = new Error(scrub('Falha ao falar com a Stripe: ' + e.message));
      err.status = 502;
      throw err;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(scrub((j.error && j.error.message) || ('Stripe: HTTP ' + r.status)));
      err.status = r.status === 401 ? 400 : 502;
      err.stripeCode = j.error && j.error.code;
      throw err;
    }
    return j;
  }

  async function status() {
    const { key, source } = getKey();
    const wh = getWebhookSecret();
    const base = { webhook_configured: !!wh.secret, webhook_secret_source: wh.source };
    if (!key) return { connected: false, configured: false, mode: null, livemode: false, source: null, ...base };
    if (Date.now() - statusCache.at < 60000 && statusCache.data) return { ...statusCache.data, ...base };
    try {
      const acct = await stripeRequest('GET', '/v1/account');
      const data = {
        connected: true, configured: true,
        mode: acct.livemode ? 'live' : 'test', livemode: !!acct.livemode,
        name: acct.display_name || (acct.settings && acct.settings.dashboard && acct.settings.dashboard.display_name) || acct.id,
        account_id: acct.id, currency: acct.default_currency || null,
        country: acct.country || null, source, ...base,
      };
      statusCache = { at: Date.now(), data };
      return data;
    } catch (e) {
      // Chave guardada mas a Stripe recusou/não respondeu: honesto, sem fingir conectado.
      return { connected: false, configured: true, mode: keyMode(key), livemode: keyMode(key) === 'live',
        source, error: scrub(e.message), ...base };
    }
  }

  async function syncCatalog(authUser) {
    const { key } = getKey();
    const livemode = keyMode(key) === 'live';
    async function listAll(apiPath) {
      const all = [];
      let startingAfter = null;
      for (let page = 0; page < 50; page++) {
        const params = { limit: 100 };
        if (startingAfter) params.starting_after = startingAfter;
        const j = await stripeRequest('GET', apiPath, params);
        const data = Array.isArray(j.data) ? j.data : [];
        all.push(...data);
        if (!j.has_more || !data.length) break;
        startingAfter = data[data.length - 1].id;
      }
      return all;
    }
    const products = await listAll('/v1/products');
    const prices = await listAll('/v1/prices');
    for (const p of products) {
      ctx.db.billingUpsertProduct({ stripe_id: p.id, name: p.name, description: p.description,
        active: p.active, livemode: !!p.livemode, metadata: p.metadata || null });
    }
    for (const p of prices) {
      ctx.db.billingUpsertPrice({ stripe_id: p.id, product_id: typeof p.product === 'string' ? p.product : (p.product && p.product.id),
        currency: p.currency, unit_amount: p.unit_amount, type: p.type,
        recurring_interval: p.recurring && p.recurring.interval,
        recurring_interval_count: p.recurring && p.recurring.interval_count,
        active: p.active, livemode: !!p.livemode, lookup_key: p.lookup_key });
    }
    const deactivatedProducts = ctx.db.billingDeactivateMissing('billing_products', products.map((p) => p.id), livemode);
    const deactivatedPrices = ctx.db.billingDeactivateMissing('billing_prices', prices.map((p) => p.id), livemode);
    ctx.audit(authUser, 'stripe_sync', null, 'ok',
      'mode=' + (livemode ? 'live' : 'test') + ' products=' + products.length + ' prices=' + prices.length);
    return { ok: true, mode: livemode ? 'live' : 'test', products: products.length, prices: prices.length,
      deactivated: { products: deactivatedProducts, prices: deactivatedPrices }, synced_at: ctx.db.billingLastSync() };
  }

  function ownerFromMetadata(obj) {
    const raw = obj && obj.metadata && obj.metadata.vps_owner_id;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  async function createCheckout(authUser, body) {
    const mode = body.mode === 'subscription' ? 'subscription' : body.mode === 'payment' ? 'payment' : null;
    if (!mode) throw badRequest("mode inválido: use 'subscription' (assinatura) ou 'payment' (pagamento único)");
    const successUrl = validReturnUrl(body.success_url, 'success_url');
    const cancelUrl = validReturnUrl(body.cancel_url, 'cancel_url');
    const isAdmin = authUser.role === 'admin';
    const quantity = Math.min(isAdmin ? 999 : 1, Math.max(1, Math.round(Number(body.quantity) || 1)));
    // Preço inventado na hora (price_data/regional) é ferramenta do dono:
    // usuário comum só compra price_id do catálogo sincronizado, senão ele
    // cria assinatura de qualquer valor/trial e destrava plano sem pagar.
    if (!isAdmin && !body.price_id) {
      const e = new Error('acesso negado pela política: compre um preço do catálogo (price_id)');
      e.status = 403; throw e;
    }

    // customer_id alheio e cupom/promoção também são só do admin (trial já
    // tem teto 7/30 e quantidade do comum é 1, acima).
    if (!isAdmin && (body.customer_id || body.allow_promotion_codes)) {
      const e = new Error('acesso negado pela política: customer_id e promoção são só do admin');
      e.status = 403; throw e;
    }
    let ownerId = authUser.id;
    if (body.owner_id !== undefined && Number(body.owner_id) !== authUser.id) {
      if (authUser.role !== 'admin') { const e = new Error('acesso negado pela política'); e.status = 403; throw e; }
      ownerId = Number(body.owner_id);
    }

    const metadata = { ...sanitizeMetadata(body.metadata), vps_owner_id: String(ownerId), vps_source: 'vps-android' };
    const lineItem = { quantity };
    let quote = null;
    if (body.price_id) {
      if (!/^price_[A-Za-z0-9]+$/.test(String(body.price_id))) throw badRequest('price_id inválido (ex: price_...)');
      lineItem.price = String(body.price_id);
    } else if (body.regional) {
      quote = regionalQuote(body.regional);
      const productName = String(body.regional.product_name || body.product_name || '').trim().slice(0, 250);
      if (!productName) throw badRequest('regional.product_name é obrigatório');
      lineItem.price_data = { currency: quote.currency, unit_amount: quote.unit_amount,
        product_data: { name: productName } };
      if (mode === 'subscription') {
        lineItem.price_data.recurring = { interval: validInterval(body.regional.recurring_interval || 'month'),
          interval_count: validIntervalCount(body.regional.recurring_interval_count) };
      }
      metadata.vps_region = quote.region;
      metadata.vps_country = quote.country;
    } else if (body.price_data) {
      const pd = body.price_data;
      const currency = String(pd.currency || '').toLowerCase();
      const unitAmount = Math.round(Number(pd.unit_amount));
      if (!/^[a-z]{3}$/.test(currency)) throw badRequest('price_data.currency inválido (ex: brl, gbp, usd)');
      if (!unitAmount || unitAmount <= 0) throw badRequest('price_data.unit_amount inválido (menor unidade da moeda)');
      const productName = String(pd.product_name || body.product_name || '').trim().slice(0, 250);
      if (!productName) throw badRequest('price_data.product_name é obrigatório');
      lineItem.price_data = { currency, unit_amount: unitAmount, product_data: { name: productName } };
      if (mode === 'subscription') {
        lineItem.price_data.recurring = { interval: validInterval(pd.recurring_interval || 'month'),
          interval_count: validIntervalCount(pd.recurring_interval_count) };
      }
    } else {
      throw badRequest('informe price_id, regional{...} ou price_data{...}');
    }

    const params = {
      mode,
      line_items: [lineItem],
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata,
      automatic_tax: { enabled: false }, // sem Stripe Tax, decisão do dono
    };
    if (body.payment_method_types !== undefined) {
      if (!Array.isArray(body.payment_method_types) || !body.payment_method_types.length) {
        throw badRequest('payment_method_types precisa ser uma lista não vazia (ou omita para métodos automáticos do Dashboard)');
      }
      const methods = body.payment_method_types.map((m) => String(m).toLowerCase());
      const invalid = methods.filter((m) => !PAYMENT_METHOD_TYPES.has(m));
      if (invalid.length) throw badRequest('método de pagamento não suportado: ' + invalid.join(', '));
      params.payment_method_types = methods;
    }
    if (body.customer_id) {
      if (!/^cus_[A-Za-z0-9]+$/.test(String(body.customer_id))) throw badRequest('customer_id inválido (ex: cus_...)');
      params.customer = String(body.customer_id);
    } else if (body.customer_email) {
      const email = String(body.customer_email).trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('customer_email inválido');
      params.customer_email = email;
      if (mode === 'payment') params.customer_creation = 'always';
    } else if (mode === 'payment') {
      params.customer_creation = 'always';
    }
    if (body.allow_promotion_codes) params.allow_promotion_codes = true;
    if (body.locale) params.locale = String(body.locale).slice(0, 10);
    if (mode === 'subscription') {
      params.subscription_data = { metadata };
      const trialDays = Math.round(Number(body.trial_days));
      // Trial com teto: 7 dias p/ usuário (padrão dos planos), 30 p/ admin.
      // Antes eram 730 — trial de 2 anos destravava o Master de graça.
      if (trialDays > 0) params.subscription_data.trial_period_days = Math.min(isAdmin ? 30 : 7, trialDays);
    } else {
      params.payment_intent_data = { metadata };
    }

    const idempotencyKey = body.idempotency_key
      ? String(body.idempotency_key).slice(0, 255)
      : 'vps-' + crypto.randomUUID();
    const session = await stripeRequest('POST', '/v1/checkout/sessions', params, { idempotencyKey });
    ctx.db.billingUpsertPayment({ stripe_id: session.id, kind: 'checkout_session',
      customer_id: typeof session.customer === 'string' ? session.customer : null,
      owner_id: ownerId, mode: session.mode, status: session.status,
      payment_status: session.payment_status, amount_total: session.amount_total,
      currency: session.currency, livemode: !!session.livemode });
    if (typeof session.customer === 'string') {
      ctx.db.billingUpsertCustomer({ stripe_id: session.customer, owner_id: ownerId,
        email: body.customer_email || null, livemode: !!session.livemode });
    }
    ctx.audit(authUser, 'stripe_checkout_create', session.id, 'ok',
      'mode=' + mode + ' livemode=' + !!session.livemode + (quote ? ' region=' + quote.region + ' currency=' + quote.currency : ''));
    return { id: session.id, url: session.url, mode: session.mode, livemode: !!session.livemode,
      amount_total: session.amount_total, currency: session.currency, quote };
  }
  function validInterval(raw) {
    const v = String(raw || 'month').toLowerCase();
    if (!['day', 'week', 'month', 'year'].includes(v)) throw badRequest('recurring_interval inválido (day, week, month ou year)');
    return v;
  }
  function validIntervalCount(raw) {
    const n = Math.round(Number(raw) || 1);
    if (n < 1 || n > 12) throw badRequest('recurring_interval_count inválido (1 a 12)');
    return n;
  }

  async function createPortalSession(authUser, body) {
    const customerId = String(body.customer_id || '');
    if (!/^cus_[A-Za-z0-9]+$/.test(customerId)) throw badRequest('customer_id inválido (ex: cus_...)');
    const returnUrl = validReturnUrl(body.return_url, 'return_url');
    const known = ctx.db.billingGetCustomer(customerId);
    if (authUser.role !== 'admin' && (!known || Number(known.owner_id) !== Number(authUser.id))) {
      const e = new Error('acesso negado pela política'); e.status = 403; throw e;
    }
    const session = await stripeRequest('POST', '/v1/billing_portal/sessions',
      { customer: customerId, return_url: returnUrl });
    ctx.audit(authUser, 'stripe_portal_create', customerId, 'ok', 'livemode=' + !!session.livemode);
    return { id: session.id, url: session.url, livemode: !!session.livemode };
  }

  // ---------- webhook: processamento idempotente ----------
  function subscriptionFields(sub, ownerHint) {
    const item = sub.items && Array.isArray(sub.items.data) ? sub.items.data[0] : null;
    const price = item && item.price ? item.price : null;
    return {
      stripe_id: sub.id,
      customer_id: typeof sub.customer === 'string' ? sub.customer : (sub.customer && sub.customer.id) || null,
      owner_id: ownerFromMetadata(sub) || ownerHint || null,
      status: sub.status || 'incomplete',
      price_id: price ? price.id : null,
      product_id: price ? (typeof price.product === 'string' ? price.product : price.product && price.product.id) : null,
      currency: price ? price.currency : sub.currency || null,
      amount: price ? price.unit_amount : null,
      // Versões novas da API movem o fim do período para o item da assinatura.
      current_period_end: sub.current_period_end || (item && item.current_period_end) || null,
      cancel_at_period_end: !!sub.cancel_at_period_end,
      livemode: !!sub.livemode,
    };
  }

  async function processEvent(event) {
    const obj = (event.data && event.data.object) || {};
    const livemode = !!event.livemode;
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired': {
        const ownerId = ownerFromMetadata(obj);
        const customerId = typeof obj.customer === 'string' ? obj.customer : (obj.customer && obj.customer.id) || null;
        if (customerId) {
          ctx.db.billingUpsertCustomer({ stripe_id: customerId, owner_id: ownerId,
            email: (obj.customer_details && obj.customer_details.email) || obj.customer_email || null,
            name: (obj.customer_details && obj.customer_details.name) || null, livemode });
        }
        ctx.db.billingUpsertPayment({ stripe_id: obj.id, kind: 'checkout_session', customer_id: customerId,
          owner_id: ownerId, mode: obj.mode, status: obj.status, payment_status: obj.payment_status,
          amount_total: obj.amount_total, currency: obj.currency, livemode });
        const subId = typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription && obj.subscription.id);
        if (subId) {
          // Busca o estado real da assinatura; se a API falhar, registra o
          // vínculo e o evento customer.subscription.* completa depois.
          try {
            const sub = await stripeRequest('GET', '/v1/subscriptions/' + encodeURIComponent(subId));
            ctx.db.billingUpsertSubscription(subscriptionFields(sub, ownerId));
          } catch (e) {
            ctx.db.billingUpsertSubscription({ stripe_id: subId, customer_id: customerId,
              owner_id: ownerId, status: 'incomplete', livemode });
          }
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const fields = subscriptionFields(obj, null);
        if (event.type === 'customer.subscription.deleted') fields.status = 'canceled';
        if (!fields.owner_id && fields.customer_id) {
          const cust = ctx.db.billingGetCustomer(fields.customer_id);
          if (cust) fields.owner_id = cust.owner_id;
        }
        ctx.db.billingUpsertSubscription(fields);
        break;
      }
      case 'customer.created':
      case 'customer.updated': {
        ctx.db.billingUpsertCustomer({ stripe_id: obj.id, owner_id: ownerFromMetadata(obj),
          email: obj.email || null, name: obj.name || null, livemode });
        break;
      }
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const subId = typeof obj.subscription === 'string' ? obj.subscription
          : (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.subscription) || null;
        if (subId) {
          const existing = ctx.db.billingGetSubscription(subId);
          if (event.type === 'invoice.payment_failed') {
            ctx.db.billingUpsertSubscription({ stripe_id: subId,
              customer_id: typeof obj.customer === 'string' ? obj.customer : null,
              owner_id: existing ? existing.owner_id : null, status: 'past_due', livemode });
          } else if (existing && ['past_due', 'unpaid', 'incomplete'].includes(existing.status)) {
            ctx.db.billingUpsertSubscription({ stripe_id: subId, customer_id: existing.customer_id,
              owner_id: existing.owner_id, status: 'active', livemode });
          }
        }
        break;
      }
      case 'charge.refunded':
      case 'charge.dispute.created':
      case 'charge.dispute.closed': {
        // Reembolso total ou chargeback: premium NÃO continua. Assinaturas
        // ativas/trial do cliente são canceladas localmente (o plano deriva
        // delas) e pagamentos deixam de contar como pagos. Reembolso parcial
        // não cancela assinatura (pode ser ajuste), mas marca o pagamento.
        let customerId = typeof obj.customer === 'string' ? obj.customer
          : (obj.customer && obj.customer.id) || null;
        // Dispute não traz customer, só o charge: busca o dono na Stripe.
        if (!customerId && typeof obj.charge === 'string') {
          try {
            const charge = await stripeRequest('GET', '/v1/charges/' + encodeURIComponent(obj.charge));
            customerId = typeof charge.customer === 'string' ? charge.customer : null;
          } catch (e) { /* sem chave/sem rede: evento fica registrado; sync/webhook de assinatura corrige */ }
        }
        const disputeLost = event.type === 'charge.dispute.closed' && obj.status !== 'lost';
        if (customerId && !disputeLost) {
          const amount = Number(obj.amount) || 0;
          const refunded = Number(obj.amount_refunded) || 0;
          const fullRefund = event.type !== 'charge.refunded' || obj.refunded === true ||
            (amount > 0 && refunded >= amount);
          ctx.db.billingMarkPaymentsRefunded(customerId);
          if (fullRefund) {
            for (const sub of ctx.db.billingListSubscriptionsByCustomer(customerId)) {
              if (['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(sub.status)) {
                ctx.db.billingSetSubscriptionStatus(sub.stripe_id, 'canceled');
              }
            }
          }
        }
        break;
      }
      default:
        break; // tipo desconhecido: registrado como processado, sem efeito
    }
  }

  function readRawBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 1024 * 1024) {
          const e = new Error('Corpo muito grande (máx. 1 MB)');
          e.status = 413;
          reject(e);
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  // Endpoint público: quem autentica é a assinatura, não a sessão do painel.
  async function webhookHandler(req, res) {
    const { secret } = getWebhookSecret();
    if (!secret) {
      ctx.audit(null, 'stripe_webhook', null, 'denied', 'webhook secret não configurado');
      return ctx.send(res, 503, { error: 'webhook não configurado — cole o signing secret (whsec_) em Ajustes > Conexões > Stripe' });
    }
    let raw;
    try { raw = await readRawBody(req); }
    catch (e) { return ctx.send(res, e.status || 400, { error: e.message }); }
    const verdict = verifyWebhookSignature(raw, req.headers['stripe-signature'], secret);
    if (!verdict.ok) {
      ctx.audit(null, 'stripe_webhook', null, 'denied', verdict.reason);
      return ctx.send(res, 400, { error: 'assinatura inválida: ' + verdict.reason });
    }
    let event;
    try { event = JSON.parse(raw.toString('utf8')); }
    catch (e) { return ctx.send(res, 400, { error: 'payload não é JSON válido' }); }
    if (!event.id || !event.type) return ctx.send(res, 400, { error: 'evento sem id/type' });
    if (ctx.db.billingEventSeen(event.id)) {
      return ctx.send(res, 200, { received: true, duplicate: true, type: event.type });
    }
    try {
      await processEvent(event);
    } catch (e) {
      // Não registra: a Stripe reenvia e tentamos de novo (idempotente).
      ctx.audit(null, 'stripe_webhook', event.type, 'fail', scrub(e.message));
      return ctx.send(res, 500, { error: 'falha ao processar evento — a Stripe vai reenviar' });
    }
    ctx.db.billingRecordEvent(event.id, event.type, !!event.livemode, 'processed');
    ctx.audit(null, 'stripe_webhook', event.type, 'ok', 'event=' + event.id + ' livemode=' + !!event.livemode);
    return ctx.send(res, 200, { received: true, type: event.type });
  }

  // ---------- rotas autenticadas ----------
  async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const isStripe = pathname.startsWith('/api/stripe/');
    const isBilling = pathname.startsWith('/api/billing/');
    if (!isStripe && !isBilling) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    const isAdmin = authUser.role === 'admin';
    const ownerFilter = isAdmin ? null : authUser.id;

    try {
      if (pathname === '/api/stripe/status' && req.method === 'GET') {
        ctx.send(res, 200, await status());
        return true;
      }
      if (pathname === '/api/stripe/connect' && req.method === 'POST') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        const body = await ctx.readBody(req);
        const key = String(body.key || '').trim();
        if (!keyMode(key)) {
          ctx.send(res, 400, { error: 'Chave inválida — use uma Secret key sk_test_ (testes) ou sk_live_ (produção)' });
          return true;
        }
        // Valida contra a API antes de guardar qualquer coisa.
        let acct;
        try {
          const r = await fetchImpl(apiBase + '/v1/account', {
            headers: { Authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'), 'Stripe-Version': STRIPE_VERSION },
            signal: AbortSignal.timeout(25000),
          });
          acct = await r.json().catch(() => ({}));
          if (!r.ok) {
            ctx.send(res, 400, { error: scrub((acct.error && acct.error.message) || ('Stripe: HTTP ' + r.status)) });
            return true;
          }
        } catch (e) {
          ctx.send(res, 502, { error: scrub('Falha ao falar com a Stripe: ' + e.message) });
          return true;
        }
        const prev = readStore();
        const livemode = !!acct.livemode;
        // O whsec_ é por endpoint e por modo: trocou test<->live, o antigo não vale.
        const keepWebhook = prev.webhook_secret && prev.livemode === livemode;
        writeStore({
          key, livemode,
          name: acct.display_name || acct.id, account_id: acct.id,
          currency: acct.default_currency || null,
          webhook_secret: keepWebhook ? prev.webhook_secret : undefined,
          connected_at: new Date().toISOString(),
        });
        statusCache = { at: 0, data: null };
        ctx.audit(authUser, 'stripe_connect', acct.id, 'ok', livemode ? 'LIVE' : 'test');
        ctx.send(res, 200, { connected: true, mode: livemode ? 'live' : 'test', livemode,
          name: acct.display_name || acct.id, account_id: acct.id, currency: acct.default_currency || null,
          webhook_configured: !!keepWebhook,
          warning: livemode ? 'ATENÇÃO: chave LIVE — pagamentos reais!' : null,
          webhook_secret_cleared: !!(prev.webhook_secret && !keepWebhook) });
        return true;
      }
      if (pathname === '/api/stripe/disconnect' && req.method === 'POST') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        try { fs.unlinkSync(stripeFile); } catch (e) {}
        statusCache = { at: 0, data: null };
        ctx.audit(authUser, 'stripe_disconnect', null, 'ok');
        ctx.send(res, 200, { ok: true });
        return true;
      }
      if (pathname === '/api/stripe/webhook-secret' && req.method === 'POST') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        const body = await ctx.readBody(req);
        const secret = String(body.secret || '').trim();
        if (!secret.startsWith('whsec_') || secret.length < 12) {
          ctx.send(res, 400, { error: 'Signing secret inválido — ele começa com whsec_ (Dashboard > Developers > Webhooks > seu endpoint)' });
          return true;
        }
        const store = readStore();
        store.webhook_secret = secret;
        writeStore(store);
        statusCache = { at: 0, data: null };
        ctx.audit(authUser, 'stripe_webhook_secret_set', null, 'ok');
        ctx.send(res, 200, { ok: true, webhook_configured: true });
        return true;
      }
      if (pathname === '/api/stripe/webhook-secret' && req.method === 'DELETE') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        const store = readStore();
        delete store.webhook_secret;
        writeStore(store);
        statusCache = { at: 0, data: null };
        ctx.audit(authUser, 'stripe_webhook_secret_delete', null, 'ok');
        ctx.send(res, 200, { ok: true, webhook_configured: false });
        return true;
      }
      if (pathname === '/api/stripe/sync' && req.method === 'POST') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        ctx.send(res, 200, await syncCatalog(authUser));
        return true;
      }
      if (pathname === '/api/stripe/checkout' && req.method === 'POST') {
        // Compat com o checkout avulso antigo {amount, currency, method, product}.
        const body = await ctx.readBody(req);
        if (body.mode || body.price_id || body.regional || body.price_data) {
          ctx.send(res, 200, await createCheckout(authUser, body));
          return true;
        }
        const amount = Math.round(Number(body.amount));
        if (!amount || amount <= 0) { ctx.send(res, 400, { error: 'Valor inválido (em centavos)' }); return true; }
        ctx.send(res, 200, await createCheckout(authUser, {
          mode: 'payment',
          price_data: { currency: String(body.currency || 'brl').toLowerCase(), unit_amount: amount,
            product_name: String(body.product || 'Produto MORAIS STORE') },
          payment_method_types: body.method ? [String(body.method)] : undefined,
          customer_email: body.customer_email,
          success_url: body.success_url, cancel_url: body.cancel_url,
          metadata: body.metadata,
        }));
        return true;
      }
      if (pathname === '/api/billing/products' && req.method === 'GET') {
        const st = await status();
        const livemode = st.configured ? st.livemode : null;
        ctx.send(res, 200, { products: ctx.db.billingListProducts(livemode),
          mode: st.mode, synced_at: ctx.db.billingLastSync() });
        return true;
      }
      if (pathname === '/api/billing/prices' && req.method === 'GET') {
        const st = await status();
        const livemode = st.configured ? st.livemode : null;
        ctx.send(res, 200, { prices: ctx.db.billingListPrices(livemode),
          mode: st.mode, synced_at: ctx.db.billingLastSync() });
        return true;
      }
      if (pathname === '/api/billing/quote' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        ctx.send(res, 200, regionalQuote(body));
        return true;
      }
      if (pathname === '/api/billing/checkout' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        ctx.send(res, 200, await createCheckout(authUser, body));
        return true;
      }
      if (pathname === '/api/billing/portal' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        ctx.send(res, 200, await createPortalSession(authUser, body));
        return true;
      }
      if (pathname === '/api/billing/subscriptions' && req.method === 'GET') {
        ctx.send(res, 200, { subscriptions: ctx.db.billingListSubscriptions(ownerFilter) });
        return true;
      }
      if (pathname === '/api/billing/customers' && req.method === 'GET') {
        ctx.send(res, 200, { customers: ctx.db.billingListCustomers(ownerFilter) });
        return true;
      }
      if (pathname === '/api/billing/payments' && req.method === 'GET') {
        ctx.send(res, 200, { payments: ctx.db.billingListPayments(ownerFilter) });
        return true;
      }
      if (pathname === '/api/billing/events' && req.method === 'GET') {
        if (!ctx.requireAdmin(authUser, res, pathname)) return true;
        ctx.send(res, 200, { events: ctx.db.billingListEvents(100) });
        return true;
      }
      ctx.send(res, 404, { error: 'Rota não encontrada: ' + pathname });
      return true;
    } catch (e) {
      ctx.send(res, e.status || 500, { error: scrub(e.message || 'Erro interno') });
      return true;
    }
  }

  return { handler, webhookHandler, status, syncCatalog, createCheckout, createPortalSession, processEvent, scrub };
}

module.exports = { createBilling, regionalQuote, verifyWebhookSignature, signWebhookPayload, flattenParams };
