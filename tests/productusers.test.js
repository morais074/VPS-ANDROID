'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { createProductUsers } = require('../services/productusers');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pu-'));
let last = null;
const ctx = {
  send: (res, code, obj) => { last = { code, obj }; },
  readBody: async (req) => req._body || {},
  requireAdmin: (u, res) => { if (u && u.role === 'admin') return true; last = { code: 403, obj: {} }; return false; },
  audit: () => {}, DATA_DIR: dir,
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
  console.log('\n' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
