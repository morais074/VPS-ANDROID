'use strict';
/* Dados de uso opt-in: desligado por padrão, sanitização sem segredo/
   dado pessoal, fila offline com dedupe, destino webhook/Supabase,
   ingest do dono com segredo, painel nunca recebe segredo de volta. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { createTelemetry, sanitize } = require('../services/telemetry');
let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };

function makeCtx() {
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
  const sent = [];
  const ctx = {
    DATA_DIR,
    send: (res, code, obj) => { res.code = code; res.body = obj; },
    readBody: async (req) => req._body || {},
    requireAdmin: (user, res) => { if (user && user.role === 'admin') return true; res.code = 403; res.body = { error: 'admin' }; return false; },
    audit: () => {},
  };
  return { ctx, DATA_DIR, sent };
}
const admin = { username: 'dono', role: 'admin' };
const req = (method, body, headers) => ({ method, _body: body || {}, headers: headers || {} });
const url = (p) => new URL(p, 'http://localhost');

(async () => {
  // Sanitização
  const dirty = 'falhou ghp_1234567890abcdefghijklmnopqrstuv senha=abc123 token: xyz ' +
    'email dono@exemplo.com ip 177.38.244.196 em /data/user/0/br.morais.vps/files/projects/FAB/server.js ' +
    'Authorization: Bearer abcdefghijklmnop https://x.com/?token=segredo123 sk-live-abcdefgh12345678';
  const clean = sanitize(dirty, 600);
  ok(!/ghp_|abc123|dono@exemplo|177\.38|segredo123|sk-live|Bearer abc/.test(clean), 'sanitize remove token/senha/email/IP/chave');
  ok(clean.includes('<app>/projects/FAB/server.js'), 'sanitize troca caminho pessoal por <app>/ mantendo arquivo');

  const { ctx } = makeCtx();
  let fetchCalls = [];
  let fetchFails = true;
  const tel = createTelemetry(ctx, {
    appVersion: 'v1.1.2',
    fetchImpl: async (u, o) => {
      fetchCalls.push({ u, o });
      if (fetchFails) throw new Error('offline');
      return { status: 200 };
    },
  });

  // Opt-in: desligado por padrão, automático não entra
  let r = tel.capture('crash', new Error('boom ghp_1234567890abcdefghijklmnopqrstuv'), {});
  ok(r.queued === false && tel._test.loadQueue().length === 0, 'desligado por padrão: crash automático não entra na fila');

  // Manual é consentimento daquele relatório, mesmo desligado
  r = tel.capture('manual', new Error('botão quebrado'), { screen: 'ajustes' }, { manual: true });
  ok(r.queued === true && tel._test.loadQueue().length === 1, 'enviar bug manual entra na fila mesmo com telemetria desligada');

  // Liga + destino webhook via handler
  let res = {};
  await tel.handler(req('POST', { enabled: true, destination: { type: 'webhook', url: 'https://dono.exemplo/api/telemetry/ingest', secret: 'segredo-dono' } }),
    res, url('/api/telemetry/config'), admin);
  ok(res.code === 200 && res.body.enabled === true, 'config liga consentimento e destino webhook');
  ok(!JSON.stringify(res.body).includes('segredo-dono'), 'status nunca devolve o segredo do destino');

  // Automático agora entra, sanitizado, com dedupe
  tel.capture('projeto', new Error('build falhou senha=abc123'), { project: 'FAB' });
  tel.capture('projeto', new Error('build falhou senha=abc123'), { project: 'FAB' });
  const q = tel._test.loadQueue();
  ok(q.length === 2 && q[1].count === 2, 'dedupe: mesmo erro vira contador');
  ok(!JSON.stringify(q).includes('abc123'), 'fila não guarda segredo');

  // Offline: flush falha e fila fica
  let f = await tel.flush();
  ok(f.sent === 0 && tel._test.loadQueue().length === 2, 'offline: fila segura os relatórios');

  // Online: flush envia com segredo no header e limpa a fila
  fetchFails = false;
  f = await tel.flush();
  ok(f.sent === 2 && tel._test.loadQueue().length === 0, 'online: flush envia e limpa a fila');
  const last = fetchCalls[fetchCalls.length - 1];
  ok(last.o.headers['x-morais-telemetry'] === 'segredo-dono', 'webhook leva segredo no header');
  ok(tel._test.loadHistory().length === 2, 'histórico guarda enviados p/ painel do dono');

  // Destino inválido: http público e chave secreta Supabase recusados
  res = {};
  await tel.handler(req('POST', { destination: { type: 'webhook', url: 'http://inseguro.exemplo/hook' } }),
    res, url('/api/telemetry/config'), admin);
  ok(res.code === 400, 'destino http público recusado (só HTTPS)');
  res = {};
  await tel.handler(req('POST', { destination: { type: 'supabase', url: 'https://proj.supabase.co', key: 'sb_secret_1234567890' } }),
    res, url('/api/telemetry/config'), admin);
  ok(res.code === 400, 'chave secreta Supabase recusada como destino');

  // Supabase válido: insert na tabela com publishable
  res = {};
  await tel.handler(req('POST', { destination: { type: 'supabase', url: 'https://proj.supabase.co', key: 'sb_publishable_1234567890' } }),
    res, url('/api/telemetry/config'), admin);
  ok(res.code === 200, 'destino Supabase publishable aceito');
  tel.capture('atualizacao', new Error('update falhou'), { stage: 'baixando' });
  f = await tel.flush();
  const supa = fetchCalls[fetchCalls.length - 1];
  ok(f.sent === 1 && supa.u === 'https://proj.supabase.co/rest/v1/vps_bug_reports', 'flush Supabase insere em vps_bug_reports');

  // Ingest do dono: sem segredo configurado fechado; com segredo aceita e sanitiza
  res = {};
  await tel.handler(req('POST', { reports: [{ kind: 'crash', message: 'x' }] }, { 'x-morais-telemetry': 'qualquer' }),
    res, url('/api/telemetry/ingest'), null);
  ok(res.code === 403, 'ingest fechado sem segredo configurado');
  res = {};
  await tel.handler(req('POST', { ingestSecret: 'segredo-ingest' }), res, url('/api/telemetry/config'), admin);
  ok(res.code === 200 && res.body.ingestConfigured === true && !JSON.stringify(res.body).includes('segredo-ingest'),
    'ingest configurado sem devolver o segredo');
  res = {};
  await tel.handler(req('POST', { reports: [{ kind: 'crash', message: 'boom token=abc123', device: { appVersion: 'v1.1.2' } }] },
    { 'x-morais-telemetry': 'errado' }), res, url('/api/telemetry/ingest'), null);
  ok(res.code === 403, 'ingest recusa segredo errado');
  res = {};
  await tel.handler(req('POST', { reports: [{ kind: 'crash', message: 'boom token=abc123', device: { appVersion: 'v1.1.2' } }] },
    { 'x-morais-telemetry': 'segredo-ingest' }), res, url('/api/telemetry/ingest'), null);
  ok(res.code === 200 && res.body.accepted === 1, 'ingest aceita relatório do cliente com segredo certo');
  const hist = tel._test.loadHistory();
  ok(!JSON.stringify(hist).includes('abc123'), 'relatório recebido é sanitizado de novo no dono');

  // Não-admin não configura
  res = {};
  await tel.handler(req('POST', { enabled: true }), res, url('/api/telemetry/config'), { username: 'x', role: 'user' });
  ok(res.code === 403, 'configuração só do administrador');

  console.log('\ntelemetry: ' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
