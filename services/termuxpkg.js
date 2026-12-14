// services/termuxpkg.js — pkg/apt/dpkg DE VERDADE dentro do APK.
//
// Por que nao usar o apt/dpkg do Termux: os pacotes do repositorio Termux
// trazem o prefixo /data/data/com.termux/files/usr gravado no binario
// (RUNPATH), nos scripts (shebang/postinst) e no caminho dentro do .deb.
// Nosso prefixo e filesDir/usr de outro app (br.morais.vps): o apt real
// instalaria no caminho do Termux (sem permissao) e o pkg original nem
// tinha apt/dpkg no bootstrap — `pkg install ffmpeg` falhava sempre.
//
// Este gerenciador faz o mesmo trabalho com relocacao:
//   1. baixa o indice Packages.gz do repo oficial do Termux;
//   2. resolve dependencias (alternativas |, Provides, ja-instalados);
//   3. baixa o .deb, confere SHA256, extrai e move
//      data/data/com.termux/files/usr/* -> $PREFIX/*;
//   4. corrige texto (shebang/config: prefixo antigo -> nosso) e o
//      RUNPATH dos ELF (-> $ORIGIN/.../lib, igual ao bootstrap);
//   5. roda postinst relocado (best-effort, falha vira aviso);
//   6. registra arquivos instalados em $HOME (sobrevive a troca do
//      bootstrap) para uninstall/list e reinstalacao automatica.
//
// Shims em $PREFIX/bin: pkg, apt, apt-get, dpkg (sempre nossos) e
// pip/pip3/wget (so enquanto o pacote real nao estiver instalado).
// No Termux de verdade (prefixo com.termux) nada e sobrescrito.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const TERMUX_PREFIX = '/data/data/com.termux/files/usr';
const TERMUX_HOME = '/data/data/com.termux/files/home';
const DEFAULT_REPO = 'https://packages.termux.dev/apt/termux-main';
const SHIM_MARK = '# morais-shim v1';

// Pacotes que ja vem no bootstrap do APK (assets/LICENSES.txt). O
// resolvedor trata como instalados (nunca baixa de novo por dependencia
// nem deixa desinstalar: derrubaria a VPS) e list-installed mostra.
const BOOTSTRAP_PACKAGES = [
  'libc++', 'ca-certificates', 'zlib', 'openssl', 'resolv-conf', 'c-ares',
  'libicu', 'libsqlite', 'libffi', 'nodejs', 'npm', 'libnghttp2', 'libnghttp3',
  'libngtcp2', 'libssh2', 'libcurl', 'libexpat', 'libiconv', 'ncurses',
  'pcre2', 'less', 'git', 'libandroid-support', 'readline', 'gdbm',
  'libandroid-posix-semaphore', 'libbz2', 'libcrypt', 'liblzma',
  'ncurses-ui-libs', 'zstd', 'python', 'bzip2', 'libandroid-selinux',
  'libgmp', 'coreutils', 'curl', 'dash', 'diffutils', 'findutils',
  'libmpfr', 'gawk', 'grep', 'gzip', 'libandroid-glob', 'procps',
  'psmisc', 'sed', 'attr', 'libacl', 'tar', 'termux-am',
  'termux-am-socket', 'termux-core', 'termux-exec', 'libcap-ng',
  'libsmartcols', 'util-linux', 'xz-utils', 'dialog', 'termux-tools',
  'bash', 'libresolv-wrapper', 'libdb', 'krb5', 'ldns', 'libedit',
  'openssh-sftp-server', 'termux-auth', 'openssh', 'unzip', 'zip',
  'patch', 'which', 'libmagic', 'file', 'nano',
];

// Essenciais instalados sozinhos no primeiro boot (Fábrica/Quadro
// hospedados no aparelho precisam de ffmpeg; pip/wget sao o basico
// que faltava no bootstrap). Em background, sem travar o painel.
const ESSENTIALS = [
  { pkg: 'wget', bin: 'wget' },
  { pkg: 'python-pip', bin: 'pip3' },
  { pkg: 'ffmpeg', bin: 'ffmpeg' },
];

function archOf(env) {
  env = env || process.env;
  if (env.MORAIS_PKG_ARCH) return env.MORAIS_PKG_ARCH;
  return { arm64: 'aarch64', x64: 'x86_64', arm: 'arm', ia32: 'i686' }[process.arch] || process.arch;
}

function prefixOf(env) {
  env = env || process.env;
  if (env.PREFIX) return env.PREFIX;
  const bin = path.dirname(process.execPath);
  return path.basename(bin) === 'bin' ? path.dirname(bin) : null;
}

function homeOf(env) {
  env = env || process.env;
  if (env.HOME) return env.HOME;
  const prefix = prefixOf(env);
  return prefix ? path.join(prefix, '..', 'home') : require('os').homedir();
}

// Ambiente embutido do APK (nao e o Termux real nem um Linux comum).
function isEmbedded(env) {
  env = env || process.env;
  const prefix = prefixOf(env);
  if (!prefix || prefix === TERMUX_PREFIX || prefix === '/usr') return false;
  return env.VPS_APK === '1' || fs.existsSync(path.join(prefix, 'bin', 'node'));
}

function dbDir(env) { return path.join(homeOf(env), '.local', 'share', 'morais-pkg'); }
function dbFile(env) { return path.join(dbDir(env), 'installed.json'); }
function cacheDir(env) { return path.join(homeOf(env), '.cache', 'morais-pkg'); }

function loadDb(env) {
  try {
    const j = JSON.parse(fs.readFileSync(dbFile(env), 'utf8'));
    if (j && typeof j === 'object' && j.packages) return j;
  } catch (e) {}
  return { packages: {} };
}

function saveDb(env, db) {
  fs.mkdirSync(dbDir(env), { recursive: true });
  const tmp = dbFile(env) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, dbFile(env));
}

function installedNames(env) {
  const names = new Set(Object.keys(loadDb(env).packages));
  if (isEmbedded(env)) for (const n of BOOTSTRAP_PACKAGES) names.add(n);
  return names;
}

// ---------- indice do repositorio ----------
function parsePackages(text) {
  const index = new Map();
  const provides = new Map();
  for (const block of String(text).split(/\n\n+/)) {
    const fields = {};
    let key = null;
    for (const line of block.split('\n')) {
      const m = line.match(/^([A-Za-z-]+):\s?(.*)$/);
      if (m) { key = m[1]; fields[key] = m[2]; }
      else if (key && /^\s/.test(line)) fields[key] += '\n' + line.trim();
    }
    if (!fields.Package) continue;
    const entry = {
      name: fields.Package,
      version: fields.Version || '',
      depends: fields.Depends || '',
      preDepends: fields['Pre-Depends'] || '',
      filename: fields.Filename || '',
      size: Number(fields.Size || 0),
      sha256: fields.SHA256 || '',
      description: (fields.Description || '').split('\n')[0],
      provides: fields.Provides || '',
    };
    const prev = index.get(entry.name);
    if (!prev || compareVersions(entry.version, prev.version) > 0) index.set(entry.name, entry);
    for (const p of entry.provides.split(',').map((s) => s.trim().split(/\s/)[0]).filter(Boolean)) {
      if (!provides.has(p)) provides.set(p, entry.name);
    }
  }
  return { index, provides };
}

// Comparacao de versao estilo Debian (suficiente p/ upgrade).
function compareVersions(a, b) {
  const pa = String(a).split(/([0-9]+)/), pb = String(b).split(/([0-9]+)/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || '', y = pb[i] || '';
    if (x === y) continue;
    if (/^[0-9]+$/.test(x) && /^[0-9]+$/.test(y)) return Number(x) < Number(y) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function parseDepends(str) {
  if (!str) return [];
  return str.split(',').map((part) =>
    part.split('|').map((alt) => alt.trim().replace(/\s*\(.*\)\s*$/, '').replace(/:\w+$/, '')).filter(Boolean)
  ).filter((alts) => alts.length);
}

// Ordem de instalacao: dependencias antes dos dependentes.
function resolve(names, repo, installed, opts) {
  opts = opts || {};
  const order = [];
  const seen = new Set();
  const missing = [];
  function visit(name, isTarget) {
    let real = name;
    if (!repo.index.has(real) && repo.provides.has(real)) real = repo.provides.get(real);
    if (seen.has(real)) return;
    seen.add(real);
    if (!isTarget && installed.has(real) && !opts.force) return;
    if (isTarget && installed.has(real) && !opts.force && !opts.reinstall) {
      order.push({ name: real, already: true });
      return;
    }
    const entry = repo.index.get(real);
    if (!entry) { missing.push(name); return; }
    for (const alts of parseDepends(entry.preDepends).concat(parseDepends(entry.depends))) {
      const pick = alts.find((a) => installed.has(a) || repo.index.has(a) || repo.provides.has(a)) || alts[0];
      visit(pick, false);
    }
    order.push(entry);
  }
  for (const n of names) visit(n, true);
  return { order, missing };
}

async function fetchIndex(env, log, force) {
  const arch = archOf(env);
  const repoBase = (env.MORAIS_PKG_REPO || DEFAULT_REPO).replace(/\/$/, '');
  const cache = path.join(cacheDir(env), 'Packages-' + arch + '.txt');
  const freshMs = 6 * 60 * 60 * 1000;
  if (!force) {
    try {
      const st = fs.statSync(cache);
      if (Date.now() - st.mtimeMs < freshMs) {
        return { repo: parsePackages(fs.readFileSync(cache, 'utf8')), repoBase, arch, cached: true };
      }
    } catch (e) {}
  }
  const url = repoBase + '/dists/stable/main/binary-' + arch + '/Packages.gz';
  log('Baixando lista de pacotes (' + arch + ')...');
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('repo respondeu HTTP ' + res.status + ' em ' + url);
  const text = zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8');
  fs.mkdirSync(cacheDir(env), { recursive: true });
  fs.writeFileSync(cache, text);
  return { repo: parsePackages(text), repoBase, arch, cached: false };
}

// ---------- .deb (ar) ----------
function parseAr(buf) {
  if (buf.slice(0, 8).toString() !== '!<arch>\n') throw new Error('arquivo .deb invalido (nao e ar)');
  const members = {};
  let off = 8;
  while (off + 60 <= buf.length) {
    const header = buf.slice(off, off + 60).toString();
    const name = header.slice(0, 16).trim().replace(/\/$/, '');
    const size = parseInt(header.slice(48, 58).trim(), 10);
    if (!Number.isFinite(size)) break;
    members[name] = buf.slice(off + 60, off + 60 + size);
    off += 60 + size + (size % 2);
  }
  return members;
}

// RUNPATH gravado do Termux -> $ORIGIN/.../lib (port do patch-runpath.py)
function patchRunpath(file, prefix) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
    const head = Buffer.alloc(64);
    if (fs.readSync(fd, head, 0, 64, 0) < 64) return false;
    if (head[0] !== 0x7f || head.toString('latin1', 1, 4) !== 'ELF') return false;
    const is64 = head[4] === 2, le = head[5] === 1;
    const u16 = (b, o) => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
    const u32 = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
    const u64 = (b, o) => Number(le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o));
    const phoff = is64 ? u64(head, 32) : u32(head, 28);
    const phentsize = u16(head, is64 ? 54 : 42);
    const phnum = u16(head, is64 ? 56 : 44);
    const loads = [];
    let dyn = null;
    const ph = Buffer.alloc(phentsize);
    for (let i = 0; i < phnum; i++) {
      fs.readSync(fd, ph, 0, phentsize, phoff + i * phentsize);
      const type = u32(ph, 0);
      const offset = is64 ? u64(ph, 8) : u32(ph, 4);
      const vaddr = is64 ? u64(ph, 16) : u32(ph, 8);
      const filesz = is64 ? u64(ph, 32) : u32(ph, 16);
      if (type === 1) loads.push([vaddr, offset, filesz]);
      if (type === 2) dyn = [offset, filesz];
    }
    if (!dyn) return false;
    const v2o = (v) => {
      for (const [va, off, sz] of loads) if (v >= va && v < va + sz) return off + (v - va);
      return null;
    };
    let strtab = null;
    const runpaths = [];
    const entsz = is64 ? 16 : 8;
    const ent = Buffer.alloc(entsz);
    for (let i = 0; i < Math.floor(dyn[1] / entsz); i++) {
      fs.readSync(fd, ent, 0, entsz, dyn[0] + i * entsz);
      const tag = is64 ? Number(le ? ent.readBigInt64LE(0) : ent.readBigInt64BE(0)) : (le ? ent.readInt32LE(0) : ent.readInt32BE(0));
      const val = is64 ? u64(ent, 8) : u32(ent, 4);
      if (tag === 0) break;
      if (tag === 5) strtab = val;
      if (tag === 15 || tag === 29) runpaths.push(val);
    }
    if (strtab === null || !runpaths.length) return false;
    const so = v2o(strtab);
    if (so === null) return false;
    const rel = path.relative(path.dirname(file), path.join(prefix, 'lib'));
    const replacement = Buffer.from('$ORIGIN/' + rel.split(path.sep).join('/'));
    let patched = false;
    for (const rp of runpaths) {
      const buf = Buffer.alloc(256);
      fs.readSync(fd, buf, 0, 256, so + rp);
      const end = buf.indexOf(0);
      const current = buf.slice(0, end < 0 ? 256 : end).toString();
      if (!current.startsWith(TERMUX_PREFIX)) continue;
      // Mantem subpastas apos o prefixo (ex.: .../usr/lib/foo)
      const suffix = current.slice(TERMUX_PREFIX.length).replace(/^\/lib(?=\/|$)/, '');
      const next = Buffer.from(replacement.toString() + suffix);
      if (next.length > current.length) continue;
      const out = Buffer.alloc(current.length);
      next.copy(out);
      fs.writeSync(fd, out, 0, out.length, so + rp);
      patched = true;
    }
    return patched;
  } catch (e) {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {}
  }
}

function relocateTextFile(file, prefix, home) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return false;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return false;
    let text = buf.toString('utf8');
    if (!text.includes('/data/data/com.termux')) return false;
    text = text.split(TERMUX_PREFIX).join(prefix)
      .split(TERMUX_HOME).join(home)
      .split('/data/data/com.termux/cache').join(path.join(home, '.cache'))
      .split('/data/data/com.termux').join(path.dirname(home));
    fs.writeFileSync(file, text);
    if (st.mode & 0o111) fs.chmodSync(file, st.mode);
    return true;
  } catch (e) { return false; }
}

function tarBin(env) {
  const prefix = prefixOf(env);
  const candidate = prefix && path.join(prefix, 'bin', 'tar');
  return candidate && fs.existsSync(candidate) ? candidate : 'tar';
}

function runFile(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ maxBuffer: 16 * 1024 * 1024 }, opts || {}),
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '', stderr: stderr || '',
      }));
  });
}

// Extrai um .deb (buffer) relocando para prefix/home.
// Retorna {name, version, files:[relativos ao prefixo], warnings:[]}
async function installDebBuffer(buf, env, log) {
  const prefix = prefixOf(env);
  const home = homeOf(env);
  if (!prefix) throw new Error('PREFIX nao definido');
  const members = parseAr(buf);
  const dataName = Object.keys(members).find((n) => n.startsWith('data.tar'));
  const controlName = Object.keys(members).find((n) => n.startsWith('control.tar'));
  if (!dataName) throw new Error('.deb sem data.tar');
  fs.mkdirSync(cacheDir(env), { recursive: true });
  const work = fs.mkdtempSync(path.join(cacheDir(env), 'deb-'));
  const warnings = [];
  try {
    // control (nome/versao/postinst)
    let control = {};
    let postinst = null;
    if (controlName) {
      const cdir = path.join(work, 'control');
      fs.mkdirSync(cdir, { recursive: true });
      const cfile = path.join(work, controlName);
      fs.writeFileSync(cfile, members[controlName]);
      await runFile(tarBin(env), ['--no-same-owner', '-xf', cfile, '-C', cdir]);
      try {
        for (const line of fs.readFileSync(path.join(cdir, 'control'), 'utf8').split('\n')) {
          const m = line.match(/^([A-Za-z-]+):\s?(.*)$/);
          if (m) control[m[1]] = m[2];
        }
      } catch (e) {}
      const pi = path.join(cdir, 'postinst');
      if (fs.existsSync(pi)) postinst = pi;
    }
    // data -> staging -> move relocado
    const staging = path.join(work, 'staging');
    fs.mkdirSync(staging, { recursive: true });
    const dfile = path.join(work, dataName);
    fs.writeFileSync(dfile, members[dataName]);
    const untar = await runFile(tarBin(env), ['--no-same-owner', '-xf', dfile, '-C', staging], { timeout: 300000 });
    if (untar.code !== 0) throw new Error('falha ao extrair .deb: ' + (untar.stderr || '').slice(0, 300));
    const files = [];
    const roots = [
      { from: path.join(staging, 'data/data/com.termux/files/usr'), to: prefix, record: true },
      { from: path.join(staging, 'data/data/com.termux/files/home'), to: home, record: false },
    ];
    let movedAny = false;
    for (const root of roots) {
      if (!fs.existsSync(root.from)) continue;
      movedAny = true;
      moveTree(root.from, root.to, root.record ? files : null, root.to);
    }
    if (!movedAny) {
      // .deb fora do layout Termux: instala o conteudo no prefixo mesmo assim.
      moveTree(staging, prefix, files, prefix);
      warnings.push('layout nao-Termux: conteudo movido para o prefixo');
    }
    // Relocacao dos arquivos instalados
    for (const rel of files) {
      const abs = path.join(prefix, rel);
      let st;
      try { st = fs.lstatSync(abs); } catch (e) { continue; }
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        if (target.startsWith(TERMUX_PREFIX)) {
          fs.unlinkSync(abs);
          fs.symlinkSync(prefix + target.slice(TERMUX_PREFIX.length), abs);
        }
        continue;
      }
      if (!st.isFile()) continue;
      if (!patchRunpath(abs, prefix)) relocateTextFile(abs, prefix, home);
    }
    // postinst relocado, best-effort (falha nao desfaz a instalacao)
    if (postinst) {
      relocateTextFile(postinst, prefix, home);
      const bash = path.join(prefix, 'bin', 'bash');
      const r = await runFile(fs.existsSync(bash) ? bash : 'bash', [postinst, 'configure'], {
        timeout: 120000,
        env: Object.assign({}, env, {
          PREFIX: prefix, HOME: home,
          PATH: path.join(prefix, 'bin') + ':' + (env.PATH || ''),
          DEBIAN_FRONTEND: 'noninteractive',
        }),
      });
      if (r.code !== 0) warnings.push('postinst retornou ' + r.code + ' (instalacao mantida)');
    }
    return {
      name: control.Package || 'desconhecido',
      version: control.Version || '',
      files, warnings,
    };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) {}
  }
}

function moveTree(from, to, record, recordBase) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      moveTree(src, dest, record, recordBase);
    } else if (entry.isSymbolicLink()) {
      try { fs.rmSync(dest, { force: true }); } catch (e) {}
      fs.symlinkSync(fs.readlinkSync(src), dest);
      if (record) record.push(path.relative(recordBase, dest));
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // Nunca escreve por cima seguindo symlink pre-existente.
      try { if (fs.lstatSync(dest).isSymbolicLink()) fs.unlinkSync(dest); } catch (e) {}
      // Rename quando da (staging e prefixo no mesmo filesDir): nao
      // duplica libLLVM/ffmpeg no armazenamento do aparelho.
      try {
        fs.renameSync(src, dest);
      } catch (e) {
        fs.copyFileSync(src, dest);
        try { fs.chmodSync(dest, fs.statSync(src).mode); } catch (e2) {}
      }
      if (record) record.push(path.relative(recordBase, dest));
    }
  }
}

async function installPackages(names, env, log, opts) {
  opts = opts || {};
  const { repo, repoBase } = await fetchIndex(env, log, opts.update);
  const installed = installedNames(env);
  const { order, missing } = resolve(names, repo, installed, opts);
  if (missing.length) {
    throw new Error('pacote nao encontrado no repo Termux: ' + missing.join(', ')
      + ' (confira o nome com: pkg search <termo>)');
  }
  const todo = order.filter((e) => !e.already);
  for (const e of order) if (e.already) log(e.name + ' ja esta instalado.');
  if (!todo.length) return { installed: [], already: order.map((e) => e.name) };
  const totalMB = todo.reduce((s, e) => s + (e.size || 0), 0) / 1048576;
  log('Baixando ' + todo.length + ' pacote(s), ' + totalMB.toFixed(1) + ' MB: '
    + todo.map((e) => e.name).join(' '));
  const db = loadDb(env);
  const done = [];
  for (const entry of todo) {
    const url = repoBase + '/' + entry.filename;
    log('  ' + entry.name + ' ' + entry.version + ' (' + (entry.size / 1048576).toFixed(1) + ' MB)');
    const res = await fetch(url, { signal: AbortSignal.timeout(600000) });
    if (!res.ok) throw new Error('download falhou HTTP ' + res.status + ': ' + entry.name);
    const buf = Buffer.from(await res.arrayBuffer());
    if (entry.sha256) {
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (hash !== entry.sha256) throw new Error('SHA256 nao confere: ' + entry.name);
    }
    const result = await installDebBuffer(buf, env, log);
    for (const w of result.warnings) log('  aviso ' + entry.name + ': ' + w);
    db.packages[entry.name] = {
      version: entry.version, files: result.files,
      installedAt: new Date().toISOString(), auto: Boolean(opts.auto),
    };
    saveDb(env, db);
    done.push(entry.name);
  }
  ensureShims(env, path.resolve(__dirname, '..'));
  log('Pronto: ' + done.join(' '));
  return { installed: done };
}

function uninstallPackages(names, env, log) {
  const db = loadDb(env);
  const removed = [];
  for (const name of names) {
    if (BOOTSTRAP_PACKAGES.includes(name) && isEmbedded(env) && !db.packages[name]) {
      throw new Error(name + ' faz parte do ambiente base da VPS e nao pode ser removido.');
    }
    const entry = db.packages[name];
    if (!entry) { log(name + ' nao esta instalado pelo pkg.'); continue; }
    const ownedByOthers = new Set();
    for (const [other, info] of Object.entries(db.packages)) {
      if (other !== name) for (const f of info.files || []) ownedByOthers.add(f);
    }
    const prefix = prefixOf(env);
    for (const rel of entry.files || []) {
      if (ownedByOthers.has(rel)) continue;
      try { fs.rmSync(path.join(prefix, rel), { force: true }); } catch (e) {}
    }
    delete db.packages[name];
    removed.push(name);
    log('Removido: ' + name);
  }
  saveDb(env, db);
  ensureShims(env, path.resolve(__dirname, '..'));
  return { removed };
}

// ---------- shims em $PREFIX/bin ----------
function shimContent(tool, prefix, serverDir) {
  return '#!' + path.join(prefix, 'bin', 'bash') + '\n' + SHIM_MARK + '\n'
    + 'exec "' + path.join(prefix, 'bin', 'node') + '" "'
    + path.join(serverDir, 'services', 'termuxpkg.js') + '" ' + tool + ' "$@"\n';
}

function isShim(file) {
  try { return fs.readFileSync(file, 'utf8').includes(SHIM_MARK); } catch (e) { return false; }
}

// Escreve pkg/apt/apt-get/dpkg (sempre) e pip/pip3/wget (so se o real
// nao existir). Retorna a lista escrita; [] fora do ambiente embutido.
function ensureShims(env, serverDir) {
  env = env || process.env;
  if (!isEmbedded(env)) return [];
  const prefix = prefixOf(env);
  const bin = path.join(prefix, 'bin');
  if (!fs.existsSync(path.join(bin, 'node'))) return [];
  fs.mkdirSync(bin, { recursive: true });
  const written = [];
  const write = (name, content) => {
    const file = path.join(bin, name);
    try { if (fs.lstatSync(file).isSymbolicLink()) fs.unlinkSync(file); } catch (e) {}
    fs.writeFileSync(file, content, { mode: 0o755 });
    written.push(name);
  };
  for (const tool of ['pkg', 'apt', 'apt-get', 'dpkg']) {
    write(tool, shimContent(tool, prefix, serverDir));
  }
  // npm/npx: bootstrap arm32/i686 veio sem npm e spawn('npm') dava
  // EACCES (shim/symlink sem permissão, shebang do Termux). Com o
  // npm-cli.js no prefixo, shim executável chama node + cli direto e
  // o shebang do cli é reparado pro nosso prefixo com chmod 755.
  for (const [name, rel] of [['npm', 'lib/node_modules/npm/bin/npm-cli.js'],
                             ['npx', 'lib/node_modules/npm/bin/npx-cli.js']]) {
    const cli = path.join(prefix, rel);
    try {
      if (!fs.statSync(cli).isFile()) continue;
      try {
        const text = fs.readFileSync(cli, 'utf8');
        const fixed = text.split(TERMUX_PREFIX).join(prefix);
        if (fixed !== text) fs.writeFileSync(cli, fixed);
      } catch (e) {}
      try { fs.chmodSync(cli, 0o755); } catch (e) {}
      write(name, '#!' + path.join(bin, 'bash') + '\n' + SHIM_MARK + '\n'
        + 'exec "' + path.join(bin, 'node') + '" "' + cli + '" "$@"\n');
    } catch (e) {}
  }
  // pip: baixa o python-pip sozinho na primeira vez que for chamado.
  for (const name of ['pip', 'pip3']) {
    const file = path.join(bin, name);
    if (!fs.existsSync(file) || isShim(file)) {
      write(name, '#!' + path.join(bin, 'bash') + '\n' + SHIM_MARK + '\n'
        + 'if ! "' + path.join(bin, 'python3') + '" -m pip --version >/dev/null 2>&1; then\n'
        + '  echo "Instalando pip (primeira vez)..." >&2\n'
        + '  "' + path.join(bin, 'pkg') + '" install -y python-pip || exit 1\n'
        + 'fi\n'
        + 'exec "' + path.join(bin, 'python3') + '" -m pip "$@"\n');
    }
  }
  // wget: enquanto o real nao chega, curl faz o download.
  const wgetFile = path.join(bin, 'wget');
  if (!fs.existsSync(wgetFile) || isShim(wgetFile)) {
    write('wget', '#!' + path.join(bin, 'bash') + '\n' + SHIM_MARK + ' (via curl; pkg install wget traz o real)\n'
      + 'out=""; dir=""; quiet=""; resume=""; insecure=""; urls=()\n'
      + 'while [ $# -gt 0 ]; do case "$1" in\n'
      + '  -O) out="$2"; shift 2;; -O*) out="${1#-O}"; shift;;\n'
      + '  -P) dir="$2"; shift 2;; -q|--quiet) quiet="-sS"; shift;;\n'
      + '  -c|--continue) resume="-C -"; shift;;\n'
      + '  --no-check-certificate) insecure="-k"; shift;;\n'
      + '  -*) shift;; *) urls+=("$1"); shift;;\n'
      + 'esac; done\n'
      + 'for u in "${urls[@]}"; do\n'
      + '  f="$out"; [ -z "$f" ] && f="$(basename "${u%%\\?*}")"\n'
      + '  [ -n "$dir" ] && f="$dir/$f"\n'
      + '  if [ "$f" = "-" ]; then curl -L --fail $insecure $quiet "$u" || exit 1\n'
      + '  else curl -L --fail $insecure $quiet $resume -o "$f" "$u" || exit 1; fi\n'
      + 'done\n');
  }
  return written;
}

// ---------- primeiro boot: essenciais sozinhos ----------
let autoState = { running: false, done: false, lastError: null, installed: [] };

async function autoSetup(env, log) {
  env = env || process.env;
  log = log || ((m) => console.log('[termux] ' + m));
  if (!isEmbedded(env)) return { skipped: 'fora do APK' };
  if (env.VPS_NO_AUTO_PKG === '1' || fs.existsSync(path.join(homeOf(env), '.morais-no-auto-pkg'))) {
    return { skipped: 'desligado pelo usuario' };
  }
  if (autoState.running) return { skipped: 'ja rodando' };
  autoState.running = true;
  try {
    ensureShims(env, path.resolve(__dirname, '..'));
    const prefix = prefixOf(env);
    const db = loadDb(env);
    // Bootstrap trocado apaga o prefixo: reinstala o que o pkg tinha posto.
    const wiped = Object.keys(db.packages).filter((name) => {
      const files = db.packages[name].files || [];
      return files.length && !fs.existsSync(path.join(prefix, files[0]));
    });
    const missingEssentials = ESSENTIALS
      .filter((e) => !db.packages[e.pkg] && !fs.existsSync(path.join(prefix, 'bin', e.bin)))
      .map((e) => e.pkg);
    // pip3 shim existe mas o pacote real nao: conta como faltando.
    if (!db.packages['python-pip'] && !missingEssentials.includes('python-pip')) {
      missingEssentials.push('python-pip');
    }
    const todo = [...new Set(wiped.concat(missingEssentials))];
    if (!todo.length) {
      autoState.done = true;
      return { done: true, installed: [] };
    }
    log('Instalando sozinho: ' + todo.join(' ') + ' (em background, painel livre)');
    const result = await installPackages(todo, env, log, { auto: true });
    autoState.done = true;
    autoState.installed = result.installed;
    autoState.lastError = null;
    fs.mkdirSync(dbDir(env), { recursive: true });
    fs.writeFileSync(path.join(dbDir(env), 'autosetup.json'), JSON.stringify({
      done: true, at: new Date().toISOString(), installed: result.installed,
    }, null, 1));
    log('Ambiente completo: ' + todo.join(' ') + ' instalado(s).');
    return { done: true, installed: result.installed };
  } catch (e) {
    autoState.lastError = e.message;
    log('Instalacao automatica falhou (tenta de novo no proximo boot): ' + e.message);
    return { done: false, error: e.message };
  } finally {
    autoState.running = false;
  }
}

function status(env) {
  env = env || process.env;
  const prefix = prefixOf(env);
  const db = loadDb(env);
  return {
    embedded: isEmbedded(env),
    prefix, arch: archOf(env),
    autoSetup: autoState,
    installedByPkg: Object.keys(db.packages),
    essentials: ESSENTIALS.map((e) => ({
      pkg: e.pkg,
      present: Boolean(db.packages[e.pkg])
        || (prefix ? fs.existsSync(path.join(prefix, 'bin', e.bin)) && !isShim(path.join(prefix, 'bin', e.bin)) : false),
    })),
  };
}

// ---------- CLI (pkg / apt / apt-get / dpkg) ----------
function usage(tool) {
  return [
    'Uso: ' + tool + ' <comando> [pacotes]',
    '  install <pacotes>   instala (dependencias junto, sem perguntar)',
    '  uninstall <pacotes> remove o que o pkg instalou',
    '  update              atualiza a lista de pacotes',
    '  upgrade             atualiza os pacotes instalados pelo pkg',
    '  search <termo>      procura pacote',
    '  show <pacote>       detalhes do pacote',
    '  list-installed      lista instalados (base + pkg)',
    '  list-all            lista todos os pacotes do repo',
    '  files <pacote>      arquivos do pacote instalado',
    '  clean               limpa o cache de downloads',
  ].join('\n');
}

async function cli(tool, args, env, log) {
  env = env || process.env;
  log = log || ((m) => console.log(m));
  const clean = args.filter((a) => a !== '-y' && a !== '--yes' && a !== '-q');
  const verb = (clean[0] || '').replace(/^-+/, '');
  const rest = clean.slice(1);
  const names = rest.filter((a) => !a.startsWith('-'));

  if (tool === 'dpkg') {
    if (verb === 'print-architecture') { log(archOf(env)); return 0; }
    if (verb === 'l' || verb === 'list') return cli('pkg', ['list-installed'], env, log);
    if (verb === 'i' || verb === 'install') {
      for (const file of names) {
        const result = await installDebBuffer(fs.readFileSync(file), env, log);
        const db = loadDb(env);
        db.packages[result.name] = {
          version: result.version, files: result.files,
          installedAt: new Date().toISOString(), auto: false,
        };
        saveDb(env, db);
        log('Instalado: ' + result.name + ' ' + result.version);
      }
      ensureShims(env, path.resolve(__dirname, '..'));
      return 0;
    }
    log('dpkg dentro do app: -i <arquivo.deb>, -l, --print-architecture. Para o resto use pkg.');
    return verb ? 1 : 0;
  }

  switch (verb) {
    case 'install': case 'i': case 'reinstall': {
      if (!names.length) { log('Informe o pacote: ' + tool + ' install <pacote>'); return 1; }
      await installPackages(names, env, log, { reinstall: verb === 'reinstall', force: verb === 'reinstall' });
      return 0;
    }
    case 'uninstall': case 'remove': case 'purge': {
      if (!names.length) { log('Informe o pacote: ' + tool + ' uninstall <pacote>'); return 1; }
      uninstallPackages(names, env, log);
      return 0;
    }
    case 'update': {
      const { repo } = await fetchIndex(env, log, true);
      log('Lista atualizada: ' + repo.index.size + ' pacotes disponiveis.');
      return 0;
    }
    case 'upgrade': case 'full-upgrade': case 'dist-upgrade': {
      const { repo } = await fetchIndex(env, log, true);
      const db = loadDb(env);
      const outdated = Object.keys(db.packages).filter((name) => {
        const entry = repo.index.get(name);
        return entry && compareVersions(entry.version, db.packages[name].version || '0') > 0;
      });
      const missingEssentials = ESSENTIALS
        .filter((e) => !db.packages[e.pkg]).map((e) => e.pkg);
      const todo = [...new Set(outdated.concat(missingEssentials))];
      if (!todo.length) { log('Tudo atualizado.'); return 0; }
      await installPackages(todo, env, log, { force: true });
      return 0;
    }
    case 'search': {
      const term = (names[0] || '').toLowerCase();
      const { repo } = await fetchIndex(env, log, false);
      let count = 0;
      for (const entry of repo.index.values()) {
        if (entry.name.includes(term) || entry.description.toLowerCase().includes(term)) {
          log(entry.name + ' ' + entry.version + ' - ' + entry.description);
          if (++count >= 50) { log('... (50 primeiros)'); break; }
        }
      }
      if (!count) log('Nada encontrado para "' + term + '".');
      return 0;
    }
    case 'show': {
      const { repo } = await fetchIndex(env, log, false);
      const entry = repo.index.get(names[0]);
      if (!entry) { log('Pacote nao encontrado: ' + names[0]); return 1; }
      log('Package: ' + entry.name + '\nVersion: ' + entry.version
        + '\nDepends: ' + entry.depends
        + '\nSize: ' + (entry.size / 1048576).toFixed(1) + ' MB'
        + '\nDescription: ' + entry.description);
      return 0;
    }
    case 'list-installed': case 'list': {
      const db = loadDb(env);
      const arch = archOf(env);
      const rows = [];
      if (isEmbedded(env)) {
        for (const name of BOOTSTRAP_PACKAGES) {
          if (!db.packages[name]) rows.push(name + '/stable,now bootstrap ' + arch + ' [installed]');
        }
      }
      for (const [name, info] of Object.entries(db.packages)) {
        rows.push(name + '/stable,now ' + info.version + ' ' + arch + ' [installed]');
      }
      rows.sort();
      for (const row of rows) log(row);
      return 0;
    }
    case 'list-all': {
      const { repo } = await fetchIndex(env, log, false);
      for (const entry of [...repo.index.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        log(entry.name + '/' + entry.version);
      }
      return 0;
    }
    case 'files': {
      const db = loadDb(env);
      const entry = db.packages[names[0]];
      if (!entry) { log(names[0] + ' nao foi instalado pelo pkg (base do app ou ausente).'); return 1; }
      for (const f of entry.files || []) log(path.join(prefixOf(env), f));
      return 0;
    }
    case 'clean': case 'autoclean': {
      try { fs.rmSync(cacheDir(env), { recursive: true, force: true }); } catch (e) {}
      log('Cache limpo.');
      return 0;
    }
    case 'help': case '': case 'h': {
      log(usage(tool));
      return verb ? 0 : 1;
    }
    default:
      log('Comando nao reconhecido: ' + verb + '\n' + usage(tool));
      return 1;
  }
}

if (require.main === module) {
  const tool = process.argv[2] || 'pkg';
  cli(tool, process.argv.slice(3), process.env, (m) => console.log(m))
    .then((code) => process.exit(code))
    .catch((e) => { console.error('Erro: ' + e.message); process.exit(1); });
}

module.exports = {
  TERMUX_PREFIX, BOOTSTRAP_PACKAGES, ESSENTIALS,
  archOf, prefixOf, homeOf, isEmbedded,
  parsePackages, parseDepends, compareVersions, resolve,
  parseAr, patchRunpath, relocateTextFile,
  installDebBuffer, installPackages, uninstallPackages,
  ensureShims, isShim, autoSetup, status, cli, loadDb,
};
