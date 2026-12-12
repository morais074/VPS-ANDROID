// services/dbviewer.js — visualizador SOMENTE LEITURA do SQLite do painel.
// ctx.db (services/db.js) não expõe o handle cru, então abrimos o arquivo
// (ctx.db.dbPath ou DATA_DIR/vps.db) com node:sqlite em modo readOnly,
// uma conexão por requisição (sempre enxerga os dados mais recentes).
// RLS: admin vê tudo; usuário comum só linhas com owner_id/user_id = seu id;
// tabela sem nenhuma dessas colunas => 403 honesto. Colunas password*/token*
// e qualquer *hash* são mascaradas para todo mundo (hash de sessão nunca sai).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MASK = '•••';

function isSensitiveColumn(name) {
  const n = String(name).toLowerCase();
  return n.startsWith('password') || n.startsWith('token') || n.includes('hash');
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

// Valores que o JSON não aceita direto (BigInt, blob) viram texto honesto.
function jsonValue(v) {
  if (typeof v === 'bigint') {
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(v) : v.toString();
  }
  if (v instanceof Uint8Array) return 'blob:base64:' + Buffer.from(v).toString('base64');
  return v === undefined ? null : v;
}

function createRoutes(ctx) {
  function dbPath() {
    if (ctx.db && typeof ctx.db.dbPath === 'string' && ctx.db.dbPath) return ctx.db.dbPath;
    return path.join(ctx.DATA_DIR, 'vps.db');
  }

  // Abre read-only, roda fn(db) e fecha. Lança erro com .status em falha.
  function withDb(fn) {
    const file = dbPath();
    if (!fs.existsSync(file)) {
      const e = new Error('banco de dados não encontrado');
      e.status = 500;
      throw e;
    }
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
    } catch (err) {
      const e = new Error('falha ao abrir o banco em modo somente leitura');
      e.status = 500;
      throw e;
    }
    try {
      return fn(db);
    } finally {
      try { db.close(); } catch (e) {}
    }
  }

  function listTables(db) {
    return db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all().map((r) => r.name);
  }

  function columnsOf(db, table) {
    return db.prepare('PRAGMA table_info(' + quoteIdent(table) + ')').all()
      .map((c) => ({ name: c.name, type: c.type || '' }));
  }

  // Coluna de dono p/ RLS do usuário comum: owner_id tem prioridade.
  function ownerColumn(columns) {
    const names = columns.map((c) => c.name);
    if (names.includes('owner_id')) return 'owner_id';
    if (names.includes('user_id')) return 'user_id';
    return null;
  }

  return async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const tableMatch = pathname.match(/^\/api\/db\/tables\/([^/]+)$/);
    if (pathname !== '/api/db/tables' && !tableMatch) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    const isAdmin = authUser.role === 'admin';

    try {
      // ---- lista de tabelas ----
      if (pathname === '/api/db/tables') {
        if (req.method !== 'GET') { ctx.send(res, 405, { error: 'método não permitido' }); return true; }
        const tables = withDb((db) => listTables(db).map((name) => {
          const columns = columnsOf(db, name);
          const ownerCol = ownerColumn(columns);
          let rows = null; // null = sem acesso p/ este usuário (RLS)
          if (isAdmin) {
            rows = Number(db.prepare('SELECT COUNT(*) c FROM ' + quoteIdent(name)).get().c);
          } else if (ownerCol) {
            rows = Number(db.prepare(
              'SELECT COUNT(*) c FROM ' + quoteIdent(name) + ' WHERE ' + quoteIdent(ownerCol) + '=?'
            ).get(authUser.id).c);
          }
          return { name, rows, columns, accessible: isAdmin || !!ownerCol };
        }).filter((t) => isAdmin || t.accessible)); // comum nem vê o schema do que não é dele
        ctx.send(res, 200, { tables });
        return true;
      }

      // ---- linhas de uma tabela ----
      if (req.method !== 'GET') { ctx.send(res, 405, { error: 'método não permitido' }); return true; }
      let table = tableMatch[1];
      try { table = decodeURIComponent(table); } catch (e) {
        ctx.send(res, 400, { error: 'nome de tabela inválido' });
        return true;
      }
      let limit = parseInt(url.searchParams.get('limit') || String(DEFAULT_LIMIT), 10);
      if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_LIMIT;
      limit = Math.min(limit, MAX_LIMIT);
      let offset = parseInt(url.searchParams.get('offset') || '0', 10);
      if (!Number.isFinite(offset) || offset < 0) offset = 0;

      const result = withDb((db) => {
        // Allowlist: só tabela que existe de verdade no sqlite_master.
        if (!listTables(db).includes(table)) return { status: 404, error: 'tabela não encontrada' };
        const columns = columnsOf(db, table);
        const ownerCol = ownerColumn(columns);
        if (!isAdmin && !ownerCol) {
          return {
            status: 403,
            error: 'acesso negado pela política: a tabela "' + table +
              '" não tem coluna owner_id/user_id, então usuário comum não pode vê-la',
          };
        }
        const where = !isAdmin && ownerCol ? ' WHERE ' + quoteIdent(ownerCol) + '=?' : '';
        const params = !isAdmin && ownerCol ? [authUser.id] : [];
        const total = Number(db.prepare(
          'SELECT COUNT(*) c FROM ' + quoteIdent(table) + where
        ).get(...params).c);
        let rawRows;
        try {
          rawRows = db.prepare(
            'SELECT * FROM ' + quoteIdent(table) + where + ' ORDER BY rowid LIMIT ? OFFSET ?'
          ).all(...params, limit, offset);
        } catch (e) {
          // Tabela WITHOUT ROWID: sem ordenação por rowid.
          rawRows = db.prepare(
            'SELECT * FROM ' + quoteIdent(table) + where + ' LIMIT ? OFFSET ?'
          ).all(...params, limit, offset);
        }
        const rows = rawRows.map((row) => {
          const out = {};
          for (const col of columns) {
            const v = row[col.name];
            out[col.name] = isSensitiveColumn(col.name) && v !== null && v !== undefined
              ? MASK : jsonValue(v);
          }
          return out;
        });
        return { status: 200, body: { table, columns, rows, total, limit, offset } };
      });

      if (result.status !== 200) {
        if (result.status === 403) {
          ctx.audit(authUser, 'acesso_negado', 'db:' + table, 'denied', 'tabela sem owner_id/user_id');
        }
        ctx.send(res, result.status, { error: result.error });
        return true;
      }
      ctx.audit(authUser, 'db_view', 'db:' + table, 'ok',
        'limit=' + limit + ' offset=' + offset + ' total=' + result.body.total);
      ctx.send(res, 200, result.body);
      return true;
    } catch (e) {
      if (!res.headersSent) {
        ctx.send(res, e.status || 500, { error: e.status ? e.message : 'erro interno' });
      }
      return true;
    }
  };
}

module.exports = { createRoutes };
