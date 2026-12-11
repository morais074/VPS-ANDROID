// services/gitops.js — git por projeto (status, init, add, commit, push,
// pull, log). Só built-ins do Node; git sempre via execFile com array de
// argumentos (nunca shell, nunca interpolação de entrada do usuário).
// O token do GitHub, quando usado na URL de push/pull, nunca aparece em
// nenhuma resposta, erro ou auditoria (toda saída passa por redact()).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const GIT_TIMEOUT_MS = 30 * 1000;
const GIT_NETWORK_TIMEOUT_MS = 120 * 1000;

// Remove o token e qualquer userinfo de URL https de um texto qualquer.
function redact(text, token) {
  let out = String(text == null ? '' : text);
  if (token) out = out.split(token).join('***');
  out = out.replace(/https:\/\/[^@\s/'"]+@/g, 'https://***@');
  return out;
}

// Roda git e resolve sempre (nunca rejeita): {code, stdout, stderr, spawnError}.
function runGit(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs || GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        return resolve({ code: -1, stdout: '', stderr: '', spawnError: 'git não encontrado no aparelho (instale com: pkg install git)' });
      }
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        spawnError: err && err.killed ? 'git demorou demais e foi interrompido (timeout)' : null,
      });
    });
  });
}

function gitErrorText(r, token) {
  if (r.spawnError) return r.spawnError;
  const lines = redact((r.stderr || '') + '\n' + (r.stdout || ''), token)
    .split('\n').map((l) => l.trim()).filter(Boolean);
  const fatal = lines.find((l) => /^(fatal|error):/i.test(l));
  return (fatal || lines[0] || 'git retornou código ' + r.code).slice(0, 500);
}

// URL https do GitHub -> mesma URL com token; qualquer outra coisa -> null.
function githubTokenUrl(remote, token) {
  if (!remote || !token) return null;
  const m = String(remote).match(/^https:\/\/(?:[^@\s/]+@)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return 'https://' + token + '@github.com/' + m[1] + '.git';
}

function createRoutes(ctx) {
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

  async function isRepo(dir) {
    // O projeto vive dentro do repo da própria VPS (projects/<nome>), então
    // --is-inside-work-tree daria true pelo repo pai. Só é repo do projeto
    // se a raiz (toplevel) for a própria pasta do projeto.
    const r = await runGit(dir, ['rev-parse', '--show-toplevel']);
    if (r.spawnError) return { error: r.spawnError };
    if (r.code !== 0 || !r.stdout.trim()) return { repo: false };
    let top = r.stdout.trim();
    let self = dir;
    try { top = fs.realpathSync(top); } catch (e) {}
    try { self = fs.realpathSync(dir); } catch (e) {}
    return { repo: top === self };
  }

  async function currentBranch(dir) {
    const sym = await runGit(dir, ['symbolic-ref', '--short', '-q', 'HEAD']);
    if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim();
    const abbrev = await runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = abbrev.stdout.trim();
    return name && name !== 'HEAD' ? name : null; // null = detached HEAD
  }

  async function originUrl(dir) {
    const r = await runGit(dir, ['remote', 'get-url', 'origin']);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  // Exige repo; responde e retorna false quando não é.
  async function requireRepo(res, dir) {
    const chk = await isRepo(dir);
    if (chk.error) { ctx.send(res, 500, { error: chk.error }); return false; }
    if (!chk.repo) {
      ctx.send(res, 400, { error: 'o projeto não é um repositório git (use init primeiro)' });
      return false;
    }
    return true;
  }

  return async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const known = [
      '/api/git/status', '/api/git/init', '/api/git/add', '/api/git/commit',
      '/api/git/push', '/api/git/pull', '/api/git/log',
    ];
    if (!known.includes(pathname)) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    const token = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;

    try {
      // ---- status ----
      if (pathname === '/api/git/status' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const dir = guardProject(res, authUser, project, 'git status');
        if (!dir) return true;
        const chk = await isRepo(dir);
        if (chk.error) { ctx.send(res, 500, { error: chk.error }); return true; }
        if (!chk.repo) {
          ctx.send(res, 200, {
            isRepo: false, branch: null, remote: null,
            changes: [], ahead: 0, behind: 0, clean: true,
          });
          return true;
        }
        const branch = await currentBranch(dir);
        const remote = await originUrl(dir);
        const st = await runGit(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z']);
        const changes = [];
        if (st.code === 0) {
          const fields = st.stdout.split('\0');
          for (let i = 0; i < fields.length; i++) {
            const entry = fields[i];
            if (!entry || entry.length < 4) continue;
            const code = entry.slice(0, 2);
            const filePath = entry.slice(3);
            // Rename/copy no formato -z traz o caminho original no campo seguinte.
            if (code.includes('R') || code.includes('C')) i++;
            changes.push({ status: code.trim() || code, path: filePath });
          }
        }
        let ahead = 0;
        let behind = 0;
        const counts = await runGit(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
        if (counts.code === 0) {
          const parts = counts.stdout.trim().split(/\s+/);
          ahead = Number(parts[0]) || 0;
          behind = Number(parts[1]) || 0;
        }
        ctx.send(res, 200, {
          isRepo: true,
          branch,
          remote: remote ? redact(remote, token) : null,
          changes,
          ahead,
          behind,
          clean: changes.length === 0,
        });
        return true;
      }

      // ---- log ----
      if (pathname === '/api/git/log' && req.method === 'GET') {
        const project = url.searchParams.get('project') || '';
        const dir = guardProject(res, authUser, project, 'git log');
        if (!dir) return true;
        if (!(await requireRepo(res, dir))) return true;
        let limit = parseInt(url.searchParams.get('limit') || '20', 10);
        if (!Number.isFinite(limit) || limit < 1) limit = 20;
        limit = Math.min(limit, 200);
        const head = await runGit(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
        if (head.code !== 0) { ctx.send(res, 200, { commits: [] }); return true; }
        const SEP = '\x1f';
        const REC = '\x1e';
        const r = await runGit(dir, [
          '-c', 'core.quotepath=false', 'log', '-n', String(limit),
          '--pretty=format:%H' + SEP + '%an' + SEP + '%aI' + SEP + '%s' + REC,
        ]);
        if (r.code !== 0) {
          ctx.send(res, 400, { error: 'falha no git log: ' + gitErrorText(r, token) });
          return true;
        }
        const commits = r.stdout.split(REC).map((rec) => rec.replace(/^\n/, '')).filter(Boolean).map((rec) => {
          const [hash, author, date, message] = rec.split(SEP);
          return { hash, author, date, message };
        });
        ctx.send(res, 200, { commits });
        return true;
      }

      // ---- init ----
      if (pathname === '/api/git/init' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const dir = guardProject(res, authUser, project, 'git init');
        if (!dir) return true;
        const chk = await isRepo(dir);
        if (chk.error) { ctx.send(res, 500, { error: chk.error }); return true; }
        if (chk.repo) {
          ctx.send(res, 200, { ok: true, alreadyRepo: true, branch: await currentBranch(dir) });
          return true;
        }
        let r = await runGit(dir, ['init', '-b', 'main']);
        if (r.code !== 0) r = await runGit(dir, ['init']); // git antigo sem -b
        if (r.code !== 0) {
          ctx.audit(authUser, 'git_init', project, 'fail', gitErrorText(r, token));
          ctx.send(res, 400, { error: 'falha no git init: ' + gitErrorText(r, token) });
          return true;
        }
        ctx.audit(authUser, 'git_init', project, 'ok');
        ctx.send(res, 200, { ok: true, alreadyRepo: false, branch: await currentBranch(dir) });
        return true;
      }

      // ---- add ----
      if (pathname === '/api/git/add' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const dir = guardProject(res, authUser, project, 'git add');
        if (!dir) return true;
        if (!(await requireRepo(res, dir))) return true;
        if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > 500) {
          ctx.send(res, 400, { error: 'paths inválido (lista de 1 a 500 caminhos)' });
          return true;
        }
        const rels = [];
        for (const p of body.paths) {
          if (typeof p !== 'string' || !p || p.includes('\0')) {
            ctx.send(res, 400, { error: 'caminho inválido em paths' });
            return true;
          }
          if (p === '.') { rels.push('.'); continue; }
          const abs = ctx.resolveProjectPath(project, p);
          if (!abs) {
            ctx.send(res, 400, { error: 'caminho inválido (fora do projeto): ' + p });
            return true;
          }
          const rel = path.relative(dir, abs).split(path.sep).join('/');
          rels.push(rel || '.');
        }
        const r = await runGit(dir, ['add', '--', ...rels]);
        if (r.code !== 0) {
          ctx.audit(authUser, 'git_add', project, 'fail', gitErrorText(r, token));
          ctx.send(res, 400, { error: 'falha no git add: ' + gitErrorText(r, token) });
          return true;
        }
        ctx.audit(authUser, 'git_add', project, 'ok', rels.join(', ').slice(0, 300));
        ctx.send(res, 200, { ok: true, added: rels });
        return true;
      }

      // ---- commit ----
      if (pathname === '/api/git/commit' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const dir = guardProject(res, authUser, project, 'git commit');
        if (!dir) return true;
        if (!(await requireRepo(res, dir))) return true;
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (message.length < 1 || message.length > 500) {
          ctx.send(res, 400, { error: 'mensagem de commit inválida (1 a 500 caracteres)' });
          return true;
        }
        const staged = await runGit(dir, ['diff', '--cached', '--quiet']);
        if (staged.code === 0) {
          ctx.send(res, 400, { error: 'nada staged para commit (rode o git add antes)' });
          return true;
        }
        // Identidade local a partir do usuário logado, só se ainda não houver.
        const nameCfg = await runGit(dir, ['config', '--local', 'user.name']);
        if (nameCfg.code !== 0 || !nameCfg.stdout.trim()) {
          await runGit(dir, ['config', '--local', 'user.name', String(authUser.username || 'vps')]);
        }
        const emailCfg = await runGit(dir, ['config', '--local', 'user.email']);
        if (emailCfg.code !== 0 || !emailCfg.stdout.trim()) {
          const email = authUser.email ||
            String(authUser.username || 'vps').replace(/[^A-Za-z0-9._-]/g, '-') + '@vps.local';
          await runGit(dir, ['config', '--local', 'user.email', String(email)]);
        }
        const r = await runGit(dir, ['commit', '-m', message]);
        if (r.code !== 0) {
          ctx.audit(authUser, 'git_commit', project, 'fail', gitErrorText(r, token));
          ctx.send(res, 400, { error: 'falha no git commit: ' + gitErrorText(r, token) });
          return true;
        }
        const head = await runGit(dir, ['rev-parse', 'HEAD']);
        const hash = head.code === 0 ? head.stdout.trim() : null;
        ctx.audit(authUser, 'git_commit', project, 'ok', (hash || '').slice(0, 12) + ' ' + message.slice(0, 200));
        ctx.send(res, 200, { ok: true, hash, message });
        return true;
      }

      // ---- push / pull ----
      if ((pathname === '/api/git/push' || pathname === '/api/git/pull') && req.method === 'POST') {
        const isPush = pathname === '/api/git/push';
        const action = isPush ? 'git_push' : 'git_pull';
        const body = await ctx.readBody(req);
        const project = body.project || '';
        const dir = guardProject(res, authUser, project, isPush ? 'git push' : 'git pull');
        if (!dir) return true;
        if (!(await requireRepo(res, dir))) return true;
        const remote = await originUrl(dir);
        if (!remote) {
          ctx.send(res, 400, { error: 'sem remote origin configurado neste projeto' });
          return true;
        }
        const branch = await currentBranch(dir);
        if (!branch) {
          ctx.send(res, 400, { error: 'HEAD destacado (detached): faça checkout de uma branch antes de ' + (isPush ? 'push' : 'pull') });
          return true;
        }
        // Remote https do GitHub + token guardado = URL com token (nunca ecoada).
        const tokenUrl = githubTokenUrl(remote, token);
        let args;
        if (isPush) {
          args = tokenUrl
            ? ['push', tokenUrl, 'HEAD:refs/heads/' + branch]
            : ['push', 'origin', 'HEAD:refs/heads/' + branch];
        } else {
          args = tokenUrl
            ? ['pull', '--ff-only', tokenUrl, branch]
            : ['pull', '--ff-only', 'origin', branch];
        }
        const r = await runGit(dir, args, GIT_NETWORK_TIMEOUT_MS);
        const output = redact(((r.stdout || '') + (r.stderr || '')).trim(), token).slice(0, 2000);
        if (r.code !== 0) {
          const errText = gitErrorText(r, token);
          ctx.audit(authUser, action, project, 'fail', errText);
          ctx.send(res, 400, { error: 'falha no ' + (isPush ? 'push' : 'pull') + ': ' + errText, output });
          return true;
        }
        ctx.audit(authUser, action, project, 'ok', 'branch ' + branch);
        ctx.send(res, 200, { ok: true, branch, output });
        return true;
      }

      ctx.send(res, 405, { error: 'método não permitido' });
      return true;
    } catch (e) {
      if (!res.headersSent) {
        ctx.send(res, e.status || 500, { error: e.status ? e.message : 'erro interno: ' + redact(e.message, token) });
      }
      return true;
    }
  };
}

module.exports = { createRoutes };
