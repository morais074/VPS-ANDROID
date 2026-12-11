// services/workspace.js — arquivos dos projetos (listar, ler, salvar, upload,
// download, mkdir, rename, delete). Só built-ins do Node.
// Contrato: createRoutes(ctx) -> async handler(req,res,url,authUser) => bool.
// Toda rota é escopada por projeto: validName + canAccessProject (403 + audit
// denied) e caminhos só via ctx.resolveProjectPath (traversal = 400), com
// checagem extra de symlink (realpath precisa continuar dentro do projeto).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EDIT_BYTES = 2 * 1024 * 1024; // leitura p/ editor: 2 MB
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // upload cru: 100 MB

const LANGUAGE_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.jsx': 'javascript', '.ts': 'typescript', '.tsx': 'typescript',
  '.json': 'json', '.html': 'html', '.htm': 'html', '.css': 'css',
  '.scss': 'scss', '.less': 'less', '.py': 'python', '.sh': 'shell',
  '.bash': 'shell', '.zsh': 'shell', '.md': 'markdown', '.txt': 'text',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml', '.xml': 'xml',
  '.sql': 'sql', '.java': 'java', '.c': 'c', '.h': 'c', '.cpp': 'cpp',
  '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.go': 'go', '.rs': 'rust',
  '.php': 'php', '.rb': 'ruby', '.swift': 'swift', '.kt': 'kotlin',
  '.kts': 'kotlin', '.env': 'dotenv', '.ini': 'ini', '.cfg': 'ini',
  '.conf': 'ini', '.gitignore': 'gitignore', '.dockerignore': 'gitignore',
  '.vue': 'vue', '.svelte': 'svelte', '.lua': 'lua', '.pl': 'perl',
  '.r': 'r', '.dart': 'dart', '.ex': 'elixir', '.erl': 'erlang',
  '.hs': 'haskell', '.ml': 'ocaml', '.clj': 'clojure', '.svg': 'xml',
  '.csv': 'csv', '.log': 'log',
};

function languageFor(filePath) {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  if (base === '.env' || base.startsWith('.env.')) return 'dotenv';
  return LANGUAGE_BY_EXT[path.extname(base)] || 'text';
}

// O caminho resolvido (seguindo symlinks do ancestral existente mais próximo)
// precisa continuar dentro da pasta real do projeto. Sem isso, um symlink
// dentro do projeto apontando para fora furaria o resolveProjectPath.
function realInsideProject(projectDir, abs) {
  try {
    const baseReal = fs.realpathSync(projectDir);
    let cur = abs;
    const rest = [];
    while (!fs.existsSync(cur)) {
      rest.unshift(path.basename(cur));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const finalReal = path.join(fs.realpathSync(cur), ...rest);
    return finalReal === baseReal || finalReal.startsWith(baseReal + path.sep);
  } catch (e) {
    return false;
  }
}

function createRoutes(ctx) {
  // Valida projeto + acesso. Retorna a pasta do projeto ou null (já respondeu).
  function guardProject(res, user, project, action) {
    if (!ctx.validName(project)) {
      ctx.send(res, 400, { error: 'projeto inválido' });
      return null;
    }
    if (!ctx.canAccessProject(user, project)) {
      ctx.audit(user, 'acesso_negado', project, 'denied', action + ' em projeto de outro usuário');
      ctx.send(res, 403, { error: 'acesso negado pela política' });
      return null;
    }
    const dir = ctx.resolveProjectPath(project, '');
    if (!dir) {
      ctx.send(res, 400, { error: 'caminho inválido' });
      return null;
    }
    let st = null;
    try { st = fs.statSync(dir); } catch (e) {}
    if (!st || !st.isDirectory()) {
      ctx.send(res, 404, { error: 'projeto não encontrado' });
      return null;
    }
    return dir;
  }

  // Resolve rel dentro do projeto. Retorna abs ou null (já respondeu 400).
  function resolveIn(res, project, projectDir, rel) {
    if (typeof rel !== 'string' || rel.includes('\0')) {
      ctx.send(res, 400, { error: 'caminho inválido' });
      return null;
    }
    const abs = ctx.resolveProjectPath(project, rel);
    if (!abs || !realInsideProject(projectDir, abs)) {
      ctx.send(res, 400, { error: 'caminho inválido (fora do projeto)' });
      return null;
    }
    return abs;
  }

  function isRootRel(rel) {
    const clean = String(rel || '').replace(/\/+$/, '');
    return clean === '' || clean === '.';
  }

  async function handleUpload(req, res, url, user) {
    const project = url.searchParams.get('project') || '';
    const relDir = url.searchParams.get('path') || '';
    const rawName = url.searchParams.get('name') || '';
    const overwrite = url.searchParams.get('overwrite') === '1';
    const projectDir = guardProject(res, user, project, 'upload');
    if (!projectDir) { req.resume(); return true; }

    // Nome sanitizado: só o basename, sem separadores nem NUL.
    const safeName = path.basename(String(rawName).replace(/\\/g, '/'));
    if (!safeName || safeName === '.' || safeName === '..' || safeName.includes('\0')) {
      req.resume();
      ctx.send(res, 400, { error: 'nome de arquivo inválido' });
      return true;
    }
    const relDest = isRootRel(relDir) ? safeName : relDir.replace(/\/+$/, '') + '/' + safeName;
    const dest = resolveIn(res, project, projectDir, relDest);
    if (!dest) { req.resume(); return true; }

    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_UPLOAD_BYTES) {
      req.resume();
      ctx.send(res, 413, { error: 'arquivo muito grande para upload (máx. 100 MB)' });
      return true;
    }
    if (!overwrite && fs.existsSync(dest)) {
      // Drena o corpo antes de responder para não quebrar a conexão.
      await new Promise((resolve) => { req.on('end', resolve); req.on('error', resolve); req.resume(); });
      ctx.send(res, 409, { error: 'já existe um arquivo com esse nome (use overwrite=1 para substituir)' });
      return true;
    }

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Escreve num temporário na mesma pasta e só renomeia no fim: upload
    // interrompido ou acima do teto nunca deixa arquivo parcial no destino.
    const tmp = path.join(path.dirname(dest), '.upload-' + crypto.randomBytes(8).toString('hex') + '.tmp');
    const out = fs.createWriteStream(tmp);
    let size = 0;
    let tooBig = false;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_UPLOAD_BYTES) { tooBig = true; req.destroy(); out.destroy(); resolve(); return; }
          if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
        });
        req.on('end', () => out.end(resolve));
        req.on('error', reject);
        out.on('error', reject);
      });
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (err) {}
      if (!res.headersSent) ctx.send(res, 400, { error: 'falha no upload: ' + e.message });
      return true;
    }
    if (tooBig) {
      try { fs.unlinkSync(tmp); } catch (e) {}
      if (!res.headersSent) ctx.send(res, 413, { error: 'arquivo muito grande para upload (máx. 100 MB)' });
      return true;
    }
    try {
      if (overwrite) {
        fs.renameSync(tmp, dest);
      } else {
        // link+unlink: cria o destino sem sobrescrever, mesmo se outro
        // upload criou o arquivo enquanto este estava em andamento.
        try {
          fs.linkSync(tmp, dest);
          fs.unlinkSync(tmp);
        } catch (e) {
          try { fs.unlinkSync(tmp); } catch (err) {}
          if (e.code === 'EEXIST') {
            ctx.send(res, 409, { error: 'já existe um arquivo com esse nome (use overwrite=1 para substituir)' });
            return true;
          }
          throw e;
        }
      }
    } catch (e) {
      ctx.send(res, 500, { error: 'falha ao salvar o arquivo: ' + e.message });
      return true;
    }
    ctx.audit(user, 'file_upload', project + '/' + relDest, 'ok', size + ' bytes');
    ctx.send(res, 200, { ok: true, path: relDest, size });
    return true;
  }

  return async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const known = [
      '/api/files', '/api/files/content', '/api/files/upload',
      '/api/files/download', '/api/files/mkdir', '/api/files/rename',
    ];
    if (!known.includes(pathname)) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }

    try {
      // ---- listar pasta ----
      if (pathname === '/api/files' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const rel = url.searchParams.get('path') || '';
        const projectDir = guardProject(res, authUser, project, 'listar arquivos');
        if (!projectDir) return true;
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {}
        if (!st) { ctx.send(res, 404, { error: 'pasta não encontrada' }); return true; }
        if (!st.isDirectory()) { ctx.send(res, 400, { error: 'o caminho não é uma pasta' }); return true; }
        const entries = fs.readdirSync(abs, { withFileTypes: true }).map((e) => {
          let est = null;
          try { est = fs.statSync(path.join(abs, e.name)); } catch (err) {
            try { est = fs.lstatSync(path.join(abs, e.name)); } catch (err2) {}
          }
          const isDir = est ? est.isDirectory() : e.isDirectory();
          return {
            name: e.name,
            type: isDir ? 'dir' : 'file',
            size: isDir || !est ? 0 : est.size,
            modifiedAt: est ? est.mtime.toISOString() : null,
          };
        }).sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        ctx.send(res, 200, { project, path: rel, entries });
        return true;
      }

      // ---- apagar arquivo ou pasta (recursivo) ----
      if (pathname === '/api/files' && req.method === 'DELETE') {
        const project = url.searchParams.get('project') || '';
        const rel = url.searchParams.get('path') || '';
        const projectDir = guardProject(res, authUser, project, 'apagar arquivo');
        if (!projectDir) return true;
        if (isRootRel(rel)) {
          ctx.send(res, 400, { error: 'não é permitido apagar a raiz do projeto' });
          return true;
        }
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        if (!fs.existsSync(abs)) { ctx.send(res, 404, { error: 'arquivo não encontrado' }); return true; }
        fs.rmSync(abs, { recursive: true, force: false });
        ctx.audit(authUser, 'file_delete', project + '/' + rel, 'ok');
        ctx.send(res, 200, { ok: true, path: rel });
        return true;
      }

      // ---- ler conteúdo (editor) ----
      if (pathname === '/api/files/content' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const rel = url.searchParams.get('path') || '';
        const projectDir = guardProject(res, authUser, project, 'ler arquivo');
        if (!projectDir) return true;
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {}
        if (!st || !st.isFile()) { ctx.send(res, 404, { error: 'arquivo não encontrado' }); return true; }
        if (st.size > MAX_EDIT_BYTES) {
          ctx.send(res, 400, { error: 'arquivo muito grande para editar no painel (máx. 2 MB) — use o download' });
          return true;
        }
        const content = fs.readFileSync(abs, 'utf8');
        ctx.send(res, 200, { path: rel, content, size: st.size, language: languageFor(rel) });
        return true;
      }

      // ---- salvar conteúdo (editor) ----
      if (pathname === '/api/files/content' && req.method === 'PUT') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const rel = body.path || '';
        const projectDir = guardProject(res, authUser, project, 'salvar arquivo');
        if (!projectDir) return true;
        if (isRootRel(rel)) { ctx.send(res, 400, { error: 'caminho inválido' }); return true; }
        if (typeof body.content !== 'string') {
          ctx.send(res, 400, { error: 'conteúdo inválido (esperado texto)' });
          return true;
        }
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {}
        if (st && st.isDirectory()) {
          ctx.send(res, 400, { error: 'o caminho é uma pasta, não um arquivo' });
          return true;
        }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body.content, 'utf8');
        ctx.audit(authUser, 'file_write', project + '/' + rel, 'ok');
        ctx.send(res, 200, { ok: true, path: rel, size: Buffer.byteLength(body.content, 'utf8') });
        return true;
      }

      // ---- upload cru (stream) ----
      if (pathname === '/api/files/upload' && req.method === 'POST') {
        return handleUpload(req, res, url, authUser);
      }

      // ---- download (stream) ----
      if (pathname === '/api/files/download' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const rel = url.searchParams.get('path') || '';
        const projectDir = guardProject(res, authUser, project, 'baixar arquivo');
        if (!projectDir) return true;
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {}
        if (!st || !st.isFile()) { ctx.send(res, 404, { error: 'arquivo não encontrado' }); return true; }
        const name = path.basename(abs);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': st.size,
          'Content-Disposition': 'attachment; filename="' + name.replace(/["\\\r\n]/g, '_') +
            '"; filename*=UTF-8\'\'' + encodeURIComponent(name),
          ...((ctx.sec && ctx.sec.SECURITY_HEADERS) || {}),
        });
        const stream = fs.createReadStream(abs);
        stream.on('error', () => { try { res.destroy(); } catch (e) {} });
        stream.pipe(res);
        return true;
      }

      // ---- criar pasta ----
      if (pathname === '/api/files/mkdir' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const rel = body.path || '';
        const projectDir = guardProject(res, authUser, project, 'criar pasta');
        if (!projectDir) return true;
        if (isRootRel(rel)) { ctx.send(res, 400, { error: 'caminho inválido' }); return true; }
        const abs = resolveIn(res, project, projectDir, rel);
        if (!abs) return true;
        let st = null;
        try { st = fs.statSync(abs); } catch (e) {}
        if (st && !st.isDirectory()) {
          ctx.send(res, 409, { error: 'já existe um arquivo com esse caminho' });
          return true;
        }
        const existed = !!st;
        fs.mkdirSync(abs, { recursive: true });
        ctx.audit(authUser, 'file_mkdir', project + '/' + rel, 'ok', existed ? 'já existia' : null);
        ctx.send(res, 200, { ok: true, path: rel, existed });
        return true;
      }

      // ---- renomear / mover ----
      if (pathname === '/api/files/rename' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const from = body.from || '';
        const to = body.to || '';
        const projectDir = guardProject(res, authUser, project, 'renomear arquivo');
        if (!projectDir) return true;
        if (isRootRel(from) || isRootRel(to)) {
          ctx.send(res, 400, { error: 'caminho inválido (não dá para renomear a raiz do projeto)' });
          return true;
        }
        const absFrom = resolveIn(res, project, projectDir, from);
        if (!absFrom) return true;
        const absTo = resolveIn(res, project, projectDir, to);
        if (!absTo) return true;
        if (!fs.existsSync(absFrom)) { ctx.send(res, 404, { error: 'arquivo de origem não encontrado' }); return true; }
        if (fs.existsSync(absTo)) {
          ctx.send(res, 409, { error: 'já existe algo no caminho de destino' });
          return true;
        }
        if (absTo.startsWith(absFrom + path.sep)) {
          ctx.send(res, 400, { error: 'não dá para mover uma pasta para dentro dela mesma' });
          return true;
        }
        fs.mkdirSync(path.dirname(absTo), { recursive: true });
        fs.renameSync(absFrom, absTo);
        ctx.audit(authUser, 'file_rename', project + '/' + from, 'ok', 'para ' + to);
        ctx.send(res, 200, { ok: true, from, to });
        return true;
      }

      ctx.send(res, 405, { error: 'método não permitido' });
      return true;
    } catch (e) {
      if (!res.headersSent) {
        ctx.send(res, e.status || 500, { error: e.status ? e.message : 'erro interno: ' + e.message });
      }
      return true;
    }
  };
}

module.exports = { createRoutes };
