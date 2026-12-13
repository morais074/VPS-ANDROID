// tests/termuxpkg.test.js — pkg/apt dentro do APK: indice, dependencias,
// .deb relocado (shebang + RUNPATH), shims, uninstall, list-installed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const pkg = require('../services/termuxpkg');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; } else { fail++; console.log('FAIL', name); } }

// ar writer minimo p/ montar .deb fixture
function arMember(name, buf) {
  const header = Buffer.alloc(60, 0x20);
  header.write(name + '/', 0);
  header.write('0', 16); header.write('0', 28); header.write('0', 34);
  header.write('100644', 40);
  header.write(String(buf.length), 48);
  header.write('`\n', 58);
  return Buffer.concat([header, buf, buf.length % 2 ? Buffer.from('\n') : Buffer.alloc(0)]);
}

function makeDeb(root, name, version, files) {
  // files: { 'bin/oi': {content, mode} } dentro de usr do Termux
  const staging = path.join(root, 'staging-' + name);
  const usr = path.join(staging, 'data/data/com.termux/files/usr');
  for (const [rel, f] of Object.entries(files)) {
    const dest = path.join(usr, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.content, { mode: f.mode || 0o644 });
  }
  const dataTar = path.join(root, 'data-' + name + '.tar.gz');
  execFileSync('tar', ['-czf', dataTar, '-C', staging, '.']);
  const controlDir = path.join(root, 'control-' + name);
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(controlDir, 'control'),
    'Package: ' + name + '\nVersion: ' + version + '\nArchitecture: aarch64\n');
  fs.writeFileSync(path.join(controlDir, 'postinst'),
    '#!/data/data/com.termux/files/usr/bin/bash\n'
    + 'echo postinst > /data/data/com.termux/files/usr/share/' + name + '-postinst.txt\n',
    { mode: 0o755 });
  const controlTar = path.join(root, 'control-' + name + '.tar.gz');
  execFileSync('tar', ['-czf', controlTar, '-C', controlDir, '.']);
  return Buffer.concat([
    Buffer.from('!<arch>\n'),
    arMember('debian-binary', Buffer.from('2.0\n')),
    arMember('control.tar.gz', fs.readFileSync(controlTar)),
    arMember('data.tar.gz', fs.readFileSync(dataTar)),
  ]);
}

// ELF minimo com PT_DYNAMIC + RUNPATH do Termux, p/ provar o patch.
function fakeElfWithRunpath() {
  const runpath = '/data/data/com.termux/files/usr/lib';
  const strtab = Buffer.concat([Buffer.from([0]), Buffer.from(runpath + '\0')]);
  const ehdr = 64, phentsize = 56, phnum = 2;
  const dynOff = ehdr + phentsize * phnum;
  const strtabOff = dynOff + 16 * 3;
  const buf = Buffer.alloc(strtabOff + strtab.length);
  buf[0] = 0x7f; buf.write('ELF', 1); buf[4] = 2; buf[5] = 1;
  buf.writeBigUInt64LE(BigInt(ehdr), 32);
  buf.writeUInt16LE(phentsize, 54); buf.writeUInt16LE(phnum, 56);
  // PT_LOAD cobrindo tudo (vaddr = offset)
  let ph = ehdr;
  buf.writeUInt32LE(1, ph);
  buf.writeBigUInt64LE(0n, ph + 8); buf.writeBigUInt64LE(0n, ph + 16);
  buf.writeBigUInt64LE(BigInt(buf.length), ph + 32);
  // PT_DYNAMIC
  ph += phentsize;
  buf.writeUInt32LE(2, ph);
  buf.writeBigUInt64LE(BigInt(dynOff), ph + 8);
  buf.writeBigUInt64LE(BigInt(dynOff), ph + 16);
  buf.writeBigUInt64LE(48n, ph + 32);
  // DT_STRTAB, DT_RUNPATH(=1 no strtab), DT_NULL
  buf.writeBigInt64LE(5n, dynOff); buf.writeBigUInt64LE(BigInt(strtabOff), dynOff + 8);
  buf.writeBigInt64LE(29n, dynOff + 16); buf.writeBigUInt64LE(1n, dynOff + 24);
  buf.writeBigInt64LE(0n, dynOff + 32);
  strtab.copy(buf, strtabOff);
  return buf;
}

(async () => {
  // --- indice + dependencias ---
  const repo = pkg.parsePackages([
    'Package: ffmpeg\nVersion: 9.1\nDepends: libx264, libopus (>= 1.5), openssl\nFilename: pool/ffmpeg.deb\nSize: 100\n',
    'Package: libx264\nVersion: 1\nDepends: libc++\nFilename: pool/libx264.deb\n',
    'Package: libopus\nVersion: 1.5\nFilename: pool/libopus.deb\n',
    'Package: openssl\nVersion: 3\nFilename: pool/openssl.deb\n',
    'Package: editor\nVersion: 1\nDepends: vim | nano\nFilename: pool/editor.deb\n',
    'Package: nano\nVersion: 9\nFilename: pool/nano.deb\n',
  ].join('\n'));
  const installed = new Set(['openssl', 'nano', 'libc++']);
  const r = pkg.resolve(['ffmpeg'], repo, installed, {});
  const orderNames = r.order.map((e) => e.name);
  ok('deps antes do pacote', orderNames.indexOf('libx264') < orderNames.indexOf('ffmpeg')
    && orderNames.indexOf('libopus') < orderNames.indexOf('ffmpeg'));
  ok('ja instalado nao rebaixa', !orderNames.includes('openssl') && !orderNames.includes('libc++'));
  ok('alternativa escolhe instalada', pkg.resolve(['editor'], repo, installed, {})
    .order.map((e) => e.name).join(',') === 'editor');
  ok('inexistente reportado', pkg.resolve(['nao-existe'], repo, installed, {}).missing.length === 1);
  ok('versao compara', pkg.compareVersions('9.1-3', '9.1-2') > 0
    && pkg.compareVersions('1.0', '1.0') === 0);

  // --- ambiente embutido simulado ---
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-pkg-'));
  const prefix = path.join(base, 'usr');
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(prefix, 'bin', 'node'));
  fs.symlinkSync('/bin/bash', path.join(prefix, 'bin', 'bash'));
  const env = { PREFIX: prefix, HOME: home, PATH: path.join(prefix, 'bin') + ':/usr/bin:/bin', VPS_APK: '1' };
  ok('embedded detectado', pkg.isEmbedded(env));
  ok('termux real nao e embedded', !pkg.isEmbedded({ PREFIX: '/data/data/com.termux/files/usr', HOME: home }));

  const written = pkg.ensureShims(env, path.resolve(__dirname, '..'));
  ok('shims escritos', ['pkg', 'apt', 'apt-get', 'dpkg', 'pip', 'pip3', 'wget']
    .every((n) => written.includes(n)));
  ok('shim pkg executavel e nosso', pkg.isShim(path.join(prefix, 'bin', 'pkg')));
  // wget real nao e sobrescrito
  fs.writeFileSync(path.join(prefix, 'bin', 'wget'), 'real', { mode: 0o755 });
  pkg.ensureShims(env, path.resolve(__dirname, '..'));
  ok('wget real preservado', fs.readFileSync(path.join(prefix, 'bin', 'wget'), 'utf8') === 'real');

  // --- .deb relocado de verdade ---
  const deb = makeDeb(base, 'oi-pacote', '1.2', {
    'bin/oi': {
      content: '#!/data/data/com.termux/files/usr/bin/bash\necho oi de /data/data/com.termux/files/usr\n',
      mode: 0o755,
    },
    'bin/oi-elf': { content: fakeElfWithRunpath(), mode: 0o755 },
    'etc/oi.conf': { content: 'prefix=/data/data/com.termux/files/usr\n' },
    'share/oi/dado.txt': { content: 'dado\n' },
  });
  const result = await pkg.installDebBuffer(deb, env, () => {});
  ok('deb nome/versao', result.name === 'oi-pacote' && result.version === '1.2');
  ok('arquivos no prefixo nosso', fs.existsSync(path.join(prefix, 'bin', 'oi'))
    && fs.existsSync(path.join(prefix, 'share', 'oi', 'dado.txt')));
  const oi = fs.readFileSync(path.join(prefix, 'bin', 'oi'), 'utf8');
  ok('shebang relocado', oi.startsWith('#!' + prefix + '/bin/bash') && !oi.includes('com.termux'));
  const conf = fs.readFileSync(path.join(prefix, 'etc', 'oi.conf'), 'utf8');
  ok('config relocada', conf.includes('prefix=' + prefix));
  const elf = fs.readFileSync(path.join(prefix, 'bin', 'oi-elf'));
  ok('RUNPATH virou $ORIGIN', elf.includes(Buffer.from('$ORIGIN/../lib'))
    && !elf.includes(Buffer.from('/data/data/com.termux')));
  ok('postinst rodou relocado',
    fs.existsSync(path.join(prefix, 'share', 'oi-pacote-postinst.txt')));

  // --- CLI: dpkg -i, list-installed, files, uninstall ---
  const logs = [];
  const log = (m) => logs.push(m);
  const debFile = path.join(base, 'oi-pacote.deb');
  fs.writeFileSync(debFile, deb);
  ok('dpkg -i ok', await pkg.cli('dpkg', ['-i', debFile], env, log) === 0);
  logs.length = 0;
  await pkg.cli('pkg', ['list-installed'], env, log);
  ok('list-installed formato painel', logs.some((l) => /^oi-pacote\/stable,now 1\.2 /.test(l))
    && logs.some((l) => l.startsWith('nodejs/stable,now bootstrap')));
  logs.length = 0;
  await pkg.cli('pkg', ['files', 'oi-pacote'], env, log);
  ok('files lista', logs.some((l) => l.endsWith(path.join('bin', 'oi'))));
  await pkg.cli('pkg', ['uninstall', '-y', 'oi-pacote'], env, log);
  ok('uninstall remove arquivos', !fs.existsSync(path.join(prefix, 'bin', 'oi')));
  let refused = false;
  try { pkg.uninstallPackages(['nodejs'], env, log); } catch (e) { refused = true; }
  ok('base nao desinstala', refused);

  // --- status ---
  const st = pkg.status(env);
  ok('status embedded+arch', st.embedded && typeof st.arch === 'string');
  ok('essentials listados', st.essentials.length === 3);

  console.log(pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERRO', e); process.exit(1); });
