'use strict';
// Usuários por produto — registro central das contas dos apps (Fábrica, Quadro,
// Otimizador, Bots, Loja). REGRA: senha nunca é guardada nem mostrada em texto
// puro. Os apps guardam só hash scrypt; aqui guardamos só metadados da conta
// (login, produto, plano, datas, status). Reset gera senha temporária mostrada
// UMA vez ao admin e envia ao app apenas salt+hash scrypt para ele adotar.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomic, readJsonWithBak } = require('./atomicjson');

const PRODUCTS = ['fabrica', 'quadro', 'otimizador', 'bots', 'loja'];
const PRODUCT_LABELS = { fabrica: 'Fábrica de Vídeos', quadro: 'Quadro', otimizador: 'Otimizador', bots: 'Bots', loja: 'Loja' };

function createProductUsers(ctx) {
  const { send, readBody, requireAdmin, audit, DATA_DIR, db, sec } = ctx;
  const FILE = path.join(DATA_DIR, 'product-users.json');
  const TOKEN_FILE = path.join(DATA_DIR, 'product-users-token.txt');

  function load() {
    // Corrompido não vira vazio: cai para o .bak da escrita atômica.
    const d = readJsonWithBak(FILE, null);
    if (!d) return { accounts: [], commands: [] };
    return { accounts: Array.isArray(d.accounts) ? d.accounts : [], commands: Array.isArray(d.commands) ? d.commands : [] };
  }
  function save(d) {
    // Lixeira: conta excluída só some de vez depois de 30 dias.
    const cutoff = Date.now() - 30 * 86400000;
    d.accounts = d.accounts.filter((a) => !(a.deletedAt && a.deletedAt < cutoff));
    writeJsonAtomic(FILE, d, 0o600);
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
      plan: a.plan || 'free', status: a.deletedAt ? 'excluido' : (a.status || 'ativo'),
      deletedAt: a.deletedAt || null, deletedBy: a.deletedBy || null,
      createdAt: a.createdAt || null, lastLoginAt: a.lastLoginAt || null, updatedAt: a.updatedAt || null,
    };
  }

  async function handler(req, res, u, authUser) {
    const pathname = u.pathname;

    // --- CONTA ÚNICA VPS + apps: mesma conta/senha nos dois lados ---
    // O app (Fábrica) pergunta aqui se usuário+senha conferem com a conta
    // criada na VPS, e cria a conta aqui quando ela nasce no app. Senha só
    // trafega app->VPS na rede local com token de serviço; guardamos hash.
    const unifiedPaths = ['/api/product-users/verify-login', '/api/product-users/create-account', '/api/product-users/change-password'];
    if (unifiedPaths.includes(pathname) && req.method === 'POST') {
      if (!tokenOk(req)) return send(res, 401, { error: 'token inválido' }), true;
      if (!db || !sec) return send(res, 503, { error: 'conta única indisponível nesta VPS' }), true;
      const body = await readBody(req);
      const usernameRaw = clean(body.username, 64).replace(/^@/, '');
      const password = String(body.password || '');
      const findUser = (name) => {
        const exact = db.getUserByUsername(name);
        if (exact) return exact;
        const pub = (db.listUsers() || []).find((u) => String(u.username).toLowerCase() === String(name).toLowerCase());
        return pub ? db.getUserByUsername(pub.username) : null;
      };
      if (pathname.endsWith('/verify-login')) {
        const user = usernameRaw ? findUser(usernameRaw) : null;
        const ok = user ? sec.verifyPassword(password, user.password_hash) : sec.verifyDummyPassword(password || 'x');
        audit(null, 'unified_login_verify', usernameRaw || null, ok && user ? 'ok' : 'fail');
        if (!user || !ok) return send(res, 401, { ok: false, error: 'usuário ou senha inválidos' }), true;
        return send(res, 200, { ok: true, user: { id: user.id, username: user.username, role: user.role } }), true;
      }
      if (pathname.endsWith('/create-account')) {
        if (!sec.validateUsername(usernameRaw)) return send(res, 400, { ok: false, error: 'Usuário inválido para a VPS (3 a 32: letras, números, . _ -)' }), true;
        const existing = findUser(usernameRaw);
        if (existing) {
          const ok = sec.verifyPassword(password, existing.password_hash);
          if (!ok) return send(res, 409, { ok: false, error: 'Essa conta já existe na VPS com outra senha. Entre com a senha dela.' }), true;
          return send(res, 200, { ok: true, existed: true, user: { id: existing.id, username: existing.username, role: existing.role } }), true;
        }
        const pwErr = sec.validatePassword(password);
        if (pwErr) return send(res, 400, { ok: false, error: pwErr + ' (regra da conta única VPS + Fábrica)' }), true;
        const u = db.createUser(usernameRaw, sec.hashPassword(password), 'user');
        audit(null, 'unified_account_create', usernameRaw, 'ok', 'criada pelo app ' + clean(body.product, 40));
        return send(res, 201, { ok: true, existed: false, user: { id: u.id, username: usernameRaw, role: 'user' } }), true;
      }
      // change-password: exige senha atual, troca nos dois lados
      const user = usernameRaw ? findUser(usernameRaw) : null;
      const current = String(body.currentPassword || '');
      const next = String(body.newPassword || '');
      if (!user || !sec.verifyPassword(current, user.password_hash)) {
        return send(res, 401, { ok: false, error: 'senha atual incorreta' }), true;
      }
      const pwErr = sec.validatePassword(next);
      if (pwErr) return send(res, 400, { ok: false, error: pwErr }), true;
      db.updateUserPassword(user.id, sec.hashPassword(next));
      db.deleteSessionsForUser(user.id, null);
      audit(null, 'unified_password_change', user.username, 'ok');
      return send(res, 200, { ok: true }), true;
    }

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
      // Teto de contas registradas: token vazado/robô não enche o disco nem
      // torna o JSON impossível de ler. Conta existente continua atualizando.
      if (!acc && d.accounts.length >= 20000) {
        return send(res, 429, { error: 'limite de contas registradas atingido (20000) — fale com o admin da VPS' }), true;
      }
      if (!acc) {
        acc = { id: 'pu_' + crypto.randomBytes(6).toString('hex'), product, appAccountId, createdAt: body.createdAt || now, status: 'ativo', plan: 'free' };
        d.accounts.push(acc);
      }
      acc.login = login;
      acc.email = clean(body.email, 200).toLowerCase();
      acc.name = clean(body.name, 120);
      // Mass assignment barrado: plano/status só da lista conhecida (o
      // registro é espelho de exibição; direito de uso quem decide é o app
      // com o pagamento dele — nunca um campo livre vindo do cliente).
      const PLANS = ['free', 'essencial', 'pro', 'master', 'basico', 'premium', 'lite'];
      const plan = clean(body.plan, 40).toLowerCase();
      if (plan && PLANS.includes(plan)) acc.plan = plan;
      const status = clean(body.status, 40).toLowerCase();
      if (status && ['ativo', 'bloqueado', 'inativo'].includes(status) && acc.status !== 'bloqueado') acc.status = status;
      if (body.event === 'login' || body.event === 'register') acc.lastLoginAt = now;
      if (acc.deletedAt && body.event === 'register') { acc.deletedAt = null; acc.deletedBy = null; acc.status = 'ativo'; }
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
      // Reset vencido (15 min) nunca é entregue: senha temporária não fica
      // esperando para sempre na fila.
      const before = d.commands.length;
      d.commands = d.commands.filter((c) => !(c.action === 'reset' && c.expiresAt && c.expiresAt <= Date.now() && !c.ackedAt));
      if (d.commands.length !== before) save(d);
      return send(res, 200, { ok: true, commands: d.commands.filter((c) => c.product === product && !c.ackedAt) }), true;
    }
    if (pathname === '/api/product-users/commands/ack' && req.method === 'POST') {
      if (!tokenOk(req)) return send(res, 401, { error: 'token inválido' }), true;
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 1000).map(String) : [];
      const product = clean(body.product, 40).toLowerCase();
      const d = load();
      let n = 0;
      // Ack só do próprio produto e comando confirmado some na hora (uso
      // único; o hash da senha temporária não fica guardado por dias).
      d.commands = d.commands.filter((c) => {
        if (ids.includes(c.id) && !c.ackedAt && (!product || c.product === product)) { n++; return false; }
        return !c.ackedAt;
      });
      save(d);
      return send(res, 200, { ok: true, acked: n }), true;
    }

    // --- painel (só admin) ---
    if (pathname === '/api/product-users' && req.method === 'GET') {
      if (!requireAdmin(authUser, res, pathname)) return true;
      const product = clean(u.searchParams.get('product'), 40).toLowerCase();
      const q = clean(u.searchParams.get('q'), 100).toLowerCase();
      const d = load();
      const showDeleted = u.searchParams.get('incluirExcluidos') === '1';
      let list = d.accounts.filter((a) => showDeleted || !a.deletedAt).map(publicAccount);
      if (product && product !== 'todos') list = list.filter((a) => a.product === product);
      if (q) list = list.filter((a) => (a.login + ' ' + a.email + ' ' + a.name).toLowerCase().includes(q));
      list.sort((a, b) => (b.lastLoginAt || b.createdAt || 0) - (a.lastLoginAt || a.createdAt || 0));
      const counts = {};
      for (const p of PRODUCTS) counts[p] = d.accounts.filter((a) => a.product === p && !a.deletedAt).length;
      // Paginado: a tela nunca baixa a base inteira de contas.
      const total = list.length;
      let limit = parseInt(u.searchParams.get('limit') || '200', 10);
      if (!Number.isFinite(limit) || limit < 1) limit = 200;
      limit = Math.min(limit, 1000);
      let offset = parseInt(u.searchParams.get('offset') || '0', 10);
      if (!Number.isFinite(offset) || offset < 0) offset = 0;
      return send(res, 200, { ok: true, accounts: list.slice(offset, offset + limit), total, limit, offset, counts, products: PRODUCTS.map((p) => ({ id: p, label: PRODUCT_LABELS[p] })) }), true;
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
      // Bloquear/resetar/excluir derruba as sessões da conta no app.
      if (action === 'block' || action === 'reset' || action === 'delete') cmd.revokeSessions = true;
      if (action === 'block') acc.status = 'bloqueado';
      else if (action === 'unblock') acc.status = 'ativo';
      else if (action === 'reset') {
        // Sem link e sem Host: temporária forte, mostrada 1x ao admin,
        // expira em 15 min se o app não aplicar, uso único via ack.
        tempPassword = crypto.randomBytes(12).toString('base64url');
        const salt = crypto.randomBytes(16).toString('hex');
        cmd.salt = salt;
        cmd.passwordHash = crypto.scryptSync(tempPassword, salt, 64).toString('hex');
        cmd.expiresAt = Date.now() + 15 * 60 * 1000;
      } else if (action === 'delete') {
        if (body.confirm !== true) return send(res, 400, { error: 'exclusão exige confirmação explícita: envie {"confirm": true}. Nada foi alterado.' }), true;
        // Soft delete: lixeira por 30 dias, restaurável (action=restore).
        acc.deletedAt = Date.now();
        acc.deletedBy = (authUser && authUser.username) || null;
        acc.status = 'excluido';
      } else if (action === 'restore') {
        acc.deletedAt = null; acc.deletedBy = null; acc.status = 'ativo';
      } else return send(res, 400, { error: 'ação inválida: block, unblock, reset, delete ou restore' }), true;
      acc.updatedAt = Date.now();
      d.commands.push(cmd);
      save(d);
      audit(authUser, 'product_users_' + action, acc.product + ':' + acc.login, 'ok');
      return send(res, 200, {
        ok: true, action, account: publicAccount(acc),
        ...(action === 'delete' ? { note: 'Conta na lixeira por 30 dias — restaurável com action=restore.' } : {}),
        ...(tempPassword ? { tempPassword, note: 'Senha temporária — mostre uma vez para a pessoa e peça para trocar. Ela não fica guardada aqui.' } : {}),
      }), true;
    }
    return false;
  }

  return { handler, PRODUCTS, PRODUCT_LABELS, _load: load, _save: save, _serviceToken: serviceToken };
}

module.exports = { createProductUsers, PRODUCTS, PRODUCT_LABELS };
