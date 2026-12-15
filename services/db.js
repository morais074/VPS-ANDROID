// services/db.js — banco real (node:sqlite) do VPS-ANDROID.
// Schema versionado, migração segura (CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE),
// RLS por políticas com default-deny. Nenhum valor de segredo é guardado aqui como
// texto legível fora de db_data (valores do /api/db, arquivo chmod 600); as chaves de
// IA/GitHub/Stripe continuam nos arquivos data/*.json — aqui só há referência
// (keys_meta: provider + has_key).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 3;
const TRASH_DAYS = 30; // lixeira: soft delete fica restaurável por 30 dias
const TABLES = ['users', 'projects', 'files_meta', 'keys_meta', 'db_data', 'audit_log', 'policies', 'sessions',
  'billing_products', 'billing_prices', 'billing_customers', 'billing_subscriptions', 'billing_payments', 'billing_events'];
const ACTIONS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
// Billing (Stripe): catálogo é legível por qualquer usuário logado; clientes,
// assinaturas e pagamentos são own_only (owner_id = usuário do painel que
// criou o checkout); eventos de webhook são só admin (sem política p/ user).
const BILLING_OWN_TABLES = ['billing_customers', 'billing_subscriptions', 'billing_payments'];
const BILLING_CATALOG_TABLES = ['billing_products', 'billing_prices'];

function seedPoliciesFor(db, tables) {
  const ins = db.prepare('INSERT OR IGNORE INTO policies(table_name, action, role, rule, enabled) VALUES(?,?,?,?,1)');
  for (const t of tables) {
    for (const a of ACTIONS) ins.run(t, a, 'admin', 'allow_all');
    if (BILLING_CATALOG_TABLES.includes(t)) ins.run(t, 'SELECT', 'user', 'allow_all');
    if (BILLING_OWN_TABLES.includes(t)) ins.run(t, 'SELECT', 'user', 'own_only');
  }
  if (tables.includes('projects') || tables.includes('db_data')) {
    // user: só as próprias linhas em projects e db_data; só a si mesmo em users.
    // Sem política para audit_log e policies => default-deny (não vê nenhum dos dois).
    for (const a of ['SELECT', 'INSERT', 'UPDATE']) {
      ins.run('projects', a, 'user', 'own_only');
      ins.run('db_data', a, 'user', 'own_only');
    }
    ins.run('users', 'SELECT', 'user', 'self_only');
  }
}

function seedPolicies(db) {
  seedPoliciesFor(db, TABLES);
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
  // Durabilidade: WAL + synchronous=FULL = commit confirmado não se perde se
  // o aparelho desligar; busy_timeout evita erro com escrita concorrente.
  try { db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;'); } catch (e) {}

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
    -- Billing Stripe (v2): espelho local do catálogo + estado por cliente.
    -- Nenhum segredo aqui: a chave e o webhook secret ficam em data/stripe.json (600).
    CREATE TABLE IF NOT EXISTS billing_products(
      stripe_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      description TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      livemode INTEGER NOT NULL DEFAULT 0,
      metadata TEXT,
      synced_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_prices(
      stripe_id TEXT PRIMARY KEY,
      product_id TEXT,
      currency TEXT NOT NULL DEFAULT '',
      unit_amount INTEGER,
      type TEXT NOT NULL DEFAULT 'one_time',
      recurring_interval TEXT,
      recurring_interval_count INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      livemode INTEGER NOT NULL DEFAULT 0,
      lookup_key TEXT,
      synced_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_customers(
      stripe_id TEXT PRIMARY KEY,
      owner_id INTEGER,
      email TEXT,
      name TEXT,
      livemode INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_subscriptions(
      stripe_id TEXT PRIMARY KEY,
      customer_id TEXT,
      owner_id INTEGER,
      status TEXT NOT NULL DEFAULT 'incomplete',
      price_id TEXT,
      product_id TEXT,
      currency TEXT,
      amount INTEGER,
      current_period_end INTEGER,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      livemode INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_payments(
      stripe_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'checkout_session',
      customer_id TEXT,
      owner_id INTEGER,
      mode TEXT,
      status TEXT,
      payment_status TEXT,
      amount_total INTEGER,
      currency TEXT,
      livemode INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS billing_events(
      event_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      livemode INTEGER NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'processed',
      processed_at TEXT NOT NULL
    );
  `);

  // Migração tolerante para bancos criados por versões anteriores.
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  try {
    if (!cols('users').has('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
    if (!cols('projects').has('owner_id')) db.exec('ALTER TABLE projects ADD COLUMN owner_id INTEGER');
    if (!cols('db_data').has('owner_id')) db.exec('ALTER TABLE db_data ADD COLUMN owner_id INTEGER');
    // v3: soft delete (lixeira 30 dias) em usuários, projetos e db_data.
    for (const t of ['users', 'projects', 'db_data']) {
      if (!cols(t).has('deleted_at')) db.exec('ALTER TABLE ' + t + ' ADD COLUMN deleted_at TEXT');
      if (!cols(t).has('deleted_by')) db.exec('ALTER TABLE ' + t + ' ADD COLUMN deleted_by TEXT');
    }
  } catch (e) {}

  // Índices das consultas por dono/usuário (RLS e billing): sem eles é
  // varredura completa da tabela a cada listagem. IF NOT EXISTS = idempotente
  // em banco novo e antigo; tabelas de hoje são pequenas, é prevenção barata.
  try { db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_db_data_owner ON db_data(owner_id);
    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
    CREATE INDEX IF NOT EXISTS idx_billing_prices_product ON billing_prices(product_id);
    CREATE INDEX IF NOT EXISTS idx_billing_customers_owner ON billing_customers(owner_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_billing_subs_owner ON billing_subscriptions(owner_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_billing_payments_owner ON billing_payments(owner_id, updated_at DESC);
  `); } catch (e) { /* índice é otimização: nunca impede o boot */ }

  const ver = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  if (!ver) db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?)").run(String(SCHEMA_VERSION));
  else if (Number(ver.value) < SCHEMA_VERSION) {
    db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(String(SCHEMA_VERSION));
  }

  if (db.prepare('SELECT COUNT(*) c FROM policies').get().c === 0) seedPolicies(db);
  else {
    // Banco de versão anterior: semeia só as tabelas novas (billing) que ainda
    // não têm nenhuma política — sem ressuscitar política que o admin apagou.
    const missing = TABLES.filter((t) =>
      db.prepare('SELECT COUNT(*) c FROM policies WHERE table_name=?').get(t).c === 0);
    if (missing.length) seedPoliciesFor(db, missing);
  }
  migrateLegacy(db, opts);
  try { db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now()); } catch (e) {}
  // Poda no boot: auditoria/eventos crescem com cada requisição negada —
  // sem teto, um robô enche o disco do aparelho. Mantém os mais recentes.
  try {
    db.prepare('DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT 10000)').run();
    db.prepare('DELETE FROM billing_events WHERE event_id NOT IN (SELECT event_id FROM billing_events ORDER BY processed_at DESC LIMIT 10000)').run();
  } catch (e) {}

  // Lixeira: só apaga de vez o que foi excluído há mais de 30 dias.
  try {
    const cutoff = new Date(Date.now() - TRASH_DAYS * 86400000).toISOString();
    for (const t of ['users', 'projects', 'db_data']) {
      db.prepare('DELETE FROM ' + t + ' WHERE deleted_at IS NOT NULL AND deleted_at < ?').run(cutoff);
    }
  } catch (e) {}

  const nowIso = () => new Date().toISOString();
  let auditSincePrune = 0;

  return {
    dbPath,

    // ---------- usuários ----------
    countUsers() { return db.prepare('SELECT COUNT(*) c FROM users WHERE deleted_at IS NULL').get().c; },
    countAdmins() { return db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND deleted_at IS NULL").get().c; },
    getUserByUsername(username) {
      // COLLATE NOCASE: "Wenderson" no tablet e "wenderson" da nuvem
      // sao a mesma conta; login nao falha por maiuscula.
      return db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE AND deleted_at IS NULL').get(username) || null;
    },
    getUserById(id) {
      return db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NULL').get(id) || null;
    },
    createUser(username, passwordHash, role) {
      const r = db.prepare('INSERT INTO users(username, password_hash, role, created_at) VALUES(?,?,?,?)')
        .run(username, passwordHash, role, nowIso());
      return { id: Number(r.lastInsertRowid), username, role };
    },
    listUsers() {
      // Nunca devolve o hash.
      return db.prepare('SELECT id, username, role, created_at FROM users WHERE deleted_at IS NULL ORDER BY id LIMIT 1000').all();
    },
    // Soft delete: vai para a lixeira por 30 dias (restaurável), sessões caem
    // na hora e o nome é liberado com sufixo. hard=true só p/ usuário
    // temporário de auditoria criado segundos antes.
    deleteUser(id, opts = {}) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      if (opts.hard) { db.prepare('DELETE FROM users WHERE id=?').run(id); return; }
      const row = db.prepare('SELECT username FROM users WHERE id=? AND deleted_at IS NULL').get(id);
      if (!row) return;
      db.prepare('UPDATE users SET deleted_at=?, deleted_by=?, username=? WHERE id=?')
        .run(nowIso(), opts.by || null, row.username + '#excluido-' + id, id);
    },
    restoreUser(id) {
      const row = db.prepare('SELECT * FROM users WHERE id=? AND deleted_at IS NOT NULL').get(id);
      if (!row) return { ok: false, error: 'usuário não está na lixeira' };
      const name = row.username.replace(/#excluido-\d+$/, '');
      if (this.getUserByUsername(name)) return { ok: false, error: 'já existe usuário ativo com o nome ' + name };
      db.prepare('UPDATE users SET deleted_at=NULL, deleted_by=NULL, username=? WHERE id=?').run(name, id);
      return { ok: true, username: name };
    },
    updateUserPassword(id, passwordHash) {
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash, id);
    },
    // Troca de senha derruba as OUTRAS sessões (a atual continua, se exceptHash).
    deleteSessionsForUser(userId, exceptTokenHash) {
      if (exceptTokenHash) {
        db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(userId, exceptTokenHash);
      } else {
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
      }
    },

    // ---------- sessões ----------
    createSession(tokenHash, userId, expiresAt) {
      db.prepare('INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES(?,?,?,?)')
        .run(tokenHash, userId, expiresAt, Date.now());
    },
    getSessionByHash(tokenHash) {
      const row = db.prepare(
        'SELECT s.*, u.id AS uid, u.username, u.role FROM sessions s ' +
        'LEFT JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL WHERE s.token_hash=?'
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
        'ON CONFLICT(name) DO UPDATE SET device=excluded.device, deleted_at=NULL, deleted_by=NULL'
      ).run(name, ownerId, device || 'Este aparelho', nowIso());
      return this.getProjectByName(name);
    },
    getProjectByName(name) {
      return db.prepare('SELECT * FROM projects WHERE name=? AND deleted_at IS NULL').get(name) || null;
    },
    listProjectsDb() { return db.prepare('SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY name').all(); },
    deleteProject(name, opts = {}) {
      if (opts.hard) { db.prepare('DELETE FROM projects WHERE name=?').run(name); return; }
      db.prepare('UPDATE projects SET deleted_at=?, deleted_by=? WHERE name=? AND deleted_at IS NULL')
        .run(nowIso(), opts.by || null, name);
    },
    restoreProject(name) {
      const r = db.prepare('UPDATE projects SET deleted_at=NULL, deleted_by=NULL WHERE name=? AND deleted_at IS NOT NULL').run(name);
      return { ok: Number(r.changes) > 0 };
    },
    assignOrphans(adminId) {
      db.prepare('UPDATE projects SET owner_id=? WHERE owner_id IS NULL AND deleted_at IS NULL').run(adminId);
      db.prepare('UPDATE db_data SET owner_id=? WHERE owner_id IS NULL AND deleted_at IS NULL').run(adminId);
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
        return db.prepare('SELECT DISTINCT key FROM db_data WHERE deleted_at IS NULL ORDER BY key').all();
      }
      return db.prepare('SELECT DISTINCT key FROM db_data WHERE owner_id=? AND deleted_at IS NULL ORDER BY key').all(ownerId);
    },
    dbDataSet(key, ownerId, value) {
      db.prepare('INSERT INTO db_data(key, owner_id, value, updated_at) VALUES(?,?,?,?) ' +
        'ON CONFLICT(key, owner_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, deleted_at=NULL, deleted_by=NULL')
        .run(key, ownerId, value, nowIso());
    },
    dbDataDelete(key, ownerId, opts = {}) {
      if (opts.hard) {
        if (ownerId === null || ownerId === undefined) db.prepare('DELETE FROM db_data WHERE key=?').run(key);
        else db.prepare('DELETE FROM db_data WHERE key=? AND owner_id=?').run(key, ownerId);
        return;
      }
      if (ownerId === null || ownerId === undefined) {
        db.prepare('UPDATE db_data SET deleted_at=?, deleted_by=? WHERE key=? AND deleted_at IS NULL').run(nowIso(), opts.by || null, key);
      } else {
        db.prepare('UPDATE db_data SET deleted_at=?, deleted_by=? WHERE key=? AND owner_id=? AND deleted_at IS NULL').run(nowIso(), opts.by || null, key, ownerId);
      }
    },
    dbDataAllValues() { return db.prepare('SELECT key, value FROM db_data WHERE deleted_at IS NULL').all(); },
    // Lixeira (30 dias): o que foi excluído, por quem, e restauração.
    trashList() {
      const out = [];
      for (const r of db.prepare('SELECT id, username, role, deleted_at, deleted_by FROM users WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all())
        out.push({ kind: 'user', id: r.id, label: r.username.replace(/#excluido-\d+$/, ''), deletedAt: r.deleted_at, deletedBy: r.deleted_by });
      for (const r of db.prepare('SELECT id, name, deleted_at, deleted_by FROM projects WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all())
        out.push({ kind: 'project', id: r.id, label: r.name, deletedAt: r.deleted_at, deletedBy: r.deleted_by });
      for (const r of db.prepare('SELECT id, key, owner_id, deleted_at, deleted_by FROM db_data WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500').all())
        out.push({ kind: 'db_data', id: r.id, label: r.key, ownerId: r.owner_id, deletedAt: r.deleted_at, deletedBy: r.deleted_by });
      return out;
    },
    restoreTrash(kind, id) {
      if (kind === 'user') return this.restoreUser(Number(id));
      const table = kind === 'project' ? 'projects' : kind === 'db_data' ? 'db_data' : null;
      if (!table) return { ok: false, error: 'tipo inválido' };
      const r = db.prepare('UPDATE ' + table + ' SET deleted_at=NULL, deleted_by=NULL WHERE id=? AND deleted_at IS NOT NULL').run(Number(id));
      return Number(r.changes) > 0 ? { ok: true } : { ok: false, error: 'item não está na lixeira' };
    },
    integrityCheck() {
      try {
        const rows = db.prepare('PRAGMA integrity_check').all();
        const msgs = rows.map((r) => Object.values(r)[0]);
        return { ok: msgs.length === 1 && msgs[0] === 'ok', messages: msgs };
      } catch (e) { return { ok: false, messages: [e.message] }; }
    },

    // ---------- auditoria ----------
    audit(action, { userId = null, username = null, target = null, result = 'ok', detail = null } = {}) {
      db.prepare('INSERT INTO audit_log(at, user_id, username, action, target, result, detail) VALUES(?,?,?,?,?,?,?)')
        .run(nowIso(), userId, username, action, target, result, detail);
      // Alerta de exclusão em massa: 10+ exclusões em 1h geram registro
      // próprio na auditoria (visível no painel) — nunca silencioso.
      if (result === 'ok' && /delete|exclu/i.test(action) && action !== 'mass_delete_alert') {
        try {
          const since = new Date(Date.now() - 3600000).toISOString();
          const c = db.prepare("SELECT COUNT(*) c FROM audit_log WHERE at>=? AND result='ok' AND (action LIKE '%delete%' OR action LIKE '%exclu%')").get(since).c;
          if (c >= 10 && c % 10 === 0) {
            db.prepare('INSERT INTO audit_log(at, user_id, username, action, target, result, detail) VALUES(?,?,?,?,?,?,?)')
              .run(nowIso(), userId, username, 'mass_delete_alert', target, 'alert',
                c + ' exclusões na última hora (última: ' + action + ' em ' + (target || '-') + '). Itens ficam 30 dias na lixeira.');
          }
        } catch (e) {}
      }
      // Poda periódica (não só no boot): teto de 10 mil linhas.
      if (++auditSincePrune >= 500) {
        auditSincePrune = 0;
        try {
          db.prepare('DELETE FROM audit_log WHERE id NOT IN (SELECT id FROM audit_log ORDER BY id DESC LIMIT 10000)').run();
        } catch (e) {}
      }
    },
    auditList(limit = 200) {
      return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
    },

    // ---------- billing Stripe (catálogo, clientes, assinaturas, eventos) ----------
    billingUpsertProduct(p) {
      db.prepare(
        'INSERT INTO billing_products(stripe_id, name, description, active, livemode, metadata, synced_at) VALUES(?,?,?,?,?,?,?) ' +
        'ON CONFLICT(stripe_id) DO UPDATE SET name=excluded.name, description=excluded.description, active=excluded.active, ' +
        'livemode=excluded.livemode, metadata=excluded.metadata, synced_at=excluded.synced_at'
      ).run(p.stripe_id, p.name || '', p.description || null, p.active ? 1 : 0, p.livemode ? 1 : 0,
        p.metadata ? JSON.stringify(p.metadata) : null, nowIso());
    },
    billingUpsertPrice(p) {
      db.prepare(
        'INSERT INTO billing_prices(stripe_id, product_id, currency, unit_amount, type, recurring_interval, ' +
        'recurring_interval_count, active, livemode, lookup_key, synced_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(stripe_id) DO UPDATE SET product_id=excluded.product_id, currency=excluded.currency, ' +
        'unit_amount=excluded.unit_amount, type=excluded.type, recurring_interval=excluded.recurring_interval, ' +
        'recurring_interval_count=excluded.recurring_interval_count, active=excluded.active, livemode=excluded.livemode, ' +
        'lookup_key=excluded.lookup_key, synced_at=excluded.synced_at'
      ).run(p.stripe_id, p.product_id || null, p.currency || '', p.unit_amount ?? null, p.type || 'one_time',
        p.recurring_interval || null, p.recurring_interval_count ?? null, p.active ? 1 : 0, p.livemode ? 1 : 0,
        p.lookup_key || null, nowIso());
    },
    // Sync completo: o que sumiu da Stripe (mesmo modo) vira inativo aqui.
    billingDeactivateMissing(table, seenIds, livemode) {
      const rows = db.prepare('SELECT stripe_id FROM ' + table + ' WHERE livemode=? AND active=1').all(livemode ? 1 : 0);
      const seen = new Set(seenIds);
      const upd = db.prepare('UPDATE ' + table + ' SET active=0, synced_at=? WHERE stripe_id=?');
      let n = 0;
      for (const r of rows) if (!seen.has(r.stripe_id)) { upd.run(nowIso(), r.stripe_id); n++; }
      return n;
    },
    billingListProducts(livemode) {
      const q = livemode === null || livemode === undefined
        ? 'SELECT * FROM billing_products ORDER BY name LIMIT 1000'
        : 'SELECT * FROM billing_products WHERE livemode=? ORDER BY name LIMIT 1000';
      return livemode === null || livemode === undefined ? db.prepare(q).all() : db.prepare(q).all(livemode ? 1 : 0);
    },
    billingListPrices(livemode) {
      const q = livemode === null || livemode === undefined
        ? 'SELECT * FROM billing_prices ORDER BY product_id, unit_amount LIMIT 1000'
        : 'SELECT * FROM billing_prices WHERE livemode=? ORDER BY product_id, unit_amount LIMIT 1000';
      return livemode === null || livemode === undefined ? db.prepare(q).all() : db.prepare(q).all(livemode ? 1 : 0);
    },
    billingGetPrice(stripeId) {
      return db.prepare('SELECT * FROM billing_prices WHERE stripe_id=?').get(stripeId) || null;
    },
    billingLastSync() {
      const r = db.prepare('SELECT MAX(synced_at) s FROM billing_products').get();
      return r ? r.s : null;
    },
    billingUpsertCustomer(c) {
      db.prepare(
        'INSERT INTO billing_customers(stripe_id, owner_id, email, name, livemode, created_at, updated_at) VALUES(?,?,?,?,?,?,?) ' +
        'ON CONFLICT(stripe_id) DO UPDATE SET owner_id=COALESCE(excluded.owner_id, billing_customers.owner_id), ' +
        'email=COALESCE(excluded.email, billing_customers.email), name=COALESCE(excluded.name, billing_customers.name), ' +
        'livemode=excluded.livemode, updated_at=excluded.updated_at'
      ).run(c.stripe_id, c.owner_id ?? null, c.email || null, c.name || null, c.livemode ? 1 : 0, nowIso(), nowIso());
      return this.billingGetCustomer(c.stripe_id);
    },
    billingGetCustomer(stripeId) {
      return db.prepare('SELECT * FROM billing_customers WHERE stripe_id=?').get(stripeId) || null;
    },
    billingListCustomers(ownerId) {
      if (ownerId === null || ownerId === undefined) {
        return db.prepare('SELECT * FROM billing_customers ORDER BY updated_at DESC LIMIT 500').all();
      }
      return db.prepare('SELECT * FROM billing_customers WHERE owner_id=? ORDER BY updated_at DESC LIMIT 500').all(ownerId);
    },
    billingUpsertSubscription(s) {
      db.prepare(
        'INSERT INTO billing_subscriptions(stripe_id, customer_id, owner_id, status, price_id, product_id, currency, ' +
        'amount, current_period_end, cancel_at_period_end, livemode, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(stripe_id) DO UPDATE SET customer_id=COALESCE(excluded.customer_id, billing_subscriptions.customer_id), ' +
        'owner_id=COALESCE(excluded.owner_id, billing_subscriptions.owner_id), status=excluded.status, ' +
        'price_id=COALESCE(excluded.price_id, billing_subscriptions.price_id), ' +
        'product_id=COALESCE(excluded.product_id, billing_subscriptions.product_id), ' +
        'currency=COALESCE(excluded.currency, billing_subscriptions.currency), ' +
        'amount=COALESCE(excluded.amount, billing_subscriptions.amount), ' +
        'current_period_end=COALESCE(excluded.current_period_end, billing_subscriptions.current_period_end), ' +
        'cancel_at_period_end=excluded.cancel_at_period_end, livemode=excluded.livemode, updated_at=excluded.updated_at'
      ).run(s.stripe_id, s.customer_id || null, s.owner_id ?? null, s.status || 'incomplete', s.price_id || null,
        s.product_id || null, s.currency || null, s.amount ?? null, s.current_period_end ?? null,
        s.cancel_at_period_end ? 1 : 0, s.livemode ? 1 : 0, nowIso());
      return this.billingGetSubscription(s.stripe_id);
    },
    billingGetSubscription(stripeId) {
      return db.prepare('SELECT * FROM billing_subscriptions WHERE stripe_id=?').get(stripeId) || null;
    },
    // Reembolso total/disputa: corta o acesso local na hora (plano/link),
    // sem esperar o cancelamento chegar da Stripe.
    billingCancelSubscriptionsByCustomer(customerId) {
      if (!customerId) return 0;
      const r = db.prepare(
        "UPDATE billing_subscriptions SET status='canceled', updated_at=? " +
        "WHERE customer_id=? AND status IN ('active','trialing','past_due')"
      ).run(nowIso(), customerId);
      return Number(r.changes) || 0;
    },
    billingListSubscriptions(ownerId) {
      if (ownerId === null || ownerId === undefined) {
        return db.prepare('SELECT * FROM billing_subscriptions ORDER BY updated_at DESC LIMIT 500').all();
      }
      return db.prepare('SELECT * FROM billing_subscriptions WHERE owner_id=? ORDER BY updated_at DESC LIMIT 500').all(ownerId);
    },
    billingUpsertPayment(p) {
      db.prepare(
        'INSERT INTO billing_payments(stripe_id, kind, customer_id, owner_id, mode, status, payment_status, ' +
        'amount_total, currency, livemode, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(stripe_id) DO UPDATE SET customer_id=COALESCE(excluded.customer_id, billing_payments.customer_id), ' +
        'owner_id=COALESCE(excluded.owner_id, billing_payments.owner_id), mode=COALESCE(excluded.mode, billing_payments.mode), ' +
        'status=COALESCE(excluded.status, billing_payments.status), ' +
        'payment_status=COALESCE(excluded.payment_status, billing_payments.payment_status), ' +
        'amount_total=COALESCE(excluded.amount_total, billing_payments.amount_total), ' +
        'currency=COALESCE(excluded.currency, billing_payments.currency), livemode=excluded.livemode, updated_at=excluded.updated_at'
      ).run(p.stripe_id, p.kind || 'checkout_session', p.customer_id || null, p.owner_id ?? null, p.mode || null,
        p.status || null, p.payment_status || null, p.amount_total ?? null, p.currency || null,
        p.livemode ? 1 : 0, nowIso(), nowIso());
    },
    billingListSubscriptionsByCustomer(customerId) {
      return db.prepare('SELECT * FROM billing_subscriptions WHERE customer_id=? ORDER BY updated_at DESC').all(customerId);
    },
    billingSetSubscriptionStatus(stripeId, status) {
      db.prepare('UPDATE billing_subscriptions SET status=?, updated_at=? WHERE stripe_id=?')
        .run(status, nowIso(), stripeId);
    },
    // Reembolso/chargeback: pagamentos do cliente deixam de contar como pagos.
    billingMarkPaymentsRefunded(customerId) {
      const r = db.prepare("UPDATE billing_payments SET payment_status='refunded', updated_at=? WHERE customer_id=? AND payment_status='paid'")
        .run(nowIso(), customerId);
      return Number(r.changes);
    },
    billingListPayments(ownerId) {
      if (ownerId === null || ownerId === undefined) {
        return db.prepare('SELECT * FROM billing_payments ORDER BY updated_at DESC LIMIT 200').all();
      }
      return db.prepare('SELECT * FROM billing_payments WHERE owner_id=? ORDER BY updated_at DESC LIMIT 200').all(ownerId);
    },
    // Idempotência de webhook: true se o evento é novo (e já fica registrado).
    billingRecordEvent(eventId, type, livemode, result) {
      const r = db.prepare(
        'INSERT OR IGNORE INTO billing_events(event_id, type, livemode, result, processed_at) VALUES(?,?,?,?,?)'
      ).run(eventId, type, livemode ? 1 : 0, result || 'processed', nowIso());
      return Number(r.changes) > 0;
    },
    billingEventSeen(eventId) {
      return !!db.prepare('SELECT event_id FROM billing_events WHERE event_id=?').get(eventId);
    },
    billingListEvents(limit = 100) {
      return db.prepare('SELECT * FROM billing_events ORDER BY processed_at DESC LIMIT ?').all(limit);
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

module.exports = { openDb, SCHEMA_VERSION, TABLES, ACTIONS, TRASH_DAYS };
