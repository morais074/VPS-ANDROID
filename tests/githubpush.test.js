'use strict';
/* "Subir tudo pro GitHub" pelo aparelho: código + binários, cria repo
   privado com confirmação, segredo bloqueia, gigante fica de fora
   declarado, % real do push, token nunca vaza. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const svc = require('../services/githubpush');
let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

// ---- unidade ----
ok(svc._test.scanText('const k = "ghp_' + 'A'.repeat(36) + '"') === 'token do GitHub', 'scan acha token ghp_');
ok(svc._test.scanText('placeholder sk_test_ no texto de ajuda') === null, 'placeholder curto nao bloqueia');
ok(svc._test.isSecretPath('.env') && svc._test.isSecretPath('certs/chave.pem') && !svc._test.isSecretPath('.env.example'), 'nome de arquivo de segredo');
ok(svc._test.slugRepo('morais-store-discord') === 'morais-store-bot', 'bot vira repo morais-store-bot');
ok(svc._test.slugRepo('Meu Projeto Novo') === 'meu-projeto-novo', 'slug generico');
ok(svc._test.parsePushPercent('Writing objects:  45% (123/273)') === 45, '% real do push parseado');
ok(svc._test.redact('https://segredo@github.com/a/b.git', 'segredo') === 'https://***@github.com/a/b.git', 'token redigido da URL');

function makeCtx(root, token, fetchImpl) {
  const projects = path.join(root, 'projects');
  const data = path.join(root, 'data');
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  const ctx = {
    ROOT: root, PROJECTS_DIR: projects, DATA_DIR: data,
    validName: (s) => /^[A-Za-z0-9._-]+$/.test(s),
    getGithubToken: () => token,
    send: (res, code, obj) => { res.code = code; res.body = obj; },
    readBody: async (req) => req.body || {},
    requireAdmin: (user, res) => {
      if (user && user.role === 'admin') return true;
      ctx.send(res, 403, { error: 'acesso negado pela política' }); return false;
    },
    audit: () => {},
  };
  return { ctx, projects, data, push: svc.createGithubPush(ctx, { fetchImpl }) };
}
const call = async (push, method, pathname, user, body) => {
  const res = {};
  const handled = await push.handler({ method, body }, res, new URL('http://x' + pathname), user);
  return { handled, ...res };
};
const waitJob = async (push) => {
  for (let i = 0; i < 200; i++) {
    const job = push._test.loadJob();
    if (job && !job.running) return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('job nao terminou');
};

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghpush-'));
  // A propria VPS (ROOT) e um repo com remote local (bare) p/ push real.
  const bare = path.join(root, 'bare-vps.git');
  git(root, ['init', '--bare', '-q', bare]);
  git(root, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(root, 'server.js'), '// vps\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'data/\nprojects/*\n');
  git(root, ['add', '-A']); git(root, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  git(root, ['remote', 'add', 'origin', bare]);

  const fakeFetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/user')) return { ok: true, status: 200, json: async () => ({ login: 'morais074' }) };
    if (u.includes('/repos/morais074/') && opts.method === 'GET') return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    if (u.endsWith('/user/repos')) {
      const body = JSON.parse(opts.body);
      assert(body.private === true, 'repo criado privado');
      return { ok: true, status: 201, json: async () => ({ full_name: 'morais074/' + body.name }) };
    }
    throw new Error('url inesperada ' + u);
  };
  const { ctx, projects, push } = makeCtx(root, 'TOKEN-SECRETO-123', fakeFetch);

  // Projeto sem repo, com binario: cria repo privado (confirmado) e sobe.
  const loja = path.join(projects, 'morais-store-site');
  fs.mkdirSync(loja, { recursive: true });
  fs.writeFileSync(path.join(loja, 'index.html'), '<html>loja</html>');
  fs.writeFileSync(path.join(loja, 'foto.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  // Projeto com segredo: bloqueia, nao sobe.
  const bot = path.join(projects, 'morais-store-discord');
  fs.mkdirSync(bot, { recursive: true });
  fs.writeFileSync(path.join(bot, 'bot.py'), 'TOKEN = "ghp_' + 'B'.repeat(36) + '"\n');
  // Projeto com arquivo gigante: sobe o resto, gigante declarado fora.
  const quad = path.join(projects, 'quadro');
  fs.mkdirSync(quad, { recursive: true });
  fs.writeFileSync(path.join(quad, 'app.js'), '// quadro\n');
  const big = path.join(quad, 'video.mp4');
  fs.writeFileSync(big, ''); fs.truncateSync(big, 96 * 1024 * 1024);
  const bareQuadro = path.join(root, 'bare-quadro.git');
  git(root, ['init', '--bare', '-q', bareQuadro]);
  git(quad, ['init', '-q', '-b', 'main']);
  git(quad, ['remote', 'add', 'origin', bareQuadro]);

  const admin = { username: 'wenderson', role: 'admin' };
  const planRes = await call(push, 'GET', '/api/github/push-all/plan', admin);
  ok(planRes.code === 200 && planRes.body.connected, 'plano responde conectado');
  const planLoja = planRes.body.projects.find((p) => p.id === 'morais-store-site');
  ok(planLoja.needsCreate && planLoja.repo === 'morais-store-site', 'plano marca loja sem repo');
  const planBot = planRes.body.projects.find((p) => p.id === 'morais-store-discord');
  ok(planBot.secretHits.length === 1 && planBot.secretHits[0].file === 'bot.py', 'plano avisa segredo no bot (sem valor)');
  ok(!JSON.stringify(planRes.body).includes('TOKEN-SECRETO-123'), 'token nao vaza no plano');

  const denied = await call(push, 'POST', '/api/github/push-all/start', { username: 'x', role: 'user' }, {});
  ok(denied.code === 403, 'nao-admin negado');

  // Sem confirmacao de criar repo: loja aguarda, nao cria sozinha.
  await call(push, 'POST', '/api/github/push-all/start', admin, { projects: ['morais-store-site'], confirmCreate: [] });
  let job = await waitJob(push);
  ok(job.projects[0].state === 'aguardando-confirmacao', 'sem confirmacao nao cria repo');

  // Com confirmacao + todos: loja cria e tenta push (github.com real nao
  // alcanca daqui -> erro honesto, mas repo criado e commit feito);
  // bot bloqueado; quadro e VPS sobem de verdade pros bare locais.
  await call(push, 'POST', '/api/github/push-all/start', admin, {
    projects: ['__vps__', 'morais-store-site', 'morais-store-discord', 'quadro'],
    confirmCreate: ['morais-store-site', 'morais-store-discord'],
  });
  job = await waitJob(push);
  const byId = Object.fromEntries(job.projects.map((p) => [p.id, p]));
  ok(job.percent === 100 && !job.running, 'job termina em 100%');
  ok(byId['morais-store-discord'].state === 'bloqueado', 'bot com segredo bloqueado');
  ok(byId['quadro'].state === 'pronto', 'quadro subiu (push real)');
  ok(byId['quadro'].skippedBigFiles && byId['quadro'].skippedBigFiles[0].file === 'video.mp4', 'gigante ficou fora, declarado');
  ok(git(bareQuadro, ['ls-tree', '-r', '--name-only', 'main']).includes('app.js'), 'app.js chegou no remoto');
  ok(!git(bareQuadro, ['ls-tree', '-r', '--name-only', 'main']).includes('video.mp4'), 'video.mp4 nao subiu');
  ok(byId['__vps__'].state === 'pronto', 'propria VPS subiu: ' + byId['__vps__'].state + ' / ' + byId['__vps__'].message);
  ok(!git(bare, ['ls-tree', '-r', '--name-only', 'main']).includes('projects/'), 'projects/ nao entra no repo da VPS');
  ok(byId['morais-store-site'].repoCreated === true, 'repo privado da loja criado com confirmacao');
  ok(git(loja, ['ls-files']).includes('foto.png'), 'binario entrou no commit da loja');
  ok(!git(loja, ['remote', 'get-url', 'origin']).includes('TOKEN-SECRETO-123'), 'origin gravado sem token');
  ok(!JSON.stringify(job).includes('TOKEN-SECRETO-123'), 'token nao vaza no job/status');
  ok(fs.existsSync(path.join(ctx.DATA_DIR, 'github-push.json')), 'estado do job persistido');

  // Sem token: erro honesto pedindo conectar.
  const semToken = makeCtx(fs.mkdtempSync(path.join(os.tmpdir(), 'ghpush2-')), null, fakeFetch);
  const r2 = await call(semToken.push, 'POST', '/api/github/push-all/start', admin, {});
  ok(r2.code === 400 && /não conectado/.test(r2.body.error), 'sem token pede conectar');

  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n' + n + ' PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
