// services/db.js — banco real (node:sqlite) do VPS-ANDROID.
// Schema versionado, migração segura (CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE),
// RLS por políticas com default-deny. Nenhum valor de segredo é guardado aqui como
// texto legível fora de db_data (valores do /api/db, arquivo chmod 600); as chaves de
// IA/GitHub/Stripe continuam nos arquivos data/*.json — aqui só há referência
// (keys_meta: provider + has_key).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const TABLES = ['users', 'projects', 'files_meta', 'keys_meta', 'db_data', 'audit_log', 'policies', 'sessions'];
const ACTIONS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function seedPolicies(db) {
  const ins = db.prepare('INSERT OR IGNORE INTO policies(table_name, action, role, rule, enabled) VALUES(?,?,?,?,1)');
  for (const t of TABLES) {
    for (const a of ACTIONS) ins.run(t, a, 'admin', 'allow_all');
  }
  // user: só as próprias linhas em projects e db_data; só a si mesmo em users.
  // Sem política para audit_log e policies => default-deny (não vê nenhum dos dois).
  for (const a of ['SELECT', 'INSERT', 'UPDATE']) {
    ins.run('projects', a, 'user', 'own_only');
    ins.run('db_data', a, 'user', 'own_only');
  }
  ins.run('users', 'SELECT', 'user', 'self_only');
}

function migrateLegacy(db, opts) {
  // Projetos que já existem no disco + aparelho em .vps/projects.json.
  // owner_id NULL (órfão) até o primeiro admin ser criado; o setup os adota.
  try {
    const map = {};
    if (opts.devicesFile && fs.existsSync(opts.devicesFile)) {
      try { Object.assign(map, JSON.parse(fs.readFileSync(opts.devicesFile, 'utf8'))); } catch (e) {}
    }
    if (opts.projectsDir && fs.existsSync(opts.projectsDir)) {
      const ins = db.prepare('INSERT OR IGNORE INTO projects(name, owner_id, device, created_at) VALUES(?,?,?,?)');
      for (const e of fs.readdirSync(opts.projectsDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const device = (map[e.name] && map[e.name].device) || 'Este aparelho';
        ins.run(e.name, null, device, new Date().toISOString());
      }
    }
  } catch (e) { /* migração nunca pode derrubar o boot */ }
  // Dados legados do /api/db (data/vps-data.json). Os arquivos antigos NÃO são apagados.
  try {
    if (opts.legacyDbFile && fs.existsSync(opts.legacyDbFile)) {
      const data = JSON.parse(fs.readFileSync(opts.legacyDbFile, 'utf8'));
      const ins = db.prepare('INSERT OR IGNORE INTO db_data(key, owner_id, value, updated_at) VALUES(?,?,?,?)');
      for (const [k, v] of Object.entries(data || {})) {
        if (typeof k === 'string' && k) ins.run(k, null, String(v ?? ''), new Date().toISOString());
      }
    }
  } catch (e) {}
}

function openDb(dataDir, opts = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'vps.db');
  const db = new DatabaseSync(dbPath);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS users(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      owner_id INTEGER,
      device TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS files_meta(
      project_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id, path)
    );
    CREATE TABLE IF NOT EXISTS keys_meta(
      provider TEXT PRIMARY KEY,
      has_key INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS db_data(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      owner_id INTEGER,
      value TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE(key, owner_id)
    );
    CREATE TABLE IF NOT EXISTS audit_log(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      action TEXT NOT NULL,
      target TEXT,
      result TEXT NOT NULL,
      detail TEXT
    );
    CREATE TABLE IF NOT EXISTS policies(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      action TEXT NOT NULL,
      role TEXT NOT NULL,
      rule TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      UNIQUE(table_name, action, role)
    );
  `);

  // Migração tolerante para bancos criados por versões anteriores.
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  try {
    if (!cols('users').has('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
    if (!cols('projects').has('owner_id')) db.exec('ALTER TABLE projects ADD COLUMN owner_id INTEGER');
    if (!cols('db_data').has('owner_id')) db.exec('ALTER TABLE db_data ADD COLUMN owner_id INTEGER');
  } catch (e) {}

  const ver = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  if (!ver) db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?)").run(String(SCHEMA_VERSION));

  if (db.prepare('SELECT COUNT(*) c FROM policies').get().c === 0) seedPolicies(db);
  migrateLegacy(db, opts);
  try { db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now()); } catch (e) {}

  const nowIso = () => new Date().toISOString();

  return {
    dbPath,

    // ---------- usuários ----------
    countUsers() { return db.prepare('SELECT COUNT(*) c FROM users').get().c; },
    countAdmins() { return db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c; },
    getUserByUsername(username) {
      return db.prepare('SELECT * FROM users WHERE username=?').get(username) || null;
    },
    getUserById(id) {
      return db.prepare('SELECT * FROM users WHERE id=?').get(id) || null;
    },
    createUser(username, passwordHash, role) {
      const r = db.prepare('INSERT INTO users(username, password_hash, role, created_at) VALUES(?,?,?,?)')
        .run(username, passwordHash, role, nowIso());
      return { id: Number(r.lastInsertRowid), username, role };
    },
    listUsers() {
      // Nunca devolve o hash.
      return db.prepare('SELECT id, username, role, created_at FROM users ORDER BY id').all();
    },
    deleteUser(id) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM users WHERE id=?').run(id);
    },

    // ---------- sessões ----------
    createSession(tokenHash, userId, expiresAt) {
      db.prepare('INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES(?,?,?,?)')
        .run(tokenHash, userId, expiresAt, Date.now());
    },
    getSessionByHash(tokenHash) {
      const row = db.prepare(
        'SELECT s.*, u.id AS uid, u.username, u.role FROM sessions s ' +
        'LEFT JOIN users u ON u.id = s.user_id WHERE s.token_hash=?'
      ).get(tokenHash);
      if (!row) return null;
      return {
        token_hash: row.token_hash, user_id: row.user_id,
        expires_at: row.expires_at, created_at: row.created_at,
        user: row.uid ? { id: row.uid, username: row.username, role: row.role } : null,
      };
    },
    deleteSession(tokenHash) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash); },

    // ---------- projetos ----------
    upsertProject(name, ownerId, device) {
      db.prepare(
        'INSERT INTO projects(name, owner_id, device, created_at) VALUES(?,?,?,?) ' +
        'ON CONFLICT(name) DO UPDATE SET device=excluded.device'
      ).run(name, ownerId, device || 'Este aparelho', nowIso());
      return this.getProjectByName(name);
    },
    getProjectByName(name) {
      return db.prepare('SELECT * FROM projects WHERE name=?').get(name) || null;
    },
    listProjectsDb() { return db.prepare('SELECT * FROM projects ORDER BY name').all(); },
    deleteProject(name) { db.prepare('DELETE FROM projects WHERE name=?').run(name); },
    assignOrphans(adminId) {
      db.prepare('UPDATE projects SET owner_id=? WHERE owner_id IS NULL').run(adminId);
      db.prepare('UPDATE db_data SET owner_id=? WHERE owner_id IS NULL').run(adminId);
    },

    // ---------- files_meta ----------
    filesMetaUpsert(projectId, relPath) {
      db.prepare('INSERT INTO files_meta(project_id, path, updated_at) VALUES(?,?,?) ' +
        'ON CONFLICT(project_id, path) DO UPDATE SET updated_at=excluded.updated_at')
        .run(projectId, relPath, nowIso());
    },

    // ---------- keys_meta (só referências, nunca valores) ----------
    keysMetaUpsert(provider, hasKey) {
      db.prepare('INSERT INTO keys_meta(provider, has_key, updated_at) VALUES(?,?,?) ' +
        'ON CONFLICT(provider) DO UPDATE SET has_key=excluded.has_key, updated_at=excluded.updated_at')
        .run(provider, hasKey ? 1 : 0, nowIso());
    },
    keysMetaAll() { return db.prepare('SELECT * FROM keys_meta ORDER BY provider').all(); },

    // ---------- db_data (tabela de dados do /api/db) ----------
    dbDataKeys(ownerId) {
      if (ownerId === null || ownerId === undefined) {
        return db.prepare('SELECT DISTINCT key FROM db_data ORDER BY key').all();
      }
      return db.prepare('SELECT DISTINCT key FROM db_data WHERE owner_id=? ORDER BY key').all(ownerId);
    },
    dbDataSet(key, ownerId, value) {
      db.prepare('INSERT INTO db_data(key, owner_id, value, updated_at) VALUES(?,?,?,?) ' +
        'ON CONFLICT(key, owner_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(key, ownerId, value, nowIso());
    },
    dbDataDelete(key, ownerId) {
      if (ownerId === null || ownerId === undefined) {
        db.prepare('DELETE FROM db_data WHERE key=?').run(key);
      } else {
        db.prepare('DELETE FROM db_data WHERE key=? AND owner_id=?').run(key, ownerId);
      }
    },
    dbDataAllValues() { return db.prepare('SELECT key, value FROM db_data').all(); },

    // ---------- auditoria ----------
    audit(action, { userId = null, username = null, target = null, result = 'ok', detail = null } = {}) {
      db.prepare('INSERT INTO audit_log(at, user_id, username, action, target, result, detail) VALUES(?,?,?,?,?,?,?)')
        .run(nowIso(), userId, username, action, target, result, detail);
    },
    auditList(limit = 200) {
      return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
    },

    // ---------- políticas / RLS ----------
    listPolicies() { return db.prepare('SELECT * FROM policies ORDER BY table_name, action, role').all(); },
    upsertPolicy(tableName, action, role, rule, enabled) {
      db.prepare('INSERT INTO policies(table_name, action, role, rule, enabled) VALUES(?,?,?,?,?) ' +
        'ON CONFLICT(table_name, action, role) DO UPDATE SET rule=excluded.rule, enabled=excluded.enabled')
        .run(tableName, action, role, rule, enabled ? 1 : 0);
      return db.prepare('SELECT * FROM policies WHERE table_name=? AND action=? AND role=?').get(tableName, action, role);
    },
    deletePolicy(id) { db.prepare('DELETE FROM policies WHERE id=?').run(id); },
    // Default-deny: sem política habilitada permitindo, nega.
    checkPolicy(user, table, action, row) {
      if (!user) return false;
      const pol = db.prepare(
        'SELECT * FROM policies WHERE table_name=? AND action=? AND role=? AND enabled=1'
      ).get(table, action, user.role);
      if (!pol) return false;
      if (pol.rule === 'allow_all') return true;
      if (pol.rule === 'own_only') {
        return !!row && row.owner_id !== null && row.owner_id !== undefined &&
          Number(row.owner_id) === Number(user.id);
      }
      if (pol.rule === 'self_only') {
        return !!row && Number(row.id) === Number(user.id);
      }
      return false; // regra desconhecida => nega
    },
  };
}

module.exports = { openDb, SCHEMA_VERSION, TABLES, ACTIONS };
