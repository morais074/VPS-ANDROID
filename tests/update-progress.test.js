'use strict';
/* Atualizador: UMA operação git autenticada (clone/fetch parcial+sparse),
   sem API arquivo a arquivo (rate limit 403), bootstraps fora, % do git,
   retomada pelo cache, erro curto pt-BR sem IP/inglês. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');
const update = require('../services/update');
let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'updprog-'));
  for (const d of ['services', 'panel', 'data']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), '// VELHO\n');
  fs.writeFileSync(path.join(root, 'services', 'update.js'), '// VELHO\n');
  fs.writeFileSync(path.join(root, 'panel', 'index.html'), '<html>VELHO</html>');
  return root;
}
function makeRemote(marker) {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'updsrc-'));
  for (const d of ['services', 'panel', 'android-app/assets', 'data']) fs.mkdirSync(path.join(src, d), { recursive: true });
  fs.writeFileSync(path.join(src, 'server.js'), '// ' + marker + '\nconsole.log(1);\n');
  fs.writeFileSync(path.join(src, 'services', 'update.js'), '// update ' + marker + '\nmodule.exports={};\n');
  fs.writeFileSync(path.join(src, 'panel', 'index.html'), '<html>' + marker + '</html>');
  fs.writeFileSync(path.join(src, 'README.md'), '# ' + marker + '\n');
  fs.writeFileSync(path.join(src, 'android-app', 'assets', 'bootstrap-arm.tar.gz'), Buffer.alloc(300000, 7));
  fs.writeFileSync(path.join(src, 'data', 'segredo.json'), 'NAO-BAIXAR');
  git(src, 'init', '-b', 'main'); git(src, 'add', '-A'); git(src, 'commit', '-m', marker);
  const sha = git(src, 'rev-parse', 'HEAD');
  const bare = src + '-bare.git';
  execFileSync('git', ['clone', '--bare', src, bare], { encoding: 'utf8' });
  // partial clone precisa permitir filtro no servidor local
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { url: 'file://' + bare, sha };
}
(async () => {
  update._test.resetProgress();
  const root1 = makeRoot(); const rem1 = makeRemote('NOVO1');
  const r1 = await update._test.applyTarball({ ROOT: root1, updateRemoteUrl: rem1.url }, 'tok');
  ok(r1.to === rem1.sha, 'apply via git sparse aplica no commit conferido');
  ok(fs.readFileSync(path.join(root1, 'server.js'), 'utf8').includes('NOVO1'), 'codigo novo no lugar');
  ok(!fs.existsSync(path.join(root1, 'android-app')), 'bootstrap NAO baixou/aplicou');
  ok(!fs.existsSync(path.join(root1, 'data', 'segredo.json')), 'data do repo fora');
  const p1 = update._test.getProgress();
  ok(p1.stage === 'aplicando' && p1.percent === 99, 'sucesso para em aplicando/99');

  // Erro 403 rate limit da foto: vira frase curta pt-BR, sem IP/inglês/arquivo
  const foto = new Error('download falhou em tests/terminal.test.js (HTTP 403: API rate limit exceeded for 177.38.244.196. Authenticated requests get a higher rate limit.)');
  foto.httpStatus = 403;
  const msg = update._test.friendlyUpdateError(foto, 'tok');
  ok(msg === 'Servidor de atualizações ocupado. Tente de novo em alguns minutos.', 'erro da foto vira pt-BR curto');
  ok(!/177\.|rate|terminal|github/i.test(msg), 'sem IP/ingles/arquivo/origem');
  ok(update._test.friendlyUpdateError(new Error('Authentication failed'), null) === 'Conecte sua conta para atualizar.', 'sem token pede conectar conta');

  // Retomada: cache parcial reaproveitado no retry (fetch, nao clone novo)
  update._test.resetProgress();
  const root2 = makeRoot(); const rem2 = makeRemote('NOVO2');
  const dl1 = await update._test.downloadCodeGit({ ROOT: root2, updateRemoteUrl: rem2.url }, 'tok', rem2.sha);
  ok(fs.existsSync(path.join(dl1.repoDir, 'server.js')), 'download git traz codigo');
  ok(!fs.existsSync(path.join(dl1.repoDir, 'android-app')), 'sparse exclui bootstrap do checkout');
  const dl2 = await update._test.downloadCodeGit({ ROOT: root2, updateRemoteUrl: rem2.url }, 'tok', rem2.sha);
  ok(dl2.resumed === true && dl2.cachedBytes > 0, 'retry retoma do cache (fetch)');
  const cfg = fs.readFileSync(path.join(dl2.repoDir, '.git', 'config'), 'utf8');
  ok(!cfg.includes('tok@'), 'token nao gravado no cache');

  // Sem total: percent null em vez de 0% com bytes (downloadTarball legado)
  update._test.resetProgress(); update._test.beginProgress('tarball');
  const chunks = [Buffer.alloc(100, 1), Buffer.alloc(100, 2)]; let i = 0; const snaps = [];
  await update._test.downloadTarball({ headers: { get: () => null }, body: { getReader: () => ({ read: async () => {
    snaps.push(update._test.getProgress());
    return i < chunks.length ? { done: false, value: new Uint8Array(chunks[i++]) } : { done: true };
  } }) } });
  ok(snaps.every((p) => !(p.bytesDownloaded > 0 && p.percent === 0)), 'nunca 0% depois de baixar bytes');
  // Changelog limpo na frente da versao (sem origem/prefixo/hash)
  const cl = update._test.cleanChangelog([
    'fix: botão excluir visível no cartão',
    'Merge branch main',
    'Atualizar projeto baixa versão pronta sem compilar',
  ], 'tok');
  ok(cl.length === 2 && /Botão excluir/.test(cl[0]), 'changelog limpo e legível');
  const panel = fs.readFileSync(path.join(__dirname, '..', 'panel', 'index.html'), 'utf8');
  ok(/maximum-scale=1, user-scalable=no/.test(panel), 'viewport trava zoom');
  ok(/touch-action:manipulation/.test(panel) && /touch-action:pan-x pan-y/.test(panel),
    'touch-action trava zoom');
  ok(/Corrigido nesta versão/.test(panel) && /updateChangelog/.test(panel),
    'changelog na frente da versão no banner');
  ok(/proj-actions/.test(panel) && /Atualizar projeto/.test(panel) &&
    panel.includes("btn('Excluir','btn-sm btn-danger'"),
    'atualizar/excluir visíveis no cartão sem expandir');
  ok(/onlineDlg/.test(panel) && /ficou online/.test(panel) &&
    /Copiar link local/.test(panel) && /Subir túnel/.test(panel) &&
    /detectProjectOnline/.test(panel) && /projPopupShown/.test(panel) &&
    /Não perguntar de novo neste projeto/.test(panel) &&
    panel.includes("btn('Links','btn-sm'"),
    'popup ficou online: link local ou túnel, 1x por sessão, botão Links');
  console.log('\n' + n + ' PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
