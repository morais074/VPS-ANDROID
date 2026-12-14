#!/usr/bin/env node
// Monta assets/bootstrap-<arch>.tar.gz a partir dos .deb oficiais do
// repositorio Termux, mesma lista de pacotes dos bootstraps aarch64/x86_64
// (services/termuxpkg.js BOOTSTRAP_PACKAGES + dependencias resolvidas).
// Uso: node tools/build-bootstrap.js arm|i686|aarch64|x86_64
// Nao roda postinst (binario de outra arch) nem reloca texto: o Bootstrap.java
// corrige o prefixo Termux na extracao, igual aos bootstraps existentes.
// So o RUNPATH vira $ORIGIN/.../lib (patchRunpath do termuxpkg).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const tp = require('../../services/termuxpkg.js');

const arch = process.argv[2];
if (!['arm', 'i686', 'aarch64', 'x86_64'].includes(arch)) {
  console.error('Uso: node tools/build-bootstrap.js arm|i686|aarch64|x86_64');
  process.exit(1);
}
const REPO = 'https://packages.termux.dev/apt/termux-main';
const appDir = path.resolve(__dirname, '..');
const work = fs.mkdtempSync(path.join(appDir, '.bootstrap-' + arch + '-'));
const prefix = path.join(work, 'prefix');
fs.mkdirSync(prefix, { recursive: true });

async function main() {
  const url = REPO + '/dists/stable/main/binary-' + arch + '/Packages.gz';
  console.log('Baixando indice', url);
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  const repo = tp.parsePackages(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8'));
  const { order, missing } = tp.resolve(tp.BOOTSTRAP_PACKAGES, repo, new Set(), { force: true });
  if (missing.length) throw new Error('sem pacote ' + arch + ': ' + missing.join(', '));
  const entries = order.filter((e) => !e.already);
  console.log(entries.length, 'pacotes,', (entries.reduce((s, e) => s + e.size, 0) / 1048576).toFixed(1), 'MB');
  for (const e of entries) {
    const r = await fetch(REPO + '/' + e.filename, { signal: AbortSignal.timeout(600000) });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + e.name);
    const buf = Buffer.from(await r.arrayBuffer());
    if (e.sha256 && crypto.createHash('sha256').update(buf).digest('hex') !== e.sha256) {
      throw new Error('SHA256 nao confere: ' + e.name);
    }
    const members = tp.parseAr(buf);
    const dataName = Object.keys(members).find((n) => n.startsWith('data.tar'));
    if (!dataName) throw new Error('.deb sem data.tar: ' + e.name);
    const staging = path.join(work, 'staging');
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    const dfile = path.join(work, dataName);
    fs.writeFileSync(dfile, members[dataName]);
    execFileSync('tar', ['--no-same-owner', '-xf', dfile, '-C', staging]);
    const usr = path.join(staging, 'data/data/com.termux/files/usr');
    if (!fs.existsSync(usr)) throw new Error('layout inesperado: ' + e.name);
    execFileSync('cp', ['-dR', '--preserve=mode,timestamps', usr + '/.', prefix + '/']);
    console.log(' ', e.name, e.version);
  }
  // RUNPATH Termux -> $ORIGIN/.../lib em todos os ELF
  let patched = 0;
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && tp.patchRunpath(p, prefix)) patched++;
    }
  })(prefix);
  console.log('RUNPATH corrigido em', patched, 'arquivos');
  for (const bin of ['bin/node', 'bin/bash', 'bin/git', 'bin/python3', 'bin/sh',
                     'lib/node_modules/npm/bin/npm-cli.js',
                     'lib/node_modules/npm/bin/npx-cli.js']) {
    if (!fs.existsSync(path.join(prefix, bin))) throw new Error('faltou ' + bin);
  }
  const out = path.join(appDir, 'assets', 'bootstrap-' + arch + '.tar.gz');
  execFileSync('tar', ['-czf', out, '-C', prefix, '.']);
  console.log('OK', out, (fs.statSync(out).size / 1048576).toFixed(1), 'MB');
  fs.writeFileSync(path.join(work, 'packages.txt'),
    entries.map((e) => e.name + ' ' + e.version).join('\n') + '\n');
  console.log('lista:', path.join(work, 'packages.txt'));
}
main().then(() => fs.rmSync(work, { recursive: true, force: true }))
  .catch((e) => { fs.rmSync(work, { recursive: true, force: true }); console.error('Erro:', e.message); process.exit(1); });
