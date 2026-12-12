'use strict';
/* Controle central de anuncios (MORAIS) — painel na VPS manda em todos os apps.
   Regras do Wenderson: so anuncio CARO (tier-1, GBP/EUR/USD), recompensa
   +20 min empilhavel, teto diario, ligar/desligar por app, estatisticas.
   HONESTO: sem rede aprovada (Google Ad Manager + dominio) roda em MODO
   TESTE rotulado e receita = 0. Receita so entra via callback SSV assinado
   da rede — nunca inventada. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TIER1_DEFAULT = ['GB','IE','US','CA','AU','NZ','DE','FR','NL','BE','CH','AT','SE','NO','DK','FI','LU','ES','IT','PT'];
const APPS_DEFAULT = {
  quadro:     { label: 'Quadro',      enabled: true,  rewardMinutes: 20, dailyCap: 10 },
  fabrica:    { label: 'Fábrica de Vídeos', enabled: true, rewardMinutes: 20, dailyCap: 10 },
  otimizador: { label: 'Otimizador',  enabled: true,  rewardMinutes: 20, dailyCap: 10 },
  bots:       { label: 'Bots',        enabled: true,  rewardMinutes: 20, dailyCap: 10 },
  'vps-link': { label: 'Link da VPS (tempo extra)', enabled: true, rewardMinutes: 20, dailyCap: 12 },
};

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function timingEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }

function createAds(ctx) {
  const cfgFile = path.join(ctx.DATA_DIR, 'ads.json');
  const ledgerFile = path.join(ctx.DATA_DIR, 'ads-ledger.json');
  function load(file, def) { return require('./atomicjson').readJsonWithBak(file, def); }
  function save(file, obj) { require('./atomicjson').writeJsonAtomic(file, obj, 0o600); }
  function config() {
    const c = load(cfgFile, {});
    return {
      enabled: c.enabled !== false,
      testMode: c.testMode !== false, // padrao teste ate rede aprovada
      network: { provider: (c.network && c.network.provider) || 'google-ad-manager', adUnitPath: (c.network && c.network.adUnitPath) || '', ssvSecretHash: (c.network && c.network.ssvSecretHash) || '' },
      tier1Only: c.tier1Only !== false,
      tier1Countries: Array.isArray(c.tier1Countries) && c.tier1Countries.length ? c.tier1Countries : TIER1_DEFAULT,
      currencies: ['GBP', 'EUR', 'USD'],
      apps: Object.assign(JSON.parse(JSON.stringify(APPS_DEFAULT)), c.apps || {}),
      appTokenHashes: c.appTokenHashes || {},
    };
  }
  function ledger() { const l = load(ledgerFile, { credits: [], txIds: [] }); if (!Array.isArray(l.credits)) l.credits = []; if (!Array.isArray(l.txIds)) l.txIds = []; return l; }
  function publicConfig(app) {
    const c = config(); const a = c.apps[app];
    if (!a) return null;
    return { app, label: a.label, enabled: c.enabled && a.enabled, testMode: c.testMode, rewardMinutes: a.rewardMinutes, dailyCap: a.dailyCap, tier1Only: c.tier1Only, tier1Countries: c.tier1Countries, currencies: c.currencies, network: { provider: c.network.provider, adUnitPath: c.network.adUnitPath } };
  }
  function stats() {
    const l = ledger(); const byApp = {}; let revenue = {};
    for (const cr of l.credits) {
      byApp[cr.app] = byApp[cr.app] || { views: 0, minutesGranted: 0, testViews: 0 };
      byApp[cr.app].views++; byApp[cr.app].minutesGranted += cr.minutes;
      if (cr.source === 'test') byApp[cr.app].testViews++;
      if (cr.revenue && cr.currency) revenue[cr.currency] = (revenue[cr.currency] || 0) + cr.revenue;
    }
    return { byApp, revenue, totalViews: l.credits.length, note: 'Receita só conta valor reportado pela rede via SSV assinado. Modo teste = receita zero, rotulado.' };
  }
  function grant({ app, userKey, country, source, revenue, currency, txId }) {
    const c = config(); const a = c.apps[app];
    if (!a) return { error: 'App desconhecido.', status: 404 };
    if (!c.enabled || !a.enabled) return { error: 'Anúncios desligados para este app no painel da VPS.', status: 403 };
    const cc = String(country || '').toUpperCase();
    if (c.tier1Only && cc && !c.tier1Countries.includes(cc)) return { error: 'Anúncio só é servido em país tier-1 (anúncio caro GBP/EUR/USD). País ' + cc + ' fora da lista.', status: 403 };
    const l = ledger();
    if (txId) { if (l.txIds.includes(txId)) return { error: 'Transação já usada (replay bloqueado).', status: 409 }; }
    const today = new Date().toISOString().slice(0, 10);
    const usedToday = l.credits.filter(x => x.app === app && x.userKey === String(userKey || 'anon').slice(0, 128) && x.createdAt.slice(0, 10) === today).length;
    if (usedToday >= a.dailyCap) return { error: 'Teto diário de anúncios atingido (' + a.dailyCap + '/dia).', status: 429 };
    const credit = { id: crypto.randomBytes(8).toString('hex'), app, userKey: String(userKey || 'anon').slice(0, 128), minutes: a.rewardMinutes, source, country: cc || null, revenue: source === 'ssv' ? (Number(revenue) || 0) : 0, currency: source === 'ssv' ? (currency || null) : null, createdAt: new Date().toISOString() };
    l.credits.push(credit); if (txId) l.txIds.push(String(txId).slice(0, 128));
    if (l.credits.length > 5000) l.credits = l.credits.slice(-5000);
    if (l.txIds.length > 5000) l.txIds = l.txIds.slice(-5000);
    save(ledgerFile, l);
    let link = null;
    if (app === 'vps-link' && ctx.extendTempLink) link = ctx.extendTempLink(a.rewardMinutes);
    return { ok: true, credit, link, testMode: c.testMode, message: source === 'test' ? 'Crédito de TESTE (sem receita): +' + a.rewardMinutes + ' min.' : '+' + a.rewardMinutes + ' min creditados.' };
  }

  async function handler(req, res, url, authUser) {
    const p = url.pathname;
    if (!p.startsWith('/api/ads/')) return false;
    const sendJson = (r, code, obj) => ctx.send(r, code, obj);
    const readBody = ctx.readBody;
    const isAdmin = Boolean(authUser && authUser.role === 'admin');
    const appAuth = () => { const c = config(); const t = req.headers['x-app-token'] || ''; const app = req.headers['x-app'] || url.searchParams.get('app') || ''; return app && c.appTokenHashes[app] && timingEq(sha(t), c.appTokenHashes[app]) ? app : null; };
    if (p === '/api/ads/config' && req.method === 'GET') { if (!isAdmin) return sendJson(res, 401, { error: 'Admin.' }), true; const c = config(); delete c.appTokenHashes; c.network = { provider: c.network.provider, adUnitPath: c.network.adUnitPath, ssvConfigured: !!c.network.ssvSecretHash }; return sendJson(res, 200, { config: c, stats: stats() }), true; }
    if (p === '/api/ads/config' && req.method === 'POST') {
      if (!isAdmin) return sendJson(res, 401, { error: 'Admin.' }), true;
      const b = await readBody(req); const c = config();
      if (typeof b.enabled === 'boolean') c.enabled = b.enabled;
      if (typeof b.testMode === 'boolean') c.testMode = b.testMode;
      if (typeof b.tier1Only === 'boolean') c.tier1Only = b.tier1Only;
      if (Array.isArray(b.tier1Countries)) c.tier1Countries = b.tier1Countries.map(x => String(x).toUpperCase().slice(0, 2)).filter(Boolean);
      if (b.network) { if (b.network.provider) c.network.provider = String(b.network.provider); if (typeof b.network.adUnitPath === 'string') c.network.adUnitPath = b.network.adUnitPath; if (b.network.ssvSecret) c.network.ssvSecretHash = sha(b.network.ssvSecret); }
      if (b.apps) for (const [k, v] of Object.entries(b.apps)) if (c.apps[k]) { if (typeof v.enabled === 'boolean') c.apps[k].enabled = v.enabled; if (v.rewardMinutes) c.apps[k].rewardMinutes = Math.max(1, Math.min(240, Number(v.rewardMinutes))); if (v.dailyCap) c.apps[k].dailyCap = Math.max(0, Math.min(100, Number(v.dailyCap))); }
      save(cfgFile, c); ctx.audit(authUser, 'ads_config', null, 'ok');
      return sendJson(res, 200, { ok: true }), true;
    }
    if (p === '/api/ads/app-token' && req.method === 'POST') {
      if (!isAdmin) return sendJson(res, 401, { error: 'Admin.' }), true;
      const b = await readBody(req); const c = config(); if (!c.apps[b.app]) return sendJson(res, 404, { error: 'App desconhecido.' }), true;
      const token = crypto.randomBytes(24).toString('base64url'); c.appTokenHashes[b.app] = sha(token); save(cfgFile, c);
      return sendJson(res, 200, { ok: true, app: b.app, token, note: 'Guarde no servidor do app (variável de ambiente). Não aparece de novo.' }), true;
    }
    const cfgMatch = p.match(/^\/api\/ads\/config\/([a-z-]+)$/);
    if (cfgMatch && req.method === 'GET') {
      const app = cfgMatch[1];
      if (!isAdmin && appAuth() !== app) return sendJson(res, 401, { error: 'Token do app necessário (x-app + x-app-token).' }), true;
      const pc = publicConfig(app); if (!pc) return sendJson(res, 404, { error: 'App desconhecido.' }), true;
      return sendJson(res, 200, pc), true;
    }
    if (p === '/api/ads/claim' && req.method === 'POST') {
      const b = await readBody(req); const c = config();
      if (!c.testMode) return sendJson(res, 403, { error: 'Modo live: crédito só via callback SSV assinado da rede de anúncios.' }), true;
      if (!isAdmin && appAuth() !== b.app && b.app !== 'vps-link') return sendJson(res, 401, { error: 'Token do app necessário.' }), true;
      // IP só pelo resolvedor confiável do servidor: x-forwarded-for cru é
      // forjável e furava o teto diário (rodar o header = +20 min infinito).
      const ip = ctx.getClientIp ? ctx.getClientIp(req) : (req.socket && req.socket.remoteAddress);
      const r = grant({ app: b.app, userKey: b.app === 'vps-link' ? (ip || 'anon') : b.userKey, country: b.country, source: 'test' });
      return sendJson(res, r.status || 200, r), true;
    }
    if (p === '/api/ads/ssv' && (req.method === 'GET' || req.method === 'POST')) {
      // Callback server-to-server da rede. Assinatura HMAC-SHA256 do corpo/query
      // com o segredo SSV (hash guardado). Google Ad Manager em produção usa
      // chaves públicas ECDSA — o adaptador da rede assina aqui; replay bloqueado.
      const c = config();
      if (c.testMode) return sendJson(res, 403, { error: 'SSV recusado em modo teste.' }), true;
      const params = Object.fromEntries(url.searchParams.entries());
      const sig = params.signature || req.headers['x-ssv-signature'] || '';
      const payload = [params.app, params.user_key, params.transaction_id, params.country, params.revenue, params.currency].join('|');
      const expected = crypto.createHmac('sha256', c.network.ssvSecretHash).update(payload).digest('hex');
      if (!c.network.ssvSecretHash || !timingEq(sig, expected)) return sendJson(res, 401, { error: 'Assinatura SSV inválida.' }), true;
      const r = grant({ app: params.app, userKey: params.user_key, country: params.country, source: 'ssv', revenue: params.revenue, currency: params.currency, txId: params.transaction_id });
      return sendJson(res, r.status || 200, r), true;
    }
    if (p === '/api/ads/stats' && req.method === 'GET') { if (!isAdmin) return sendJson(res, 401, { error: 'Admin.' }), true; return sendJson(res, 200, stats()), true; }
    ctx.send(res, 404, { error: 'Rota não encontrada: ' + p }); return true;
  }
  return { handler, config, publicConfig, stats, grant };
}
module.exports = { createAds, TIER1_DEFAULT, APPS_DEFAULT };
