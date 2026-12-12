// services/update.js — atualização do próprio VPS-ANDROID via git (só admin).
// GET /api/update/check  -> git fetch (30s) + comparação HEAD local x remoto.
// GET /api/update/status -> último resultado em cache, sem fetch.
// POST /api/update/apply {confirm:true[,force:true]} -> git pull --ff-only e
// reinício via ctx.requestRestart() 500ms depois da resposta. Falha honesta
// nunca derruba o servidor. checkUpdate(ctx) também é exportado p/ o boot.
// Git sempre via execFile com array de argumentos; token nunca é ecoado.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const FETCH_TIMEOUT_MS = 30 * 1000;
const PULL_TIMEOUT_MS = 120 * 1000;

// Último resultado de checkUpdate (cache p/ /api/update/status).
let lastCheck = null;

function redact(text, token) {
  let out = String(text == null ? '' : text);
  if (token) out = out.split(token).join('***');
  out = out.replace(/https:\/\/[^@\s/'"]+@/g, 'https://***@');
  return out;
}

function runGit(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs || FETCH_TIMEOUT_MS,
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

function githubTokenUrl(remote, token) {
  if (!remote || !token) return null;
  const m = String(remote).match(/^https:\/\/(?:[^@\s/]+@)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return 'https://' + token + '@github.com/' + m[1] + '.git';
}

async function headOf(root) {
  const r = await runGit(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

async function branchOf(root) {
  const sym = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim();
  const abbrev = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = abbrev.stdout.trim();
  return name && name !== 'HEAD' ? name : null;
}

async function originOf(root) {
  const r = await runGit(root, ['remote', 'get-url', 'origin']);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

// Referência remota p/ comparar: upstream configurado ou origin/<branch>.
async function remoteRefOf(root, branch) {
  const up = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (up.code === 0 && up.stdout.trim()) return up.stdout.trim();
  if (branch) {
    const ref = 'refs/remotes/origin/' + branch;
    const chk = await runGit(root, ['rev-parse', '--verify', '-q', ref]);
    if (chk.code === 0) return 'origin/' + branch;
  }
  return null;
}

// Verifica atualização (com fetch) e guarda o resultado em cache.
// Usável no boot: require('./services/update').checkUpdate(ctx).
async function checkUpdate(ctx) {
  const root = ctx.ROOT;
  const token = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;
  const result = {
    isRepo: false, branch: null, localHead: null, remoteHead: null,
    behind: 0, ahead: 0, updateAvailable: false, remote: null,
    checkedAt: new Date().toISOString(), error: null,
  };
  try {
    const chk = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
    if (chk.spawnError) { result.error = chk.spawnError; lastCheck = result; return result; }
    if (chk.code !== 0 || chk.stdout.trim() !== 'true') {
      result.error = 'a pasta do VPS não é um repositório git — atualização automática indisponível';
      lastCheck = result;
      return result;
    }
    result.isRepo = true;
    result.branch = await branchOf(root);
    result.localHead = await headOf(root);
    const remote = await originOf(root);
    result.remote = remote ? redact(remote, token) : null;
    if (!result.localHead) {
      result.error = 'repositório sem nenhum commit ainda';
      lastCheck = result;
      return result;
    }
    if (!remote) {
      result.error = 'sem remote origin configurado — não há de onde atualizar';
      lastCheck = result;
      return result;
    }
    if (!result.branch) {
      result.error = 'HEAD destacado (detached): faça checkout de uma branch para atualizar';
      lastCheck = result;
      return result;
    }
    // Fetch: com token quando o remote é https do GitHub (repo privado),
    // atualizando a ref de tracking; senão fetch normal do origin.
    const tokenUrl = githubTokenUrl(remote, token);
    const fetchArgs = tokenUrl
      ? ['fetch', tokenUrl, '+refs/heads/' + result.branch + ':refs/remotes/origin/' + result.branch]
      : ['fetch', 'origin'];
    const fetched = await runGit(root, fetchArgs, FETCH_TIMEOUT_MS);
    if (fetched.code !== 0) {
      result.error = 'falha ao buscar atualizações (sem internet ou remote inacessível): ' +
        gitErrorText(fetched, token);
      // Ainda compara com o que já existe localmente, mas o error acima
      // deixa claro que pode estar desatualizado.
    }
    const remoteRef = await remoteRefOf(root, result.branch);
    if (remoteRef) {
      const rh = await runGit(root, ['rev-parse', '--verify', '-q', remoteRef]);
      result.remoteHead = rh.code === 0 && rh.stdout.trim() ? rh.stdout.trim() : null;
      const counts = await runGit(root, ['rev-list', '--left-right', '--count', 'HEAD...' + remoteRef]);
      if (counts.code === 0) {
        const parts = counts.stdout.trim().split(/\s+/);
        result.ahead = Number(parts[0]) || 0;
        result.behind = Number(parts[1]) || 0;
      }
    } else if (!result.error) {
      result.error = 'branch remota origin/' + result.branch + ' não encontrada';
    }
    result.updateAvailable = result.behind > 0;
  } catch (e) {
    result.error = 'erro ao verificar atualização: ' + redact(e.message, token);
  }
  lastCheck = result;
  return result;
}

function createRoutes(ctx) {
  return async function handler(req, res, url, authUser) {
    const pathname = url.pathname;
    const known = ['/api/update/check', '/api/update/status', '/api/update/apply'];
    if (!known.includes(pathname)) return false;
    if (!authUser) { ctx.send(res, 401, { error: 'auth_required' }); return true; }
    if (!ctx.requireAdmin(authUser, res, pathname)) return true;
    const token = typeof ctx.getGithubToken === 'function' ? ctx.getGithubToken() : null;

    try {
      if (pathname === '/api/update/check' && req.method === 'GET') {
        const result = await checkUpdate(ctx);
        ctx.send(res, 200, result);
        return true;
      }

      if (pathname === '/api/update/status' && req.method === 'GET') {
        ctx.send(res, 200, {
          lastCheck: lastCheck ? lastCheck.checkedAt : null,
          updateAvailable: lastCheck ? lastCheck.updateAvailable : false,
          behind: lastCheck ? lastCheck.behind : 0,
          ahead: lastCheck ? lastCheck.ahead : 0,
          localHead: lastCheck ? lastCheck.localHead : null,
          remoteHead: lastCheck ? lastCheck.remoteHead : null,
          error: lastCheck ? lastCheck.error : null,
          result: lastCheck,
        });
        return true;
      }

      if (pathname === '/api/update/apply' && req.method === 'POST') {
        const body = await ctx.readBody(req);
        if (!body || body.confirm !== true) {
          ctx.send(res, 400, { error: 'confirme a atualização enviando {confirm:true}' });
          return true;
        }
        const root = ctx.ROOT;
        const chk = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
        if (chk.spawnError) { ctx.send(res, 500, { error: chk.spawnError }); return true; }
        if (chk.code !== 0 || chk.stdout.trim() !== 'true') {
          ctx.send(res, 400, { error: 'a pasta do VPS não é um repositório git — atualização automática indisponível' });
          return true;
        }
        const branch = await branchOf(root);
        if (!branch) {
          ctx.send(res, 400, { error: 'HEAD destacado (detached): faça checkout de uma branch para atualizar' });
          return true;
        }
        const remote = await originOf(root);
        if (!remote) {
          ctx.send(res, 400, { error: 'sem remote origin configurado — não há de onde atualizar' });
          return true;
        }
        // Árvore suja: recusa listando a quantidade, salvo force:true.
        // force NÃO apaga nada: só tenta o pull, e o próprio git protege
        // alterações locais em conflito (falha honesta, servidor continua).
        const status = await runGit(root, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1']);
        // Só alterações em arquivos versionados bloqueiam. Não rastreados (??)
        // são o estado de runtime (data/, projects/, logs/, .vps/) — o pull
        // --ff-only não os apaga e o git falha honestamente se houver conflito.
        const dirtyLines = status.code === 0
          ? status.stdout.split('\n').filter((l) => l.trim() && !l.startsWith('??')) : [];
        if (dirtyLines.length > 0 && body.force !== true) {
          ctx.audit(authUser, 'update_apply', branch, 'denied',
            'árvore suja com ' + dirtyLines.length + ' arquivo(s)');
          ctx.send(res, 409, {
            error: 'há ' + dirtyLines.length + ' arquivo(s) com alterações locais não commitadas — ' +
              'commite ou descarte antes de atualizar (ou envie force:true para tentar mesmo assim)',
            dirtyFiles: dirtyLines.length,
            files: dirtyLines.slice(0, 50).map((l) => l.slice(3)),
          });
          return true;
        }
        // Backup ANTES de atualizar: pacote completo verificado em
        // data/backups/pre-update-*.tar.gz (mantém os 5 últimos). Se o
        // backup falhar, a atualização NÃO acontece.
        let preUpdateBackup = null;
        try {
          const portability = require('./portability');
          const backupsDir = path.join(root, 'data', 'backups');
          fs.mkdirSync(backupsDir, { recursive: true });
          const name = 'pre-update-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) +
            '-' + Math.random().toString(16).slice(2, 6) + '.tar.gz';
          const r = await portability.exportPackage(root, { destDir: backupsDir, name, includeSecrets: false });
          const v = await portability.verifyPackage(r.path);
          try { fs.rmSync(v.staging, { recursive: true, force: true }); } catch (e) {}
          preUpdateBackup = name;
          const olds = fs.readdirSync(backupsDir).filter((n) => /^pre-update-.*\.tar\.gz$/.test(n))
            .map((n) => ({ n, m: fs.statSync(path.join(backupsDir, n)).mtimeMs }))
            .sort((a, b) => b.m - a.m).slice(5);
          for (const o of olds) { try { fs.unlinkSync(path.join(backupsDir, o.n)); } catch (e) {} }
        } catch (e) {
          ctx.audit(authUser, 'update_apply', branch, 'fail', 'backup pré-atualização falhou: ' + e.message);
          ctx.send(res, 500, { error: 'Backup antes de atualizar falhou, então nada foi atualizado: ' + e.message });
          return true;
        }
        const from = await headOf(root);
        const tokenUrl = githubTokenUrl(remote, token);
        const pullArgs = tokenUrl
          ? ['pull', '--ff-only', tokenUrl, branch]
          : ['pull', '--ff-only', 'origin', branch];
        const pulled = await runGit(root, pullArgs, PULL_TIMEOUT_MS);
        if (pulled.code !== 0) {
          const errText = gitErrorText(pulled, token);
          ctx.audit(authUser, 'update_apply', branch, 'fail', errText);
          ctx.send(res, 400, {
            error: 'falha ao atualizar (o servidor continua rodando na versão atual): ' + errText,
            output: redact(((pulled.stdout || '') + (pulled.stderr || '')).trim(), token).slice(0, 2000),
          });
          return true;
        }
        const to = await headOf(root);
        const changed = !!from && !!to && from !== to;
        if (lastCheck) {
          lastCheck = {
            ...lastCheck, localHead: to, behind: 0,
            updateAvailable: false, checkedAt: new Date().toISOString(), error: null,
          };
        }
        ctx.audit(authUser, 'update_apply', branch, 'ok',
          (changed ? (from.slice(0, 12) + ' -> ' + to.slice(0, 12)) : 'já estava atualizado') +
          '; backup prévio: data/backups/' + preUpdateBackup);
        if (!changed) {
          ctx.send(res, 200, { ok: true, from, to, upToDate: true, restarting: false, preUpdateBackup });
          return true;
        }
        const canRestart = typeof ctx.requestRestart === 'function';
        ctx.send(res, 200, {
          ok: true, from, to, restarting: canRestart, preUpdateBackup,
          ...(canRestart ? {} : { restartManual: true }),
        });
        if (canRestart) {
          // Resposta primeiro; reinício 500ms depois. Se a integração
          // recusar (retornar false), fica registrado na auditoria.
          setTimeout(() => {
            let restarted = false;
            try { restarted = ctx.requestRestart() !== false; } catch (e) { restarted = false; }
            if (!restarted) {
              try {
                ctx.audit(authUser, 'update_restart', branch, 'fail',
                  'requestRestart retornou false — reinicie o VPS manualmente');
              } catch (e) {}
              console.error('[update] atualização aplicada, mas o reinício automático falhou — reinicie o VPS manualmente.');
            }
          }, 500);
        }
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

module.exports = { createRoutes, checkUpdate };
