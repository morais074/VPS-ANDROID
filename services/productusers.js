'use strict';
// Usuários por produto — registro central das contas dos apps (Fábrica, Quadro,
// Otimizador, Bots, Loja). REGRA: senha nunca é guardada nem mostrada em texto
// puro. Os apps guardam só hash scrypt; aqui guardamos só metadados da conta
// (login, produto, plano, datas, status). Reset gera senha temporária mostrada
// UMA vez ao admin e envia ao app apenas salt+hash scrypt para ele adotar.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRODUCTS = ['fabrica', 'quadro', 'otimizador', 'bots', 'loja'];
const PRODUCT_LABELS = { fabrica: 'Fábrica de Vídeos', quadro: 'Quadro', otimizador: 'Otimizador', bots: 'Bots', loja: 'Loja' };

function createProductUsers(ctx) {
  const { send, readBody, requireAdmin, audit, DATA_DIR } = ctx;
  const FILE = path.join(DATA_DIR, 'product-users.json');
  const TOKEN_FILE = path.join(DATA_DIR, 'product-users-token.txt');

  function load() {
    try {
      const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return { accounts: Array.isArray(d.accounts) ? d.accounts : [], commands: Array.isArray(d.commands) ? d.commands : [] };
    } catch (e) { return { accounts: [], commands: [] }; }
  }
  function save(d) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(d, null, 2), 'utf8');
    try { fs.chmodSync(FILE, 0o600); } catch (e) {}
  }
  function serviceToken() {
    const fromEnv = String(process.env.VPS_USERS_TOKEN || '').trim();
    if (fromEnv) return fromEnv;
    try {
      const saved = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (saved) return saved;
    } catch (e) {}
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(TOKEN_FILE, generated, { mode: 0o600 });
      try { fs.chmodSync(TOKEN_FILE, 0o600); } catch (e) {}
    } catch (e) {}
    return generated;
  }
  function tokenOk(req) {
    const given = String(req.headers['x-vps-users-token'] || '');
    const expected = serviceToken();
    if (!given || given.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  }
  const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max || 200);
  function publicAccount(a) {
    return {
      id: a.id, product: a.product, productLabel: PRODUCT_LABELS[a.product] || a.product,
      appAccountId: a.appAccountId, login: a.login, email: a.email, name: a.name,
      plan: a.plan || 'free', status: a.status || 'ativo',
      createdAt: a.createdAt || null, lastLoginAt: a.lastLoginAt || null, updatedAt: a.updatedAt || null,
    };
  }

  async function handler(req, res, u, authUser) {
    const pathname = u.pathname;

    // --- ingestão dos apps (token de serviço) ---
    if (pathname === '/api/product-users/events' && req.method === 'POST') {
      if (!tokenOk(req)) { audit(null, 'product_users_event', null, 'denied', 'token de serviço inválido'); return send(res, 401, { error: 'token inválido' }), true; }
      const body = await readBody(req);
      const product = clean(body.product, 40).toLowerCase();
      if (!PRODUCTS.includes(product)) return send(res, 400, { error: 'produto inválido: ' + PRODUCTS.join(', ') }), true;
      const appAccountId = clean(body.appAccountId, 120);
      const login = clean(body.login || body.email || body.handle, 200);
      if (!appAccountId || !login) return send(res, 400, { error: 'appAccountId e login são obrigatórios' }), true;
      // Nunca aceitar senha/hash vindos do app neste registro.
      const d = load();
      const now = Date.now();
      let acc = d.accounts.find((a) => a.product === product && a.appAccountId === appAccountId);
      if (!acc) {
        acc = { id: 'pu_' + crypto.randomBytes(6).toString('hex'), product, appAccountId, createdAt: body.createdAt || now, status: 'ativo', plan: 'free' };
        d.accounts.push(acc);
      }
      acc.login = login;
      acc.email = clean(body.email, 200).toLowerCase();
      acc.name = clean(body.name, 120);
      if (body.plan) acc.plan = clean(body.plan, 40);
      if (body.status && acc.status !== 'bloqueado') acc.status = clean(body.status, 40);
      if (body.event === 'login' || body.event === 'register') acc.lastLoginAt = now;
      if (body.createdAt && !acc.createdAt) acc.createdAt = body.createdAt;
      acc.updatedAt = now;
      save(d);
      audit(null, 'product_users_' + clean(body.event || 'sync', 30), product + ':' + login, 'ok');
      return send(res, 200, { ok: true, account: publicAccount(acc) }), true;
    }

    // --- comandos pendentes para o app aplicar (token de serviço) ---
    if (pathname === '/api/product-users/commands' && req.method === 'GET') {
      if (!tokenOk(req)) return send(res, 401, { error: 'token inválido' }), true;
      const product = clean(u.searchParams.get('product'), 40).toLowerCase();
      const d = load();
      return send(res, 200, { ok: true, commands: d.commands.filter((c) => c.product === product && !c.ackedAt) }), true;
    }
    if (pathname === '/api/product-users/commands/ack' && req.method === 'POST') {
      if (!tokenOk(req)) return send(res, 401, { error: 'token inválido' }), true;
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const d = load();
      let n = 0;
      for (const c of d.commands) if (ids.includes(c.id) && !c.ackedAt) { c.ackedAt = Date.now(); n++; }
      d.commands = d.commands.filter((c) => !c.ackedAt || Date.now() - c.ackedAt < 7 * 864e5);
      save(d);
      return send(res, 200, { ok: true, acked: n }), true;
    }

    // --- painel (só admin) ---
    if (pathname === '/api/product-users' && req.method === 'GET') {
      if (!requireAdmin(authUser, res, pathname)) return true;
      const product = clean(u.searchParams.get('product'), 40).toLowerCase();
      const q = clean(u.searchParams.get('q'), 100).toLowerCase();
      const d = load();
      let list = d.accounts.map(publicAccount);
      if (product && product !== 'todos') list = list.filter((a) => a.product === product);
      if (q) list = list.filter((a) => (a.login + ' ' + a.email + ' ' + a.name).toLowerCase().includes(q));
      list.sort((a, b) => (b.lastLoginAt || b.createdAt || 0) - (a.lastLoginAt || a.createdAt || 0));
      const counts = {};
      for (const p of PRODUCTS) counts[p] = d.accounts.filter((a) => a.product === p).length;
      return send(res, 200, { ok: true, accounts: list, counts, products: PRODUCTS.map((p) => ({ id: p, label: PRODUCT_LABELS[p] })) }), true;
    }
    if (pathname === '/api/product-users/config' && req.method === 'GET') {
      if (!requireAdmin(authUser, res, pathname)) return true;
      return send(res, 200, {
        ok: true, token: serviceToken(),
        how: 'No app: VPS_USERS_URL=http://<endereço-da-vps>:8080 e VPS_USERS_TOKEN=<token>. A senha das pessoas nunca vem para cá — só login, produto, plano e datas.',
      }), true;
    }
    const m = pathname.match(/^\/api\/product-users\/([\w-]+)\/action$/);
    if (m && req.method === 'POST') {
      if (!requireAdmin(authUser, res, pathname)) return true;
      const body = await readBody(req);
      const action = clean(body.action, 30);
      const d = load();
      const acc = d.accounts.find((a) => a.id === m[1]);
      if (!acc) return send(res, 404, { error: 'conta não encontrada' }), true;
      const cmd = { id: 'cmd_' + crypto.randomBytes(6).toString('hex'), product: acc.product, appAccountId: acc.appAccountId, action, at: Date.now(), ackedAt: null };
      let tempPassword = null;
      if (action === 'block') acc.status = 'bloqueado';
      else if (action === 'unblock') acc.status = 'ativo';
      else if (action === 'reset') {
        tempPassword = crypto.randomBytes(9).toString('base64url');
        const salt = crypto.randomBytes(16).toString('hex');
        cmd.salt = salt;
        cmd.passwordHash = crypto.scryptSync(tempPassword, salt, 64).toString('hex');
      } else if (action === 'delete') {
        d.accounts = d.accounts.filter((a) => a.id !== acc.id);
      } else return send(res, 400, { error: 'ação inválida: block, unblock, reset ou delete' }), true;
      acc.updatedAt = Date.now();
      d.commands.push(cmd);
      save(d);
      audit(authUser, 'product_users_' + action, acc.product + ':' + acc.login, 'ok');
      return send(res, 200, {
        ok: true, action, account: action === 'delete' ? null : publicAccount(acc),
        ...(tempPassword ? { tempPassword, note: 'Senha temporária — mostre uma vez para a pessoa e peça para trocar. Ela não fica guardada aqui.' } : {}),
      }), true;
    }
    return false;
  }

  return { handler, PRODUCTS, PRODUCT_LABELS, _load: load, _save: save, _serviceToken: serviceToken };
}

module.exports = { createProductUsers, PRODUCTS, PRODUCT_LABELS };
