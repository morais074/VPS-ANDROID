// tests/dataprotection.test.js — proteção de banco: soft delete/lixeira 30d,
// alerta de exclusão em massa, JSON atômico com .bak, retenção em camadas,
// backup automático verificado + cópia externa, teste de restauração em
// cópia separada (integrity_check + contagens) e backup antes do update.
// Roda com: node tests/dataprotection.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { openDb } = require('../services/db');
const portability = require('../services/portability');
const { writeJsonAtomic, readJsonWithBak } = require('../services/atomicjson');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-dataprot-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'projects', 'quadro'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'quadro', 'aula.txt'), 'aula 1');
  fs.mkdirSync(path.join(root, '.vps'), { recursive: true });

  // --- banco real + soft delete ---
  let db = openDb(dataDir, {});
  const admin = db.createUser('wenderson', 'hash', 'admin');
  const ana = db.createUser('ana', 'hash', 'user');
  db.upsertProject('quadro', admin.id, 'Este aparelho');
  db.dbDataSet('cor_tema', ana.id, 'azul');
  check('integrity_check ok no banco vivo', db.integrityCheck().ok);

  db.deleteUser(ana.id, { by: 'wenderson' });
  check('usuário excluído some da lista/login', !db.getUserByUsername('ana') && db.listUsers().length === 1);
  check('nome liberado p/ recriar', !!db.createUser('ana', 'hash2', 'user'));
  let trash = db.trashList();
  check('lixeira mostra quem excluiu', trash.some((t) => t.kind === 'user' && t.label === 'ana' && t.deletedBy === 'wenderson'));
  const anaTrash = trash.find((t) => t.kind === 'user');
  check('restaurar com nome ocupado é recusado', db.restoreTrash('user', anaTrash.id).ok === false);

  db.deleteProject('quadro', { by: 'wenderson' });
  check('projeto excluído some da lista', db.listProjectsDb().length === 0);
  check('projeto restaurável', db.restoreTrash('project', db.trashList().find((t) => t.kind === 'project').id).ok
    && db.listProjectsDb().length === 1);

  db.dbDataDelete('cor_tema', ana.id, { by: 'ana' });
  check('db_data excluído some', db.dbDataKeys(ana.id).length === 0);
  db.dbDataSet('cor_tema', ana.id, 'verde');
  check('db_data reescrito revive', db.dbDataAllValues().some((r) => r.key === 'cor_tema' && r.value === 'verde'));

  // --- alerta de exclusão em massa ---
  for (let i = 0; i < 10; i++) db.audit('file_delete', { username: 'wenderson', target: 'quadro/f' + i, result: 'ok' });
  check('alerta de exclusão em massa registrado',
    db.auditList(50).some((r) => r.action === 'mass_delete_alert' && r.result === 'alert'));

  // --- JSON atômico: corromper o principal cai para o .bak ---
  const jf = path.join(dataDir, 'contas.json');
  writeJsonAtomic(jf, { contas: ['ana'] }, 0o600);
  writeJsonAtomic(jf, { contas: ['ana', 'joao'] }, 0o600);
  fs.writeFileSync(jf, '{"contas": ['); // queda de energia no meio
  const recovered = readJsonWithBak(jf, null);
  check('JSON corrompido recupera do .bak (não vira vazio)',
    recovered && recovered.contas.length === 1 && recovered.contas[0] === 'ana');

  // --- retenção em camadas ---
  const now = Date.now(); const DAY = 86400000;
  const files = [];
  for (let d = 0; d <= 100; d += 1) files.push({ n: 'auto-' + d + '.tar.gz', mtime: now - d * DAY });
  const toDelete = new Set(portability.selectRetention(files, 7, now));
  check('retenção mantém 7 diários', ![0, 1, 2, 3, 4, 5, 6].some((d) => toDelete.has('auto-' + d + '.tar.gz')));
  check('retenção mantém semanal (~21d) e mensal (algum >40d)',
    !toDelete.has('auto-21.tar.gz') &&
    files.some((f) => !toDelete.has(f.n) && now - f.mtime > 40 * DAY));
  check('retenção apaga o que passou de tudo', toDelete.has('auto-100.tar.gz') && toDelete.has('auto-10.tar.gz'));

  // --- backup automático verificado + cópia fora do aparelho ---
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-copy-'));
  portability.writeAutoConfig(root, { copyDir });
  const auto = await portability.runAutoBackup(root);
  check('backup automático verificado (checksum+integridade)', auto.ok && auto.verified);
  check('cópia externa criada', auto.copiedTo === copyDir && fs.existsSync(path.join(copyDir, auto.file)));
  check('config registra verificação e cópia', (() => {
    const c = portability.readAutoConfig(root);
    return !!c.lastVerifiedAt && !!c.lastCopyAt && !c.lastCopyError;
  })());

  // --- teste de restauração em cópia separada ---
  const drill = await portability.restoreDrill(root);
  check('restore drill: integrity ok', drill.ok && drill.integrity === 'ok', JSON.stringify(drill.mismatches));
  check('restore drill: contagens conferem', drill.counts.users === 3 && drill.counts.projects === 1,
    JSON.stringify(drill.counts));
  check('restore drill não tocou na produção', db.listUsers().length === 2 && db.integrityCheck().ok);

  // --- pacote com banco corrompido é recusado na verificação ---
  const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-bad-'));
  fs.mkdirSync(path.join(badRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(badRoot, 'data', 'vps.db'), 'isto nao e sqlite');
  let refused = false;
  try {
    const pkg = await portability.exportPackage(badRoot, { destDir: path.join(badRoot, 'out') });
    await portability.verifyPackage(pkg.path);
  } catch (e) { refused = true; }
  check('banco corrompido nunca vira backup válido', refused);

  // --- backup antes de atualizar (git local, sem rede) ---
  const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-update-'));
  const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(gitRoot, ['init', '--bare', 'origin.git']);
  git(gitRoot, ['clone', 'origin.git', 'work']);
  const work = path.join(gitRoot, 'work');
  for (const d of [work, path.join(gitRoot, 'other')]) {
    if (!fs.existsSync(d)) git(gitRoot, ['clone', 'origin.git', 'other']);
    git(d, ['config', 'user.email', 't@t']); git(d, ['config', 'user.name', 't']);
  }
  fs.writeFileSync(path.join(work, 'app.js'), 'v1');
  git(work, ['add', '.']); git(work, ['commit', '-m', 'v1']); git(work, ['push', 'origin', 'HEAD:master']);
  git(path.join(gitRoot, 'other'), ['pull', 'origin', 'master']);
  fs.writeFileSync(path.join(gitRoot, 'other', 'app.js'), 'v2');
  git(path.join(gitRoot, 'other'), ['commit', '-am', 'v2']); git(path.join(gitRoot, 'other'), ['push', 'origin', 'HEAD:master']);
  fs.mkdirSync(path.join(work, 'data'), { recursive: true });
  const wdb = openDb(path.join(work, 'data'), {});
  wdb.createUser('dono', 'hash', 'admin');

  const update = require('../services/update');
  let sent = null;
  const ctx = {
    ROOT: work,
    send: (res, code, obj) => { sent = { code, obj }; },
    readBody: async () => ({ confirm: true }),
    requireAdmin: () => true,
    audit: () => {},
    getGithubToken: () => null,
    requestRestart: () => true,
  };
  const handler = update.createRoutes(ctx);
  await handler({ method: 'POST' }, {}, new URL('http://x/api/update/apply'), { id: 1, username: 'dono', role: 'admin' });
  check('update aplicado', sent && sent.code === 200 && sent.obj.ok, JSON.stringify(sent));
  check('backup pré-update criado e nomeado na resposta',
    !!(sent.obj.preUpdateBackup && fs.existsSync(path.join(work, 'data', 'backups', sent.obj.preUpdateBackup))));

  console.log('\nDATAPROTECTION: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
