// services/portability.js — portabilidade total da VPS (mudar de provedor sem perder nada).
//
// Um pacote .tar.gz com TUDO que é do usuário: data/ (banco SQLite com snapshot
// consistente via VACUUM INTO, configurações, uploads), projects/ (código e arquivos
// de cada projeto/app, incluindo dados que os apps guardam dentro deles) e .vps/.
// O pacote leva manifest.json com versão, contagens e SHA-256 de cada arquivo.
//
// Segredos (chaves de IA/GitHub/Stripe, .env dos projetos, chaves privadas):
//   - por padrão NÃO entram no pacote (só os caminhos vão listados no manifesto);
//   - opcional: entram criptografados (AES-256-GCM + scrypt) com uma senha que
//     só o dono sabe. Sem a senha certa, a importação é recusada antes de mexer
//     em qualquer coisa.
// Na importação sem segredos, os segredos que já existem no destino são
// PRESERVADOS (nunca apagados).
//
// Importação: verifica o pacote inteiro (gzip, manifesto, tamanho e SHA-256 de
// cada arquivo, caminhos seguros) ANTES de tocar no estado atual; pacote
// corrompido/parcial é recusado com nada alterado. Antes de trocar as pastas,
// cria um backup automático do estado atual (pre-import-*.tar.gz em data/backups).
//
// Só módulos built-in do Node + tar do sistema (igual aos backups existentes).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const FORMAT = 'morais-vps-portability';
const FORMAT_VERSION = 1;
const MB = 1024 * 1024;

// Pastas do usuário que viajam no pacote (relativas à raiz da VPS).
const PAYLOAD_DIRS = ['data', 'projects', '.vps'];
// Nunca viajam: backups/exports antigos (o pacote É o backup), dependências
// reinstaláveis e histórico git (código vai; histórico se recupera do GitHub).
const SKIP_DIRS = new Set(['node_modules', '.git']);
const SKIP_PATHS = new Set(['data/backups', 'data/exports', 'data/imports']);

// Arquivos de segredo: fora do pacote por padrão.
function isSecretPath(rel) {
  const base = path.posix.basename(rel);
  if (rel === 'data/keys.json' || rel === 'data/github.json' || rel === 'data/stripe.json') return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/i.test(base)) return true;
  if (/^(credentials|secrets?|tokens?)\.json$/i.test(base)) return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa') return true;
  return false;
}
function isDbPath(rel) {
  return /\.(db|sqlite|sqlite3)$/i.test(rel);
}
function isDbSidecar(rel) {
  return /\.(db|sqlite|sqlite3)-(wal|shm|journal)$/i.test(rel);
}

function run(file, args, opts) {
  return new Promise((resolve) => {
    execFile(file, args, Object.assign({ timeout: 600000, maxBuffer: 32 * MB }, opts || {}), (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
        error: err || null,
      });
    });
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}
function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}
function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, mode: mode || 0o755 });
}
function timestampName(prefix) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return prefix + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
    '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) +
    '-' + crypto.randomBytes(2).toString('hex') + '.tar.gz';
}
function round2(n) { return Math.round(n * 100) / 100; }

// Caminho seguro dentro do pacote: relativo, sem .., sem absoluto, sem NUL.
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p && p !== '.' && p !== '..');
}

// ---------- coleta de arquivos ----------
function collect(root) {
  const files = [];   // {rel, abs, size, mode, type:'file'|'symlink', linkTarget?}
  const dirs = [];    // rel de pastas (inclui vazias)
  const secrets = []; // {rel, abs}
  const skipped = []; // {rel, reason}
  for (const top of PAYLOAD_DIRS) {
    const topAbs = path.join(root, top);
    if (!fs.existsSync(topAbs)) continue;
    dirs.push(top);
    const walk = (absDir, relDir) => {
      let entries;
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (e) { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const rel = relDir + '/' + e.name;
        const abs = path.join(absDir, e.name);
        if (SKIP_PATHS.has(rel)) { skipped.push({ rel, reason: 'pasta de backups/exports (não viaja dentro do pacote)' }); continue; }
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) { skipped.push({ rel, reason: e.name === '.git' ? 'histórico git (recuperável do GitHub)' : 'dependências reinstaláveis' }); continue; }
          dirs.push(rel);
          walk(abs, rel);
        } else if (e.isSymbolicLink()) {
          let target = '';
          try { target = fs.readlinkSync(abs); } catch (err) { continue; }
          // Link absoluto ou que escapa da raiz não viaja (poderia apontar pra fora).
          const resolved = path.resolve(path.dirname(abs), target);
          if (path.isAbsolute(target) || (resolved !== root && !resolved.startsWith(root + path.sep))) {
            skipped.push({ rel, reason: 'link simbólico para fora da VPS' });
            continue;
          }
          if (isSecretPath(rel)) { secrets.push({ rel, abs }); continue; }
          files.push({ rel, abs, size: Buffer.byteLength(target), mode: 0o777, type: 'symlink', linkTarget: target });
        } else if (e.isFile()) {
          if (isDbSidecar(rel)) continue; // snapshot consistente substitui wal/shm
          let st;
          try { st = fs.statSync(abs); } catch (err) { continue; }
          if (isSecretPath(rel)) { secrets.push({ rel, abs }); continue; }
          files.push({ rel, abs, size: st.size, mode: st.mode & 0o777, type: 'file' });
        }
      }
    };
    walk(topAbs, top);
  }
  return { files, dirs, secrets, skipped };
}

// Snapshot consistente de um SQLite: VACUUM INTO gera cópia íntegra mesmo com o
// servidor rodando e escrevendo. Se não der, o export FALHA (nunca copia torto).
function snapshotSqlite(srcAbs, destAbs) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(srcAbs, { readOnly: true });
  try {
    const escaped = destAbs.replace(/'/g, "''");
    db.exec("VACUUM INTO '" + escaped + "'");
  } finally {
    try { db.close(); } catch (e) {}
  }
}

function dbInfo(root) {
  // Contagens amigáveis do banco principal (usuários/projetos), melhor esforço.
  const info = { schemaVersion: null, users: null, projects: null, tables: {} };
  const dbFile = path.join(root, 'data', 'vps.db');
  if (!fs.existsSync(dbFile)) return info;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      for (const t of tables) {
        try { info.tables[t.name] = db.prepare('SELECT COUNT(*) c FROM "' + t.name.replace(/"/g, '""') + '"').get().c; } catch (e) {}
      }
      const ver = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
      if (ver) info.schemaVersion = ver.value;
      info.users = info.tables.users != null ? info.tables.users : null;
      info.projects = info.tables.projects != null ? info.tables.projects : null;
    } finally { try { db.close(); } catch (e) {} }
  } catch (e) {}
  return info;
}

function appVersion(root) {
  // Commit atual do código da VPS (se for checkout git), só para o manifesto.
  try {
    const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim();
    const m = head.match(/^ref:\s*(.+)$/);
    if (m) {
      const refFile = path.join(root, '.git', m[1]);
      if (fs.existsSync(refFile)) return fs.readFileSync(refFile, 'utf8').trim().slice(0, 40);
      const packed = fs.readFileSync(path.join(root, '.git', 'packed-refs'), 'utf8');
      const line = packed.split('\n').find((l) => l.endsWith(' ' + m[1]));
      if (line) return line.split(' ')[0].slice(0, 40);
    } else if (/^[0-9a-f]{40}$/.test(head)) return head;
  } catch (e) {}
  return null;
}

// ---------- segredos criptografados ----------
function encryptSecrets(secretFiles, passphrase) {
  const payload = {
    files: secretFiles.map((s) => ({
      rel: s.rel,
      mode: (fs.statSync(s.abs).mode & 0o777),
      contentB64: fs.readFileSync(s.abs).toString('base64'),
    })),
  };
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return {
    format: 'morais-vps-secrets', version: 1, kdf: 'scrypt', cipher: 'aes-256-gcm',
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64'),
  };
}
function decryptSecrets(blob, passphrase) {
  if (!blob || blob.format !== 'morais-vps-secrets') throw new Error('Bloco de segredos inválido.');
  if (!passphrase) {
    const e = new Error('Este pacote tem segredos criptografados. Informe a senha do pacote para importar.');
    e.code = 'PASSPHRASE_REQUIRED';
    throw e;
  }
  try {
    const key = crypto.scryptSync(passphrase, Buffer.from(blob.salt, 'base64'), 32, { N: 16384, r: 8, p: 1 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()]);
    const payload = JSON.parse(plain.toString('utf8'));
    if (!payload || !Array.isArray(payload.files)) throw new Error('formato');
    for (const f of payload.files) {
      if (!safeRel(f.rel) || typeof f.contentB64 !== 'string') throw new Error('formato');
    }
    return payload.files;
  } catch (e) {
    if (e.code === 'PASSPHRASE_REQUIRED') throw e;
    const err = new Error('Senha do pacote incorreta (ou segredos corrompidos). Nada foi alterado.');
    err.code = 'PASSPHRASE_WRONG';
    throw err;
  }
}

// ---------- export ----------
async function exportPackage(root, opts = {}) {
  const includeSecrets = Boolean(opts.includeSecrets);
  const passphrase = opts.passphrase || '';
  if (includeSecrets && (!passphrase || passphrase.length < 8)) {
    const e = new Error('Para incluir segredos, defina uma senha do pacote com pelo menos 8 caracteres.');
    e.status = 400;
    throw e;
  }
  const destDir = opts.destDir || path.join(root, 'data', 'exports');
  ensureDir(destDir);
  const name = opts.name || timestampName('morais-vps-export-');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.includes('..') || !name.endsWith('.tar.gz')) {
    const e = new Error('Nome de pacote inválido.');
    e.status = 400;
    throw e;
  }
  const dest = path.join(destDir, name);
  if (fs.existsSync(dest)) {
    const e = new Error('Já existe um pacote com o nome ' + name + '.');
    e.status = 409;
    throw e;
  }

  const { files, dirs, secrets, skipped } = collect(root);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-vps-export-'));
  try {
    const payloadDir = path.join(staging, 'payload');
    ensureDir(payloadDir);
    for (const d of dirs) ensureDir(path.join(payloadDir, d));

    const manifestFiles = [];
    let totalBytes = 0;
    for (const f of files) {
      const target = path.join(payloadDir, f.rel);
      ensureDir(path.dirname(target));
      if (f.type === 'symlink') {
        fs.symlinkSync(f.linkTarget, target);
        manifestFiles.push({ path: f.rel, type: 'symlink', target: f.linkTarget, size: f.size, sha256: sha256Text(f.linkTarget) });
        totalBytes += f.size;
        continue;
      }
      if (isDbPath(f.rel)) {
        try {
          snapshotSqlite(f.abs, target);
        } catch (e) {
          throw new Error('Não foi possível tirar snapshot consistente do banco ' + f.rel + ': ' + e.message + '. Export cancelado (nada foi gerado).');
        }
      } else {
        fs.copyFileSync(f.abs, target);
      }
      try { fs.chmodSync(target, f.mode); } catch (e) {}
      const st = fs.statSync(target);
      manifestFiles.push({
        path: f.rel, type: 'file', size: st.size, mode: f.mode,
        sha256: await sha256File(target),
        ...(isDbPath(f.rel) ? { sqliteSnapshot: true } : {}),
      });
      totalBytes += st.size;
    }

    let secretsBlob = null;
    if (includeSecrets && secrets.length) {
      secretsBlob = encryptSecrets(secrets, passphrase);
      fs.writeFileSync(path.join(staging, 'secrets.enc.json'), JSON.stringify(secretsBlob), { mode: 0o600 });
    }

    const info = dbInfo(root);
    const projectNames = dirs
      .filter((d) => d.startsWith('projects/') && d.split('/').length === 2)
      .map((d) => d.slice('projects/'.length));
    const manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      hostname: os.hostname(),
      platform: process.platform,
      nodeVersion: process.version,
      appCommit: appVersion(root),
      schemaVersion: info.schemaVersion,
      counts: {
        files: manifestFiles.length,
        dirs: dirs.length,
        bytes: totalBytes,
        projects: projectNames.length,
        users: info.users,
        dbTables: info.tables,
      },
      projects: projectNames,
      dirs,
      files: manifestFiles,
      secrets: {
        included: Boolean(secretsBlob),
        encrypted: Boolean(secretsBlob),
        paths: secrets.map((s) => s.rel),
        note: secretsBlob
          ? 'Segredos incluídos criptografados (AES-256-GCM). A senha não vai no pacote.'
          : 'Segredos NÃO incluídos. No destino, reconecte as chaves ou os segredos existentes lá são preservados.',
      },
      skipped,
    };
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const members = ['manifest.json', 'payload'];
    if (secretsBlob) members.push('secrets.enc.json');
    const tmpDest = dest + '.tmp-' + crypto.randomBytes(4).toString('hex');
    const r = await run('tar', ['-czf', tmpDest, '-C', staging, ...members]);
    if (r.code !== 0) {
      try { fs.unlinkSync(tmpDest); } catch (e) {}
      throw new Error('Falha ao criar o pacote com tar (código ' + r.code + '): ' + (r.stderr || '').trim().slice(0, 300) +
        (r.error && r.error.code === 'ENOENT' ? ' — o comando tar não foi encontrado neste aparelho.' : ''));
    }
    fs.renameSync(tmpDest, dest);
    try { fs.chmodSync(dest, 0o600); } catch (e) {}
    const st = fs.statSync(dest);
    return {
      ok: true, name, path: dest, sizeMB: round2(st.size / MB), size: st.size,
      createdAt: manifest.createdAt, counts: manifest.counts,
      secretsIncluded: Boolean(secretsBlob), secretPaths: manifest.secrets.paths,
      projects: projectNames,
    };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
  }
}

// ---------- verificação ----------
async function verifyPackage(file, opts = {}) {
  if (!fs.existsSync(file)) throw new Error('Pacote não encontrado: ' + file);
  const list = await run('tar', ['-tzf', file], { timeout: 300000 });
  if (list.code !== 0) {
    const e = new Error('Pacote ilegível ou corrompido (não é um .tar.gz válido). Nada foi alterado.');
    e.code = 'PACKAGE_CORRUPT';
    throw e;
  }
  for (const entry of list.stdout.split('\n')) {
    const e = entry.trim();
    if (!e) continue;
    const clean = e.replace(/\/$/, '');
    if (!safeRel(clean)) {
      const err = new Error('Pacote contém caminho perigoso (' + e.slice(0, 120) + ') e foi recusado. Nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
    if (clean !== 'manifest.json' && clean !== 'secrets.enc.json' && clean !== 'payload' && !clean.startsWith('payload/')) {
      const err = new Error('Pacote contém item inesperado (' + e.slice(0, 120) + ') e foi recusado. Nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-vps-verify-'));
  try {
    const extract = await run('tar', ['-xzf', file, '--no-same-owner', '-C', staging], { timeout: 600000 });
    if (extract.code !== 0) {
      const e = new Error('Falha ao abrir o pacote (corrompido?): ' + (extract.stderr || '').trim().slice(0, 300) + '. Nada foi alterado.');
      e.code = 'PACKAGE_CORRUPT';
      throw e;
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(staging, 'manifest.json'), 'utf8'));
    } catch (e) {
      const err = new Error('Pacote sem manifest.json válido — não é um pacote de portabilidade da VPS. Nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
    if (manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION ||
        !Array.isArray(manifest.files) || !Array.isArray(manifest.dirs)) {
      const err = new Error('Formato de pacote não reconhecido (format=' + manifest.format + ', versão=' + manifest.formatVersion + '). Nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
    const payloadDir = path.join(staging, 'payload');
    const seen = new Set();
    let totalBytes = 0;
    for (const f of manifest.files) {
      if (!safeRel(f.path) || seen.has(f.path)) {
        const err = new Error('Manifesto inválido (caminho duplicado ou perigoso: ' + String(f.path).slice(0, 120) + '). Nada foi alterado.');
        err.code = 'PACKAGE_CORRUPT';
        throw err;
      }
      seen.add(f.path);
      const abs = path.join(payloadDir, f.path);
      let lst;
      try { lst = fs.lstatSync(abs); } catch (e) {
        const err = new Error('Pacote incompleto: falta o arquivo ' + f.path + '. Nada foi alterado.');
        err.code = 'PACKAGE_CORRUPT';
        throw err;
      }
      if (f.type === 'symlink') {
        if (!lst.isSymbolicLink() || fs.readlinkSync(abs) !== f.target || sha256Text(f.target) !== f.sha256) {
          const err = new Error('Link simbólico divergente no pacote: ' + f.path + '. Nada foi alterado.');
          err.code = 'PACKAGE_CORRUPT';
          throw err;
        }
      } else {
        if (!lst.isFile() || lst.size !== f.size) {
          const err = new Error('Arquivo divergente no pacote: ' + f.path + ' (tamanho esperado ' + f.size + '). Nada foi alterado.');
          err.code = 'PACKAGE_CORRUPT';
          throw err;
        }
        const hash = await sha256File(abs);
        if (hash !== f.sha256) {
          const err = new Error('Checksum não confere: ' + f.path + '. Pacote corrompido — nada foi alterado.');
          err.code = 'PACKAGE_CORRUPT';
          throw err;
        }
      }
      totalBytes += f.size || 0;
    }
    // Nenhum arquivo a mais dentro de payload/ além dos do manifesto.
    const extra = [];
    const walkExtra = (absDir, relDir) => {
      let entries = [];
      try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) {
        const rel = relDir ? relDir + '/' + e.name : e.name;
        if (e.isDirectory()) walkExtra(path.join(absDir, e.name), rel);
        else if (!seen.has(rel)) extra.push(rel);
      }
    };
    if (fs.existsSync(payloadDir)) walkExtra(payloadDir, '');
    if (extra.length) {
      const err = new Error('Pacote contém arquivos fora do manifesto (' + extra[0] + '). Recusado — nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
    if (manifest.counts && manifest.counts.files !== manifest.files.length) {
      const err = new Error('Contagem do manifesto não confere com os arquivos. Pacote recusado — nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }

    // Banco dentro do pacote precisa estar íntegro de verdade (não só o
    // checksum): integrity_check em todo .db + contagens do vps.db conferindo
    // com o manifesto. Pacote com banco torto é recusado antes de importar.
    for (const f of manifest.files) {
      if (f.type !== 'file' || !isDbPath(f.path)) continue;
      const { DatabaseSync } = require('node:sqlite');
      let db;
      try {
        db = new DatabaseSync(path.join(payloadDir, f.path), { readOnly: true });
        const rows = db.prepare('PRAGMA integrity_check').all();
        const msgs = rows.map((r) => Object.values(r)[0]);
        if (!(msgs.length === 1 && msgs[0] === 'ok')) {
          const err = new Error('Banco ' + f.path + ' falhou no integrity_check: ' + msgs.slice(0, 3).join('; ') + '. Pacote recusado — nada foi alterado.');
          err.code = 'PACKAGE_CORRUPT'; throw err;
        }
        if (f.path === 'data/vps.db' && manifest.counts && manifest.counts.dbTables) {
          for (const [table, expected] of Object.entries(manifest.counts.dbTables)) {
            let got = null;
            try { got = db.prepare('SELECT COUNT(*) c FROM "' + table.replace(/"/g, '""') + '"').get().c; } catch (e) {}
            if (got !== expected) {
              const err = new Error('Contagem da tabela ' + table + ' não confere (manifesto ' + expected + ', banco ' + got + '). Pacote recusado — nada foi alterado.');
              err.code = 'PACKAGE_CORRUPT'; throw err;
            }
          }
        }
      } catch (e) {
        if (e.code === 'PACKAGE_CORRUPT') throw e;
        const err = new Error('Banco ' + f.path + ' ilegível no pacote: ' + e.message + '. Pacote recusado — nada foi alterado.');
        err.code = 'PACKAGE_CORRUPT'; throw err;
      } finally { try { if (db) db.close(); } catch (e) {} }
    }

    let secretFiles = null;
    const secretsFile = path.join(staging, 'secrets.enc.json');
    const hasSecretsBlob = fs.existsSync(secretsFile);
    if (manifest.secrets && manifest.secrets.included && !hasSecretsBlob) {
      const err = new Error('Manifesto diz que há segredos, mas o bloco criptografado sumiu. Pacote incompleto — nada foi alterado.');
      err.code = 'PACKAGE_CORRUPT';
      throw err;
    }
    if (hasSecretsBlob) {
      const blob = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
      // Decripta já na verificação: senha errada/ausente recusa antes de qualquer troca.
      secretFiles = decryptSecrets(blob, opts.passphrase || '');
    }

    return { manifest, staging, payloadDir, secretFiles, totalBytes };
  } catch (e) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (err) {}
    throw e;
  }
}

// ---------- import ----------
async function importPackage(root, file, opts = {}) {
  const verified = await verifyPackage(file, opts);
  const { manifest, staging, payloadDir, secretFiles } = verified;
  const rand = crypto.randomBytes(6).toString('hex');
  const oldDir = path.join(root, '.import-old-' + rand);
  const keepBackups = path.join(root, '.backups-keep-' + rand);
  const keepExports = path.join(root, '.exports-keep-' + rand);
  const keepImports = path.join(root, '.imports-keep-' + rand);
  try {
    // 1) Backup automático do estado atual antes de mexer (pacote portátil,
    //    sem segredos — os segredos atuais são preservados na troca abaixo).
    let preImport = null;
    const hasCurrent = PAYLOAD_DIRS.some((d) => {
      const abs = path.join(root, d);
      try { return fs.existsSync(abs) && fs.readdirSync(abs).length > 0; } catch (e) { return false; }
    });
    if (hasCurrent && opts.skipPreImportBackup !== true) {
      const backupsDir = path.join(root, 'data', 'backups');
      ensureDir(backupsDir);
      const pre = await exportPackage(root, {
        destDir: backupsDir,
        name: timestampName('pre-import-'),
        includeSecrets: false,
      });
      preImport = pre.name;
    }

    // 2) Segredos atuais guardados para preservar quando o pacote não os traz.
    const preservedSecrets = [];
    if (!secretFiles) {
      const { secrets } = collect(root);
      for (const s of secrets) {
        preservedSecrets.push({ rel: s.rel, content: fs.readFileSync(s.abs), mode: fs.statSync(s.abs).mode & 0o777 });
      }
    }

    // 3) Troca data/, projects/ e .vps/ pelo conteúdo do pacote.
    //    data/backups, data/exports e data/imports do destino NUNCA são apagados.
    const dataDir = path.join(root, 'data');
    const keep = [
      { from: path.join(dataDir, 'backups'), to: keepBackups, back: 'backups' },
      { from: path.join(dataDir, 'exports'), to: keepExports, back: 'exports' },
      { from: path.join(dataDir, 'imports'), to: keepImports, back: 'imports' },
    ];
    ensureDir(oldDir);
    const movedKeep = [];
    try {
      for (const k of keep) {
        if (fs.existsSync(k.from)) { fs.renameSync(k.from, k.to); movedKeep.push(k); }
      }
      for (const top of PAYLOAD_DIRS) {
        const staged = path.join(payloadDir, top);
        const target = path.join(root, top);
        if (fs.existsSync(target)) {
          fs.renameSync(target, path.join(oldDir, top.replace('.', 'dot-') + '-' + crypto.randomBytes(3).toString('hex')));
        }
        if (fs.existsSync(staged)) fs.renameSync(staged, target);
        else ensureDir(target);
      }
      ensureDir(dataDir);
      for (const k of movedKeep) {
        const back = path.join(dataDir, k.back);
        if (fs.existsSync(back)) fs.rmSync(back, { recursive: true, force: true });
        fs.renameSync(k.to, back);
      }
      // 4) Segredos: do pacote (decriptados) ou preservados do destino.
      const toWrite = secretFiles
        ? secretFiles.map((f) => ({ rel: f.rel, content: Buffer.from(f.contentB64, 'base64'), mode: f.mode || 0o600 }))
        : preservedSecrets;
      for (const s of toWrite) {
        if (!safeRel(s.rel)) continue;
        const abs = path.join(root, s.rel);
        ensureDir(path.dirname(abs));
        fs.writeFileSync(abs, s.content, { mode: 0o600 });
        try { fs.chmodSync(abs, 0o600); } catch (e) {}
      }
    } catch (e) {
      // Rollback de melhor esforço: devolve pastas guardadas e avisa onde ficou tudo.
      try {
        ensureDir(dataDir);
        for (const k of movedKeep) {
          const back = path.join(dataDir, k.back);
          if (fs.existsSync(k.to) && !fs.existsSync(back)) fs.renameSync(k.to, back);
        }
      } catch (e2) {}
      const err = new Error('Falha durante a troca das pastas importadas: ' + e.message +
        '. O estado anterior ficou guardado em ' + oldDir +
        (preImport ? ' e o backup automático é data/backups/' + preImport : '') + '.');
      err.code = 'IMPORT_FAILED';
      throw err;
    }
    try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (e) {}

    return {
      ok: true,
      preImportBackup: preImport,
      counts: manifest.counts,
      projects: manifest.projects || [],
      createdAt: manifest.createdAt,
      secretsRestored: secretFiles ? secretFiles.length : 0,
      secretsPreserved: secretFiles ? 0 : undefined,
      note: 'Importação concluída e verificada por checksum. Reinicie a VPS para reler banco e configurações.',
    };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
  }
}

// ---------- backup automático agendado ----------
const AUTO_DEFAULTS = { enabled: true, intervalHours: 24, keep: 7, dir: 'data/backups/auto', copyDir: null, lastRunAt: null, lastFile: null, lastError: null, lastVerifiedAt: null, lastCopyAt: null, lastCopyError: null, lastRestoreTestAt: null, lastRestoreTestOk: null };

function autoConfigFile(root) { return path.join(root, 'data', 'portability.json'); }
function readAutoConfig(root) {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(autoConfigFile(root), 'utf8')); } catch (e) {}
  const auto = Object.assign({}, AUTO_DEFAULTS, (cfg && cfg.autoBackup) || {});
  auto.intervalHours = Math.min(24 * 30, Math.max(1, Number(auto.intervalHours) || 24));
  auto.keep = Math.min(365, Math.max(1, Math.floor(Number(auto.keep) || 7)));
  auto.enabled = auto.enabled !== false;
  if (typeof auto.dir !== 'string' || !auto.dir.trim()) auto.dir = AUTO_DEFAULTS.dir;
  if (typeof auto.copyDir !== 'string' || !auto.copyDir.trim() || auto.copyDir.includes('\0')) auto.copyDir = null;
  return auto;
}
function writeAutoConfig(root, patch) {
  const auto = Object.assign(readAutoConfig(root), patch || {});
  auto.intervalHours = Math.min(24 * 30, Math.max(1, Number(auto.intervalHours) || 24));
  auto.keep = Math.min(365, Math.max(1, Math.floor(Number(auto.keep) || 7)));
  auto.enabled = auto.enabled !== false;
  if (typeof auto.dir !== 'string' || !auto.dir.trim() || auto.dir.includes('\0')) auto.dir = AUTO_DEFAULTS.dir;
  if (typeof auto.copyDir !== 'string' || !auto.copyDir.trim() || auto.copyDir.includes('\0')) auto.copyDir = null;
  const file = autoConfigFile(root);
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify({ autoBackup: auto }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
  return auto;
}
function resolveAutoDir(root, auto) {
  return path.isAbsolute(auto.dir) ? auto.dir : path.join(root, auto.dir);
}

// Retenção point-in-time: mantém os `keep` mais recentes (diários), mais o
// mais recente de cada uma das últimas 4 semanas e de cada um dos últimos
// 3 meses. Devolve os nomes a APAGAR. files: [{n, mtime}] (ms).
function selectRetention(files, keep, nowMs) {
  const sorted = [...files].sort((a, b) => b.mtime - a.mtime);
  const keepSet = new Set(sorted.slice(0, keep).map((f) => f.n));
  const DAY = 86400000;
  const seenWeek = new Set(); const seenMonth = new Set();
  for (const f of sorted) {
    const age = nowMs - f.mtime;
    const d = new Date(f.mtime);
    const weekKey = d.getFullYear() + '-w' + Math.floor(age / (7 * DAY));
    const monthKey = d.getFullYear() + '-' + d.getMonth();
    if (age <= 28 * DAY && !seenWeek.has(weekKey)) { seenWeek.add(weekKey); keepSet.add(f.n); }
    if (age <= 92 * DAY && !seenMonth.has(monthKey)) { seenMonth.add(monthKey); keepSet.add(f.n); }
  }
  return sorted.filter((f) => !keepSet.has(f.n)).map((f) => f.n);
}

async function runAutoBackup(root, opts = {}) {
  const auto = readAutoConfig(root);
  const dir = resolveAutoDir(root, auto);
  ensureDir(dir);
  try {
    // Segredos só entram se o dono definiu VPS_BACKUP_PASSPHRASE no aparelho
    // (senha dele, nunca guardada em arquivo pela VPS): aí vão criptografados.
    const passphrase = String(process.env.VPS_BACKUP_PASSPHRASE || '');
    const result = await exportPackage(root, {
      destDir: dir,
      name: timestampName('auto-'),
      includeSecrets: passphrase.length >= 8,
      passphrase,
    });
    // Verifica o pacote recém-criado (checksum + integrity_check + contagens)
    // ANTES de apagar qualquer backup antigo. Se não verificar, nada rotaciona.
    const verified = await verifyPackage(path.join(dir, result.name), { passphrase });
    try { fs.rmSync(verified.staging, { recursive: true, force: true }); } catch (e) {}
    // Rotação em camadas (diários + semanal + mensal), só auto-*.tar.gz.
    const autos = fs.readdirSync(dir)
      .filter((n) => /^auto-\d{8}-\d{6}(-[0-9a-f]{4})?\.tar\.gz$/.test(n))
      .map((n) => ({ n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }));
    const removed = [];
    for (const name of selectRetention(autos, auto.keep, Date.now())) {
      try { fs.unlinkSync(path.join(dir, name)); removed.push(name); } catch (e) {}
    }
    // Cópia fora do aparelho (pasta que o dono sincroniza: Drive/SD/outro
    // disco). Pronto no código; depende dele apontar copyDir na config.
    let copyError = null; let copiedTo = null;
    if (auto.copyDir) {
      try {
        const copyAbs = path.isAbsolute(auto.copyDir) ? auto.copyDir : path.join(root, auto.copyDir);
        ensureDir(copyAbs);
        const tmpCopy = path.join(copyAbs, result.name + '.tmp-' + crypto.randomBytes(3).toString('hex'));
        fs.copyFileSync(path.join(dir, result.name), tmpCopy);
        fs.renameSync(tmpCopy, path.join(copyAbs, result.name));
        copiedTo = copyAbs;
      } catch (e) { copyError = e.message; }
    }
    writeAutoConfig(root, {
      lastRunAt: new Date().toISOString(), lastFile: result.name, lastError: null,
      lastVerifiedAt: new Date().toISOString(),
      ...(copiedTo ? { lastCopyAt: new Date().toISOString(), lastCopyError: null } : {}),
      ...(copyError ? { lastCopyError: copyError } : {}),
    });
    return { ok: true, file: result.name, dir, sizeMB: result.sizeMB, counts: result.counts, rotatedOut: removed, keep: auto.keep, verified: true, copiedTo, copyError };
  } catch (e) {
    try { writeAutoConfig(root, { lastError: e.message }); } catch (err) {}
    throw e;
  }
}

// Teste de restauração SEPARADO da produção: importa o pacote numa pasta
// temporária, confere integrity_check e contagens contra o manifesto e
// apaga a cópia. Nunca toca no dado real.
async function restoreDrill(root, opts = {}) {
  const auto = readAutoConfig(root);
  let file = opts.file || null;
  if (!file) {
    const dir = resolveAutoDir(root, auto);
    const autos = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((n) => /^auto-.*\.tar\.gz$/.test(n))
          .map((n) => ({ n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)
      : [];
    if (!autos.length) throw new Error('Nenhum backup automático encontrado para testar. Rode um backup antes.');
    file = path.join(dir, autos[0].n);
  }
  const passphrase = opts.passphrase || String(process.env.VPS_BACKUP_PASSPHRASE || '');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'morais-vps-restore-test-'));
  try {
    const result = await importPackage(tmpRoot, file, { passphrase, skipPreImportBackup: true });
    const dbFile = path.join(tmpRoot, 'data', 'vps.db');
    let integrity = 'sem banco no pacote'; const counts = {};
    if (fs.existsSync(dbFile)) {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = db.prepare('PRAGMA integrity_check').all();
        integrity = rows.map((r) => Object.values(r)[0]).join('; ');
        for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
          try { counts[t.name] = db.prepare('SELECT COUNT(*) c FROM "' + t.name.replace(/"/g, '""') + '"').get().c; } catch (e) {}
        }
      } finally { try { db.close(); } catch (e) {} }
    }
    const expected = (result.counts && result.counts.dbTables) || {};
    const mismatches = Object.entries(expected).filter(([t, n]) => counts[t] !== n)
      .map(([t, n]) => t + ': manifesto ' + n + ' x restaurado ' + counts[t]);
    const ok = integrity === 'ok' && mismatches.length === 0;
    try { writeAutoConfig(root, { lastRestoreTestAt: new Date().toISOString(), lastRestoreTestOk: ok }); } catch (e) {}
    return { ok, file: path.basename(file), integrity, counts, mismatches, files: result.counts.files, projects: result.projects };
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }
}

function autoBackupDue(root) {
  const auto = readAutoConfig(root);
  if (!auto.enabled) return false;
  if (!auto.lastRunAt) return true;
  const last = Date.parse(auto.lastRunAt);
  if (!Number.isFinite(last)) return true;
  return Date.now() - last >= auto.intervalHours * 3600 * 1000;
}

// ---------- rotas do painel (admin) ----------
function createRoutes(ctx) {
  const { send, readBody, requireAdmin, audit, ROOT, DATA_DIR, sec } = ctx;
  const EXPORTS_DIR = path.join(DATA_DIR, 'exports');
  const IMPORTS_DIR = path.join(DATA_DIR, 'imports');
  let autoRunning = false;

  async function maybeAutoBackup() {
    if (autoRunning) return;
    try {
      if (!autoBackupDue(ROOT)) return;
      autoRunning = true;
      const r = await runAutoBackup(ROOT);
      audit(null, 'auto_backup', r.file, 'ok', r.sizeMB + ' MB');
    } catch (e) {
      audit(null, 'auto_backup', null, 'fail', e.message);
    } finally {
      autoRunning = false;
    }
  }
  const timer = setInterval(maybeAutoBackup, 60000);
  if (timer.unref) timer.unref();
  setTimeout(maybeAutoBackup, 15000).unref?.();

  function packageNameOk(name) {
    return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) &&
      !name.includes('..') && name.endsWith('.tar.gz');
  }
  function listExports() {
    ensureDir(EXPORTS_DIR);
    try {
      return fs.readdirSync(EXPORTS_DIR)
        .filter((n) => packageNameOk(n))
        .map((n) => {
          const st = fs.statSync(path.join(EXPORTS_DIR, n));
          return { name: n, sizeMB: round2(st.size / MB), createdAt: st.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch (e) { return []; }
  }

  async function handleStatus(req, res) {
    const auto = readAutoConfig(ROOT);
    send(res, 200, {
      exports: listExports(),
      autoBackup: Object.assign({}, auto, { dirResolved: resolveAutoDir(ROOT, auto) }),
      note: 'Exportar gera UM pacote com todos os dados (banco, projetos, uploads, configurações). Segredos só entram criptografados com senha.',
    });
  }

  async function handleExport(req, res, user) {
    const body = await readBody(req).catch(() => ({}));
    try {
      const result = await exportPackage(ROOT, {
        destDir: EXPORTS_DIR,
        includeSecrets: Boolean(body && body.includeSecrets),
        passphrase: body && typeof body.passphrase === 'string' ? body.passphrase : '',
      });
      audit(user, 'portability_export', result.name, 'ok',
        result.sizeMB + ' MB, ' + result.counts.files + ' arquivos' + (result.secretsIncluded ? ', segredos criptografados' : ', sem segredos'));
      send(res, 201, {
        ok: true, name: result.name, sizeMB: result.sizeMB, counts: result.counts,
        secretsIncluded: result.secretsIncluded, secretPaths: result.secretPaths,
        download: '/api/portability/exports/' + encodeURIComponent(result.name) + '/download',
      });
    } catch (e) {
      audit(user, 'portability_export', null, 'fail', e.message);
      send(res, e.status || 500, { error: e.message });
    }
  }

  function handleDownload(req, res, name) {
    if (!packageNameOk(name)) return send(res, 400, { error: 'Nome de pacote inválido.' });
    const file = path.join(EXPORTS_DIR, name);
    let st;
    try { st = fs.statSync(file); } catch (e) { return send(res, 404, { error: 'Pacote não encontrado: ' + name }); }
    if (!st.isFile()) return send(res, 404, { error: 'Pacote não encontrado: ' + name });
    res.writeHead(200, Object.assign({}, sec && sec.SECURITY_HEADERS, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Content-Length': st.size,
    }));
    const stream = fs.createReadStream(file);
    stream.on('error', () => { try { res.destroy(); } catch (e) {} });
    stream.pipe(res);
  }

  function handleDeleteExport(req, res, user, name) {
    if (!packageNameOk(name)) return send(res, 400, { error: 'Nome de pacote inválido.' });
    try { fs.unlinkSync(path.join(EXPORTS_DIR, name)); } catch (e) {
      if (e.code === 'ENOENT') return send(res, 404, { error: 'Pacote não encontrado: ' + name });
      return send(res, 500, { error: 'Falha ao apagar o pacote: ' + e.message });
    }
    audit(user, 'portability_export_delete', name, 'ok');
    send(res, 200, { ok: true });
  }

  // Upload do pacote em streaming (arquivo pode ser grande; sem passar pelo readBody).
  function handleImport(req, res, user, url) {
    if (req.headers['x-confirm-import'] !== 'true') {
      return send(res, 400, { error: 'Importação exige confirmação explícita (cabeçalho x-confirm-import: true). Nada foi alterado.' });
    }
    const passphrase = String(req.headers['x-vps-passphrase'] || '');
    ensureDir(IMPORTS_DIR);
    const tmpFile = path.join(IMPORTS_DIR, 'upload-' + crypto.randomBytes(6).toString('hex') + '.tar.gz');
    const MAX = 4 * 1024 * MB;
    let size = 0;
    let failed = false;
    const out = fs.createWriteStream(tmpFile, { mode: 0o600 });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX && !failed) {
        failed = true;
        try { out.destroy(); } catch (e) {}
        try { fs.unlinkSync(tmpFile); } catch (e) {}
        audit(user, 'portability_import', null, 'fail', 'pacote maior que 4 GB');
        send(res, 413, { error: 'Pacote maior que 4 GB — importação recusada. Use o CLI: vps import <arquivo>.' });
        req.destroy();
      }
    });
    req.pipe(out);
    out.on('error', (e) => {
      if (failed) return;
      failed = true;
      audit(user, 'portability_import', null, 'fail', e.message);
      send(res, 500, { error: 'Falha ao receber o pacote: ' + e.message });
    });
    out.on('finish', async () => {
      if (failed) return;
      if (size === 0) {
        try { fs.unlinkSync(tmpFile); } catch (e) {}
        return send(res, 400, { error: 'Nenhum arquivo foi enviado. Nada foi alterado.' });
      }
      try {
        const result = await importPackage(ROOT, tmpFile, { passphrase });
        audit(user, 'portability_import', null, 'ok',
          result.counts.files + ' arquivos, backup prévio: ' + (result.preImportBackup || 'nenhum'));
        const canRestart = typeof ctx.requestRestart === 'function';
        send(res, 200, Object.assign({}, result, {
          restarting: canRestart,
          note: canRestart
            ? 'Importação concluída e verificada. O servidor está reiniciando para reler tudo — aguarde e recarregue a página. Backup do estado anterior: data/backups/' + (result.preImportBackup || '—')
            : result.note,
        }));
        if (canRestart) setTimeout(() => { try { ctx.requestRestart(); } catch (e) {} }, 500);
      } catch (e) {
        audit(user, 'portability_import', null, 'fail', e.message);
        send(res, e.code === 'PASSPHRASE_REQUIRED' || e.code === 'PASSPHRASE_WRONG' || e.code === 'PACKAGE_CORRUPT' ? 400 : 500,
          { error: e.message, code: e.code || null });
      } finally {
        try { fs.unlinkSync(tmpFile); } catch (e) {}
      }
    });
  }

  async function handleAutoConfig(req, res, user) {
    const body = await readBody(req).catch(() => ({}));
    const patch = {};
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.intervalHours !== undefined) patch.intervalHours = Number(body.intervalHours);
    if (body.keep !== undefined) patch.keep = Number(body.keep);
    if (body.copyDir !== undefined) {
      if (body.copyDir !== null && (typeof body.copyDir !== 'string' || body.copyDir.includes('\0') || body.copyDir.length > 300)) {
        return send(res, 400, { error: 'Pasta de cópia externa inválida.' });
      }
      patch.copyDir = body.copyDir ? body.copyDir.trim() : null;
    }
    if (body.dir !== undefined) {
      if (typeof body.dir !== 'string' || !body.dir.trim() || body.dir.includes('\0') || body.dir.length > 300) {
        return send(res, 400, { error: 'Pasta de backup automático inválida.' });
      }
      patch.dir = body.dir.trim();
    }
    const auto = writeAutoConfig(ROOT, patch);
    audit(user, 'auto_backup_config', null, 'ok', JSON.stringify({ enabled: auto.enabled, intervalHours: auto.intervalHours, keep: auto.keep, dir: auto.dir }));
    send(res, 200, { ok: true, autoBackup: Object.assign({}, auto, { dirResolved: resolveAutoDir(ROOT, auto) }) });
  }

  async function handleAutoRun(req, res, user) {
    if (autoRunning) return send(res, 409, { error: 'Um backup automático já está rodando.' });
    autoRunning = true;
    try {
      const r = await runAutoBackup(ROOT);
      audit(user, 'auto_backup', r.file, 'ok', r.sizeMB + ' MB (manual)');
      send(res, 201, { ok: true, file: r.file, sizeMB: r.sizeMB, counts: r.counts, rotatedOut: r.rotatedOut });
    } catch (e) {
      audit(user, 'auto_backup', null, 'fail', e.message);
      send(res, 500, { error: e.message });
    } finally {
      autoRunning = false;
    }
  }

  async function handleRestoreTest(req, res, user) {
    try {
      const r = await restoreDrill(ROOT);
      audit(user, 'restore_test', r.file, r.ok ? 'ok' : 'fail',
        'integrity=' + r.integrity + (r.mismatches.length ? '; divergências: ' + r.mismatches.join(', ') : ''));
      send(res, r.ok ? 200 : 500, Object.assign({ ok: r.ok }, r));
    } catch (e) {
      audit(user, 'restore_test', null, 'fail', e.message);
      send(res, 500, { error: e.message });
    }
  }

  return async function portabilityRoutes(req, res, url, authUser) {
    const method = req.method;
    const pathname = url.pathname;
    const routes = [
      ['GET', /^\/api\/portability$/, () => handleStatus(req, res)],
      ['POST', /^\/api\/portability\/export$/, () => handleExport(req, res, authUser)],
      ['GET', /^\/api\/portability\/exports\/([^/]+)\/download$/, (m) => handleDownload(req, res, safeDecode(m[1]))],
      ['DELETE', /^\/api\/portability\/exports\/([^/]+)$/, (m) => handleDeleteExport(req, res, authUser, safeDecode(m[1]))],
      ['POST', /^\/api\/portability\/import$/, () => handleImport(req, res, authUser, url)],
      ['POST', /^\/api\/portability\/auto-backup\/config$/, () => handleAutoConfig(req, res, authUser)],
      ['POST', /^\/api\/portability\/auto-backup\/run$/, () => handleAutoRun(req, res, authUser)],
      ['POST', /^\/api\/portability\/restore-test$/, () => handleRestoreTest(req, res, authUser)],
    ];
    function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
    for (const [routeMethod, regex, handler] of routes) {
      if (method !== routeMethod) continue;
      const m = pathname.match(regex);
      if (!m) continue;
      if (!requireAdmin(authUser, res, pathname)) return true;
      await handler(m);
      return true;
    }
    return false;
  };
}

module.exports = {
  FORMAT, FORMAT_VERSION,
  exportPackage, verifyPackage, importPackage,
  readAutoConfig, writeAutoConfig, runAutoBackup, autoBackupDue, resolveAutoDir,
  selectRetention, restoreDrill,
  isSecretPath, createRoutes,
};
