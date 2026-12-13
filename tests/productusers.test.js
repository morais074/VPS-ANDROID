'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { createProductUsers } = require('../services/productusers');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-'));
let last = null;
// db/sec falsos p/ conta única (mesma interface que o server.js injeta).
const fakeUsers = new Map(); let fakeSeq = 0;
const fakeDb = {
  getUserByUsername: (name) => fakeUsers.get(name) || null,
  listUsers: () => [...fakeUsers.values()].map((u) => ({ id: u.id, username: u.username, role: u.role })),
  createUser: (username, passwordHash, role) => { const u = { id: ++fakeSeq, username, password_hash: passwordHash, role }; fakeUsers.set(username, u); return u; },
  updateUserPassword: (id, passwordHash) => { for (const u of fakeUsers.values()) if (u.id === id) u.password_hash = passwordHash; },
  deleteSessionsForUser: () => {},
};
const fakeSec = {
  hashPassword: (pw) => 'hash:' + pw,
  verifyPassword: (pw, stored) => stored === 'hash:' + pw,
  verifyDummyPassword: () => false,
  validateUsername: (u) => /^[A-Za-z0-9._-]{3,32}$/.test(u),
  validatePassword: (pw) => (typeof pw === 'string' && pw.length >= 8 && /[A-Za-z]/.test(pw) && /[0-9]/.test(pw) ? null : 'senha fraca'),
};
const ctx = {
  send: (res, code, obj) => { last = { code, obj }; },
  readBody: async (req) => req._body || {},
  requireAdmin: (u, res) => { if (u && u.role === 'admin') return true; last = { code: 403, obj: {} }; return false; },
  audit: () => {}, DATA_DIR: dir, db: fakeDb, sec: fakeSec,
};
const svc = createProductUsers(ctx);
const admin = { id: 1, username: 'dono', role: 'admin' };
const tok = svc._serviceToken();
const req = (method, url, body, headers) => ({ method, headers: headers || {}, _body: body });
(async () => {
  let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
  // sem token: recusado
  await svc.handler(req('POST', '/api/product-users/events', { product: 'fabrica', appAccountId: 'a1', login: 'ana@x.com' }), {}, new URL('http://x/api/product-users/events'), null);
  ok(last.code === 401, 'evento sem token recusado');
  // registra em 2 produtos
  for (const [product, login] of [['fabrica', 'ana@x.com'], ['quadro', 'prof@escola.com'], ['fabrica', 'bia@x.com']]) {
    await svc.handler(req('POST', '/api/product-users/events', { product, event: 'register', appAccountId: login, login, email: login, name: 'Teste', plan: 'free', password: 'NAO-DEVE-GUARDAR' }, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/events'), null);
    ok(last.code === 200, 'registra ' + product + ' ' + login);
  }
  const raw = fs.readFileSync(path.join(dir, 'product-users.json'), 'utf8');
  ok(!raw.includes('NAO-DEVE-GUARDAR') && !raw.includes('password'), 'senha nunca guardada no registro');
  // lista separada por produto + busca
  await svc.handler(req('GET', '/api/product-users?product=fabrica'), {}, new URL('http://x/api/product-users?product=fabrica'), admin);
  ok(last.obj.accounts.length === 2 && last.obj.counts.quadro === 1, 'lista separada por produto');
  await svc.handler(req('GET', '/api/product-users?q=prof'), {}, new URL('http://x/api/product-users?q=prof'), admin);
  ok(last.obj.accounts.length === 1, 'busca funciona');
  const id = last.obj.accounts[0].id;
  // bloquear, reset (temp uma vez, comando só hash), excluir
  await svc.handler(req('POST', '/x', { action: 'block' }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(last.obj.account.status === 'bloqueado', 'bloquear');
  await svc.handler(req('POST', '/x', { action: 'reset' }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(Boolean(last.obj.tempPassword), 'reset mostra temporária uma vez');
  const raw2 = fs.readFileSync(path.join(dir, 'product-users.json'), 'utf8');
  ok(!raw2.includes(last.obj.tempPassword), 'temporária não fica guardada (só hash no comando)');
  // comandos para o app + ack
  await svc.handler(req('GET', '/x', null, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/commands?product=quadro'), null);
  ok(last.obj.commands.length === 2 && last.obj.commands[1].passwordHash, 'comandos pendentes com hash');
  const ids = last.obj.commands.map((c) => c.id);
  await svc.handler(req('POST', '/x', { ids }, { 'x-vps-users-token': tok }), {}, new URL('http://x/api/product-users/commands/ack'), null);
  ok(last.obj.acked === 2, 'ack dos comandos');
  await svc.handler(req('POST', '/x', { action: 'delete' }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(/confirma/.test(last.obj.error || ''), 'excluir sem confirmação é recusado');
  await svc.handler(req('POST', '/x', { action: 'delete', confirm: true }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(last.obj.account && last.obj.account.status === 'excluido' && last.obj.account.deletedAt, 'excluir vai para a lixeira (soft delete)');
  await svc.handler(req('GET', '/x', null), {}, new URL('http://x/api/product-users'), admin);
  ok(!last.obj.accounts.some((a) => a.id === id), 'excluída some da lista');
  await svc.handler(req('POST', '/x', { action: 'restore' }), {}, new URL('http://x/api/product-users/' + id + '/action'), admin);
  ok(last.obj.account && last.obj.account.status === 'ativo' && !last.obj.account.deletedAt, 'restaurar da lixeira');

  // --- conta única: criar, conferir, trocar ---
  const auth = { 'x-vps-users-token': tok };
  const call = (p, body) => svc.handler(req('POST', '/x', body, auth), {}, new URL('http://x' + p), null);
  await call('/api/product-users/create-account', { product: 'fabrica', username: 'morais', password: 'Senha123' });
  ok(last.code === 201 && last.obj.user.username === 'morais', 'conta única: cria na VPS');
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Senha123' });
  ok(last.code === 200 && last.obj.ok, 'conta única: verify com senha certa entra');
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Errada123' });
  ok(last.code === 401, 'conta única: verify com senha errada recusado');
  // registro da Fábrica com e-mail (parte local = usuário da VPS), bloqueado
  await call('/api/product-users/events', { product: 'fabrica', event: 'register', appAccountId: 'acc-morais', login: 'morais@x.com', email: 'morais@x.com', name: 'Morais', plan: 'free' });
  const moraisId = last.obj.account.id;
  await svc.handler(req('POST', '/x', { action: 'block' }), {}, new URL('http://x/api/product-users/' + moraisId + '/action'), admin);
  ok(last.obj.account.status === 'bloqueado', 'bloqueia conta do registro (fabrica)');
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Senha123' });
  ok(last.code === 403 && last.obj.code === 'blocked', 'verify de bloqueada = 403 blocked mesmo com senha certa');
  await call('/api/product-users/verify-login', { product: 'quadro', username: 'morais', password: 'Senha123' });
  ok(last.code === 200, 'bloqueio é por produto: quadro não é afetado');
  await svc.handler(req('POST', '/x', { action: 'unblock' }), {}, new URL('http://x/api/product-users/' + moraisId + '/action'), admin);
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Senha123' });
  ok(last.code === 200, 'desbloqueada volta a entrar');
  // troca de senha: códigos distinguem conta inexistente de senha errada
  await call('/api/product-users/change-password', { product: 'fabrica', username: 'fantasma', currentPassword: 'Senha123', newPassword: 'Nova1234' });
  ok(last.code === 404 && last.obj.code === 'user_not_found', 'change sem conta na VPS = user_not_found');
  await call('/api/product-users/change-password', { product: 'fabrica', username: 'morais', currentPassword: 'Errada123', newPassword: 'Nova1234' });
  ok(last.code === 401 && last.obj.code === 'wrong_current', 'change com senha atual errada = wrong_current');
  await call('/api/product-users/change-password', { product: 'fabrica', username: 'morais', currentPassword: 'Senha123', newPassword: 'Nova1234' });
  ok(last.code === 200 && last.obj.syncedToFabrica === 0, 'change nascido na Fábrica não enfileira de volta (sessão nova fica)');
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Senha123' });
  ok(last.code === 401, 'senha antiga não vale mais depois da troca');
  await call('/api/product-users/verify-login', { product: 'fabrica', username: 'morais', password: 'Nova1234' });
  ok(last.code === 200, 'senha nova vale depois da troca');
  // queuePasswordSync: comando reset no formato da Fábrica
  const queued = svc.queuePasswordSync('morais', 'Painel123');
  ok(queued === 1, 'queuePasswordSync enfileira p/ conta fabrica casada');
  await svc.handler(req('GET', '/x', null, auth), {}, new URL('http://x/api/product-users/commands?product=fabrica'), null);
  const syncCmds = last.obj.commands.filter((c) => c.action === 'reset' && c.source === 'password-sync');
  ok(syncCmds.length === 1, 'comando de sync na fila (só painel, change da Fábrica não volta)');
  const cmd = syncCmds[syncCmds.length - 1];
  ok(cmd.appAccountId === 'acc-morais' && cmd.revokeSessions === true, 'sync mira a conta certa e derruba sessões');
  ok(/^[0-9a-f]{32}$/.test(cmd.salt) && crypto.scryptSync('Painel123', cmd.salt, 64).toString('hex') === cmd.passwordHash,
    'sync leva só salt+hash scrypt no formato da Fábrica');
  ok(cmd.expiresAt > Date.now() && cmd.expiresAt <= Date.now() + 15 * 60 * 1000, 'sync expira em até 15 min');
  const raw3 = fs.readFileSync(path.join(dir, 'product-users.json'), 'utf8');
  ok(!raw3.includes('Painel123') && !raw3.includes('Nova1234'), 'senha em texto puro nunca guardada no sync');
  // excluída não reativa por evento register (só restore do admin)
  await svc.handler(req('GET', '/x', null), {}, new URL('http://x/api/product-users?q=bia'), admin);
  const biaId = last.obj.accounts[0].id;
  await svc.handler(req('POST', '/x', { action: 'delete', confirm: true }), {}, new URL('http://x/api/product-users/' + biaId + '/action'), admin);
  ok(last.obj.account.status === 'excluido', 'exclui bia p/ testar reativação');
  await call('/api/product-users/events', { product: 'fabrica', event: 'register', appAccountId: 'bia@x.com', login: 'bia@x.com', email: 'bia@x.com', status: 'ativo' });
  ok(last.obj.account.status === 'excluido' && last.obj.account.deletedAt, 'register não reativa conta excluída');
  await svc.handler(req('GET', '/x', null), {}, new URL('http://x/api/product-users?incluirExcluidos=1&q=bia'), admin);
  ok(last.obj.accounts.length === 1 && last.obj.accounts[0].status === 'excluido', 'excluída continua na lixeira após register');
  console.log('\n' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
