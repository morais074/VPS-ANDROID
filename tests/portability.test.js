// tests/portability.test.js — prova de portabilidade: semear → exportar →
// apagar → importar → dados idênticos; pacote corrompido recusado; segredos
// fora do pacote padrão; segredos criptografados com senha; rotação do
// backup automático. Roda com: node tests/portability.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const portability = require('../services/portability');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}

function seed(root, marker) {
  // Banco principal com usuários (como o painel cria) + WAL ligado.
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const db = new DatabaseSync(path.join(root, 'data', 'vps.db'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);' +
    'CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, role TEXT);' +
    'CREATE TABLE boards(id INTEGER PRIMARY KEY, owner TEXT, title TEXT);');
  db.prepare("INSERT INTO meta VALUES('schema_version','1')").run();
  const insU = db.prepare('INSERT INTO users(username, role) VALUES(?,?)');
  insU.run('wenderson', 'admin'); insU.run('professora-ana', 'user'); insU.run('professor-joao', 'user');
  const insB = db.prepare('INSERT INTO boards(owner, title) VALUES(?,?)');
  for (let i = 1; i <= 25; i++) insB.run('professora-ana', 'Aula ' + i + ' ' + marker);
  db.close();
  // Config + segredos (NÃO podem vazar no pacote padrão).
  write(path.join(root, 'data', 'keys.json'), JSON.stringify({ Google: 'SEGREDO-IA-12345' }), 0o600);
  write(path.join(root, 'data', 'github.json'), JSON.stringify({ token: 'SEGREDO-GITHUB-67890' }), 0o600);
  write(path.join(root, 'data', 'schedules.json'), JSON.stringify([{ id: 'x1', name: 'backup', schedule: '0 3 * * *', command: 'echo oi', enabled: true }]));
  write(path.join(root, 'data', 'uploads', 'foto-aula.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]));
  // Projetos: quadro (com banco próprio + .env) e bot (com node_modules/.git p/ ignorar).
  write(path.join(root, 'projects', 'quadro', 'server.js'), '// quadro ' + marker + '\n');
  write(path.join(root, 'projects', 'quadro', '.env'), 'STRIPE_KEY=SEGREDO-STRIPE-abcde\n', 0o600);
  write(path.join(root, 'projects', 'quadro', 'uploads', 'quadro-1.json'), JSON.stringify({ titulo: 'Funil ' + marker }));
  const qdb = new DatabaseSync(path.join(root, 'projects', 'quadro', 'quadro.db'));
  qdb.exec('CREATE TABLE contas(email TEXT, plano TEXT);');
  qdb.prepare('INSERT INTO contas VALUES(?,?)').run('ana@escola.com', 'master-50');
  qdb.prepare('INSERT INTO contas VALUES(?,?)').run('joao@escola.com', 'pro-20');
  qdb.close();
  write(path.join(root, 'projects', 'morais-store-bot', 'bot.py'), '# bot ' + marker + '\n');
  write(path.join(root, 'projects', 'morais-store-bot', 'node_modules', 'lixo', 'index.js'), 'nao viaja');
  write(path.join(root, 'projects', 'morais-store-bot', '.git', 'config'), '[remote "origin"]\n\turl = https://TOKEN@github.com/x/y.git\n');
  fs.mkdirSync(path.join(root, 'projects', 'pasta-vazia'), { recursive: true });
  write(path.join(root, '.vps', 'projects.json'), JSON.stringify({ quadro: { device: 'Este aparelho' } }));
}

function snapshotTree(root) {
  // Mapa caminho -> sha256 do que deve sobreviver à viagem (sem segredos/ignorados).
  const out = {};
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git' || r === 'data/backups' || r === 'data/exports' || r === 'data/imports') continue;
        walk(path.join(dir, e.name), r);
      } else if (e.isFile()) {
        if (portability.isSecretPath(r)) continue;
        if (/\.(db|sqlite)-(wal|shm|journal)$/.test(r)) continue;
        out[r] = sha(path.join(dir, e.name));
      }
    }
  };
  for (const top of ['data', 'projects', '.vps']) {
    if (fs.existsSync(path.join(root, top))) walk(path.join(root, top), top);
  }
  return out;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-portability-test-'));
  const src = path.join(tmp, 'origem');
  const dst = path.join(tmp, 'destino');
  try {
    seed(src, 'ORIGEM');
    const before = snapshotTree(src);

    // 1) Export padrão: segredos fora, manifesto com contagens.
    const exp = await portability.exportPackage(src, { destDir: path.join(tmp, 'pacotes') });
    check('export cria pacote', fs.existsSync(exp.path) && exp.counts.files > 5, JSON.stringify(exp.counts));
    check('export conta projetos', exp.counts.projects === 3, 'projects=' + exp.counts.projects);
    check('export conta usuários', exp.counts.users === 3, 'users=' + exp.counts.users);
    const tarList = execFileSync('tar', ['-tzf', exp.path], { encoding: 'utf8' });
    check('pacote tem manifest.json', tarList.includes('manifest.json'));
    check('pacote NÃO tem keys.json', !tarList.includes('data/keys.json'));
    check('pacote NÃO tem .env', !tarList.includes('quadro/.env'));
    check('pacote NÃO tem node_modules', !tarList.includes('node_modules'));
    check('pacote NÃO tem .git', !tarList.includes('/.git/'));
    const raw = execFileSync('tar', ['-xzOf', exp.path], { maxBuffer: 64 * 1024 * 1024 }).toString('latin1');
    check('nenhum segredo em texto no pacote', !raw.includes('SEGREDO-IA-12345') && !raw.includes('SEGREDO-GITHUB-67890') && !raw.includes('SEGREDO-STRIPE-abcde'));

    // 2) Verify íntegro.
    const v = await portability.verifyPackage(exp.path, {});
    check('verify íntegro + checksum de cada arquivo', v.manifest.counts.files === exp.counts.files);
    fs.rmSync(v.staging, { recursive: true, force: true });

    // 3) Destino novo (outro provedor): importar e comparar tudo.
    fs.mkdirSync(path.join(dst, 'data'), { recursive: true });
    write(path.join(dst, 'data', 'keys.json'), JSON.stringify({ Google: 'SEGREDO-DO-DESTINO' }), 0o600);
    const imp = await portability.importPackage(dst, exp.path, {});
    check('import conclui', imp.ok === true);
    const after = snapshotTree(dst);
    const beforeKeys = Object.keys(before).sort();
    const afterKeys = Object.keys(after).filter((k) => k !== 'data/portability.json').sort();
    check('mesmos arquivos após importar', JSON.stringify(beforeKeys) === JSON.stringify(afterKeys),
      'antes=' + beforeKeys.join(',') + ' depois=' + afterKeys.join(','));
    // Bancos SQLite: snapshot pode diferir byte a byte do original (VACUUM),
    // então o conteúdo é conferido por consulta, não por hash.
    const nonDbMismatch = beforeKeys.filter((k) => !/\.(db|sqlite)$/.test(k) && before[k] !== after[k]);
    check('checksums idênticos (arquivos comuns)', nonDbMismatch.length === 0, nonDbMismatch.join(','));
    const { DatabaseSync } = require('node:sqlite');
    const db2 = new DatabaseSync(path.join(dst, 'data', 'vps.db'), { readOnly: true });
    check('usuários migraram', db2.prepare('SELECT COUNT(*) c FROM users').get().c === 3);
    check('quadros migraram', db2.prepare('SELECT COUNT(*) c FROM boards').get().c === 25);
    db2.close();
    const q2 = new DatabaseSync(path.join(dst, 'projects', 'quadro', 'quadro.db'), { readOnly: true });
    check('contas do Quadro migraram', q2.prepare('SELECT COUNT(*) c FROM contas').get().c === 2);
    q2.close();
    check('segredo do destino preservado', fs.readFileSync(path.join(dst, 'data', 'keys.json'), 'utf8').includes('SEGREDO-DO-DESTINO'));
    check('pasta vazia migrou', fs.existsSync(path.join(dst, 'projects', 'pasta-vazia')));

    // 4) Import por cima de estado existente cria backup prévio.
    const imp2 = await portability.importPackage(dst, exp.path, {});
    check('backup pré-import criado', Boolean(imp2.preImportBackup) &&
      fs.existsSync(path.join(dst, 'data', 'backups', imp2.preImportBackup)), String(imp2.preImportBackup));

    // 5) Pacote corrompido é recusado e nada muda.
    const corrupt = path.join(tmp, 'corrompido.tar.gz');
    const bytes = fs.readFileSync(exp.path);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(corrupt, bytes);
    const markerBefore = sha(path.join(dst, 'projects', 'quadro', 'server.js'));
    let refused = false;
    try { await portability.importPackage(dst, corrupt, {}); } catch (e) { refused = true; }
    check('pacote corrompido recusado', refused);
    check('nada mudou após recusa', sha(path.join(dst, 'projects', 'quadro', 'server.js')) === markerBefore);

    // 6) Segredos criptografados: senha errada recusa, certa restaura.
    const expS = await portability.exportPackage(src, {
      destDir: path.join(tmp, 'pacotes'), name: 'com-segredos.tar.gz',
      includeSecrets: true, passphrase: 'senha-do-dono-123',
    });
    check('export com segredos criptografados', expS.secretsIncluded === true);
    const rawS = execFileSync('tar', ['-xzOf', expS.path], { maxBuffer: 64 * 1024 * 1024 }).toString('latin1');
    check('segredo não aparece em texto nem no pacote com segredos', !rawS.includes('SEGREDO-STRIPE-abcde'));
    let wrongRefused = false;
    try { await portability.importPackage(dst, expS.path, { passphrase: 'senha-errada' }); } catch (e) { wrongRefused = e.code === 'PASSPHRASE_WRONG'; }
    check('senha errada recusada antes de mexer', wrongRefused);
    let missingRefused = false;
    try { await portability.importPackage(dst, expS.path, {}); } catch (e) { missingRefused = e.code === 'PASSPHRASE_REQUIRED'; }
    check('sem senha recusado', missingRefused);
    await portability.importPackage(dst, expS.path, { passphrase: 'senha-do-dono-123' });
    check('segredo restaurado com a senha certa',
      fs.readFileSync(path.join(dst, 'projects', 'quadro', '.env'), 'utf8').includes('SEGREDO-STRIPE-abcde'));
    check('segredo restaurado com permissão 600',
      (fs.statSync(path.join(dst, 'projects', 'quadro', '.env')).mode & 0o777) === 0o600);

    // 7) Backup automático com rotação.
    portability.writeAutoConfig(dst, { enabled: true, intervalHours: 24, keep: 2, dir: 'data/backups/auto' });
    const a1 = await portability.runAutoBackup(dst);
    await new Promise((r) => setTimeout(r, 1100));
    const a2 = await portability.runAutoBackup(dst);
    await new Promise((r) => setTimeout(r, 1100));
    const a3 = await portability.runAutoBackup(dst);
    const autos = fs.readdirSync(path.join(dst, 'data', 'backups', 'auto')).filter((n) => n.startsWith('auto-'));
    check('backup automático cria pacote', Boolean(a1.file && a2.file && a3.file));
    check('rotação mantém só os N mais recentes', autos.length === 2, autos.join(','));
    const vAuto = await portability.verifyPackage(path.join(dst, 'data', 'backups', 'auto', a3.file), {});
    check('backup automático é pacote íntegro importável', vAuto.manifest.format === 'morais-vps-portability');
    fs.rmSync(vAuto.staging, { recursive: true, force: true });
    check('backup automático não está vencido logo após rodar', portability.autoBackupDue(dst) === false);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('\nPORTABILITY: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('ERRO NO TESTE:', e); process.exitCode = 1; });
