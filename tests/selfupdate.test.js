'use strict';
/* Atualização dentro do app (modo tarball, instalação do APK sem .git):
   simula instalação antiga -> aplica tarball novo -> dados/projetos/
   conexões preservados -> rollback restaura. Tarball quebrado ou com
   path traversal é recusado sem tocar no código atual. */
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert'); const zlib = require('zlib');
const { execFileSync } = require('child_process');
const update = require('../services/update');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };

function makeTarGz(files) {
  // tar ustar mínimo p/ teste
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0, 100); h.write('0000644\0', 100, 8);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    h.write('00000000000\0', 136, 12); h.write('        ', 148, 8);
    h.write('0', 156, 1); h.write('ustar\0', 257, 6);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    chunks.push(h, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}
const codeFiles = (marker) => ({
  'morais074-VPS-ANDROID-abc/server.js': `// servidor ${marker}\nconsole.log('${marker}');\n`,
  'morais074-VPS-ANDROID-abc/services/update.js': `// update ${marker}\nmodule.exports={};\n`,
  'morais074-VPS-ANDROID-abc/panel/index.html': `<html>${marker}</html>`,
  'morais074-VPS-ANDROID-abc/README.md': `# ${marker}\n`,
  // estado do usuário dentro do tarball NUNCA pode sobrescrever o local
  'morais074-VPS-ANDROID-abc/data/github.json': '{"token":"NAO-PODE-ENTRAR"}',
  'morais074-VPS-ANDROID-abc/projects/evil.txt': 'nao pode entrar',
});

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selfupd-'));
  // instalação antiga tipo APK: código extraído, sem .git, com dados reais
  fs.mkdirSync(path.join(root, 'services'), { recursive: true });
  fs.mkdirSync(path.join(root, 'panel'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'projects', 'FABRICA'), { recursive: true });
  fs.mkdirSync(path.join(root, '.vps'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), "// servidor VELHO\n");
  fs.writeFileSync(path.join(root, 'services', 'update.js'), "// update VELHO\n");
  fs.writeFileSync(path.join(root, 'panel', 'index.html'), '<html>VELHO</html>');
  fs.writeFileSync(path.join(root, 'data', 'github.json'), '{"token":"TOKEN-DO-DONO"}');
  fs.writeFileSync(path.join(root, 'data', 'vps.db'), 'BANCO-DO-DONO');
  fs.writeFileSync(path.join(root, 'projects', 'FABRICA', 'app.txt'), 'projeto do dono');
  fs.writeFileSync(path.join(root, '.vps', 'estado.json'), '{"x":1}');
  fs.writeFileSync(path.join(root, '.code-version'), '2.0.2-4\n');
  ok(!fs.existsSync(path.join(root, '.git')), 'instalação simulada sem .git (igual APK)');

  const SHA = 'a'.repeat(40);
  const r = await update._test.applyFromTarball(root, makeTarGz(codeFiles('NOVO')), SHA);
  ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('NOVO'), 'código novo aplicado');
  ok(fs.readFileSync(path.join(root, 'panel', 'index.html'), 'utf8').includes('NOVO'), 'painel novo aplicado');
  ok(fs.readFileSync(path.join(root, 'data', 'github.json'), 'utf8').includes('TOKEN-DO-DONO'),
    'conexão GitHub preservada (tarball não sobrescreve data/)');
  ok(fs.readFileSync(path.join(root, 'data', 'vps.db'), 'utf8') === 'BANCO-DO-DONO', 'banco preservado');
  ok(fs.readFileSync(path.join(root, 'projects', 'FABRICA', 'app.txt'), 'utf8') === 'projeto do dono',
    'projetos preservados');
  ok(!fs.existsSync(path.join(root, 'projects', 'evil.txt')), 'arquivo de projects do tarball ignorado');
  ok(fs.existsSync(path.join(root, '.vps', 'estado.json')), '.vps preservado');
  ok(update._test.readState(root).commit === SHA, 'commit registrado p/ próxima checagem');
  ok(fs.readFileSync(path.join(root, '.code-version'), 'utf8').startsWith('panel:'),
    '.code-version marca código do painel (Bootstrap não reverte)');
  ok(r.sha256 && r.sha256.length === 64, 'sha256 do tarball registrado');
  ok(fs.existsSync(path.join(root, r.backupDir, 'server.js')), 'backup do código antigo criado');

  // tarball com sintaxe quebrada: recusado, código atual intacto
  const broken = codeFiles('QUEBRADO');
  broken['morais074-VPS-ANDROID-abc/server.js'] = 'const = ;;;\n';
  let refused = false;
  try { await update._test.applyFromTarball(root, makeTarGz(broken), 'b'.repeat(40)); }
  catch (e) { refused = /validação/.test(e.message); }
  ok(refused, 'tarball com código quebrado recusado na validação');
  ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('NOVO'),
    'código atual intacto após recusa');

  // path traversal recusado
  const evil = codeFiles('EVIL');
  evil['morais074-VPS-ANDROID-abc/services/../../data/github.json'] = '{"token":"ROUBADO"}';
  let traversalRefused = false;
  try { await update._test.applyFromTarball(root, makeTarGz(evil), 'c'.repeat(40)); }
  catch (e) { traversalRefused = /inseguro/.test(e.message); }
  ok(traversalRefused, 'path traversal no tarball recusado');
  ok(fs.readFileSync(path.join(root, 'data', 'github.json'), 'utf8').includes('TOKEN-DO-DONO'),
    'token intacto após tentativa de traversal');

  // check tarball via ls-remote git (sem API REST/rate limit), token
  // conectado entra na URL de transporte e nunca é ecoado no resultado
  const chkSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'chk-src-'));
  fs.writeFileSync(path.join(chkSrc, 'x.txt'), 'x');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: chkSrc });
  execFileSync('git', ['add', '-A'], { cwd: chkSrc });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'novo'], { cwd: chkSrc });
  const chkSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: chkSrc, encoding: 'utf8' }).trim();
  const ctx = { ROOT: root, getGithubToken: () => 'TOKEN-DO-DONO', updateRemoteUrl: 'file://' + chkSrc };
  const chk = await update._test.checkTarball(ctx, 'TOKEN-DO-DONO');
  ok(chk.mode === 'tarball' && chk.updateAvailable === true && chk.remoteHead === chkSha, 'check tarball detecta atualização via ls-remote');
  ok(!JSON.stringify(chk).includes('TOKEN-DO-DONO'), 'token nunca ecoado no resultado');

  // rollback restaura código antigo, dados continuam
  const rb = await update._test.rollbackCode(root);
  ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('VELHO'), 'rollback restaura código antigo');
  ok(fs.readFileSync(path.join(root, 'data', 'github.json'), 'utf8').includes('TOKEN-DO-DONO'),
    'dados preservados no rollback');
  ok(rb.backup, 'rollback reporta backup usado');

  // ponte (bridge) contra repo local: instalação 2.0.2 -> código novo
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-repo-'));
  fs.mkdirSync(path.join(repoDir, 'services'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'panel'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'server.js'), "// servidor PONTE\n");
  fs.writeFileSync(path.join(repoDir, 'services', 'update.js'), "// update PONTE\nmodule.exports={};\n");
  fs.writeFileSync(path.join(repoDir, 'panel', 'index.html'), '<html>PONTE</html>');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['add', '-A'], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'novo'], { cwd: repoDir });
  const bridge = path.join(__dirname, '..', 'scripts', 'bridge-update.sh');
  const out = execFileSync('bash', [bridge], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, VPS_ROOT: root, BRIDGE_REPO_URL: 'file://' + repoDir },
  });
  ok(out.includes('PRONTO'), 'ponte roda e reporta PRONTO');
  ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('PONTE'), 'ponte aplica código novo');
  ok(fs.readFileSync(path.join(root, 'data', 'github.json'), 'utf8').includes('TOKEN-DO-DONO'),
    'ponte preserva conexões/dados');
  ok(/^[0-9a-f]{40}/.test(fs.readFileSync(path.join(root, '.code-commit'), 'utf8')),
    'ponte registra commit (banner passa a funcionar)');

  // regressao auditoria 2026-12-14: dois updates seguidos (mesmo
  // segundo) e rollback tem que voltar o MAIS NOVO backup, nao o
  // primeiro pelo nome; carimbos voltam junto.
  await update._test.applyFromTarball(root, makeTarGz(codeFiles('V-A')), 'a'.repeat(40));
  await update._test.applyFromTarball(root, makeTarGz(codeFiles('V-B')), 'b'.repeat(40));
  await update._test.applyFromTarball(root, makeTarGz(codeFiles('V-C')), 'c'.repeat(40));
  const rb2 = await update._test.rollbackCode(root);
  ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('V-B'),
    'rollback volta o backup mais novo (V-B), nao o mais velho');
  ok(rb2.restoredCommit === 'b'.repeat(40), 'rollback reporta commit restaurado');
  ok(fs.readFileSync(path.join(root, '.code-commit'), 'utf8').trim() === 'b'.repeat(40),
    'rollback restaura .code-commit');
  ok(fs.readFileSync(path.join(root, '.code-version'), 'utf8').includes('panel:bbbb'),
    'rollback restaura .code-version');

  // pendingHealth: check no boot nao desarma; markHealthy desarma.
  await update._test.applyFromTarball(root, makeTarGz(codeFiles('V-D')), 'd'.repeat(40));
  ok(update._test.readState(root).pendingHealth === true,
    'update aplicado marca pendingHealth');
  ok(update.markHealthy(root) === true &&
    update._test.readState(root).pendingHealth === false,
    'markHealthy desarma pendingHealth apos tempo de pe');

  console.log(`\n${n} PASS`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
