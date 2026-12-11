#!/usr/bin/env node
// scripts/portability.js — CLI de portabilidade da VPS (mudar de provedor).
//
//   node scripts/portability.js export [arquivo.tar.gz] [--include-secrets]
//   node scripts/portability.js verify <arquivo.tar.gz>
//   node scripts/portability.js import <arquivo.tar.gz> --yes
//   node scripts/portability.js backup-auto
//   node scripts/portability.js config [chave=valor ...]
//
// Senha do pacote (segredos criptografados): variável VPS_PACKAGE_PASSPHRASE.
// Nunca passe a senha como argumento (fica no histórico do terminal).
const fs = require('fs');
const path = require('path');
const portability = require('../services/portability');

const ROOT = path.resolve(__dirname, '..');

function usage() {
  console.log([
    'Portabilidade da VPS — baixar tudo e subir em outro provedor, sem perder nada.',
    '',
    '  vps export [arquivo.tar.gz] [--include-secrets]   gera UM pacote com todos os dados',
    '  vps verify <arquivo.tar.gz>                       confere o pacote (checksums) sem importar',
    '  vps import <arquivo.tar.gz> --yes                 importa (verifica, faz backup antes, troca tudo)',
    '  vps backup-auto                                   roda o backup automático agora (com rotação)',
    '  vps backup-config [enabled=true intervalHours=24 keep=7 dir=data/backups/auto]',
    '',
    'Segredos: por padrão NÃO entram no pacote. Com --include-secrets eles entram',
    'criptografados; defina a senha em VPS_PACKAGE_PASSPHRASE (mín. 8 caracteres).',
    'Para importar pacote com segredos, defina a mesma variável.',
  ].join('\n'));
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const passphrase = process.env.VPS_PACKAGE_PASSPHRASE || '';

  if (cmd === 'export') {
    const includeSecrets = args.includes('--include-secrets');
    const destArg = args.find((a) => !a.startsWith('--'));
    let destDir = path.join(ROOT, 'data', 'exports');
    let name;
    if (destArg) {
      const abs = path.resolve(destArg);
      destDir = path.dirname(abs);
      name = path.basename(abs);
      if (!name.endsWith('.tar.gz')) name += '.tar.gz';
    }
    const r = await portability.exportPackage(ROOT, { destDir, name, includeSecrets, passphrase });
    console.log('Pacote criado: ' + r.path);
    console.log('Tamanho: ' + r.sizeMB + ' MB · Arquivos: ' + r.counts.files +
      ' · Projetos: ' + r.counts.projects +
      (r.counts.users != null ? ' · Usuários do painel: ' + r.counts.users : ''));
    console.log(r.secretsIncluded
      ? 'Segredos: incluídos CRIPTOGRAFADOS (guarde a senha — sem ela não importa).'
      : 'Segredos: NÃO incluídos (' + r.secretPaths.length + ' arquivo(s) de segredo ficaram de fora).');
    console.log('Confira com: vps verify "' + r.path + '"');
    return;
  }

  if (cmd === 'verify') {
    const file = args.find((a) => !a.startsWith('--'));
    if (!file) { usage(); process.exitCode = 2; return; }
    const v = await portability.verifyPackage(path.resolve(file), { passphrase });
    try {
      const m = v.manifest;
      console.log('Pacote ÍNTEGRO: todos os checksums conferem.');
      console.log('Criado em: ' + m.createdAt + ' · Origem: ' + (m.hostname || '?') + ' (' + (m.platform || '?') + ')');
      console.log('Arquivos: ' + m.counts.files + ' · Projetos: ' + m.counts.projects +
        (m.counts.users != null ? ' · Usuários: ' + m.counts.users : '') +
        ' · Dados: ' + Math.round((m.counts.bytes / (1024 * 1024)) * 100) / 100 + ' MB');
      console.log('Projetos: ' + ((m.projects || []).join(', ') || '(nenhum)'));
      console.log(m.secrets && m.secrets.included
        ? 'Segredos: incluídos criptografados (senha conferida).'
        : 'Segredos: não incluídos — no destino, os existentes são preservados.');
    } finally {
      try { fs.rmSync(v.staging, { recursive: true, force: true }); } catch (e) {}
    }
    return;
  }

  if (cmd === 'import') {
    const file = args.find((a) => !a.startsWith('--'));
    if (!file) { usage(); process.exitCode = 2; return; }
    if (!args.includes('--yes')) {
      console.error('Importar SUBSTITUI os dados atuais (data/, projects/, .vps/) pelos do pacote.');
      console.error('Um backup automático do estado atual é criado antes, em data/backups/.');
      console.error('Se tem certeza, rode de novo com --yes (e pare a VPS antes: vps stop).');
      process.exitCode = 2;
      return;
    }
    const r = await portability.importPackage(ROOT, path.resolve(file), { passphrase });
    console.log('Importação concluída e verificada por checksum.');
    console.log('Arquivos: ' + r.counts.files + ' · Projetos: ' + (r.projects.join(', ') || '(nenhum)'));
    if (r.preImportBackup) console.log('Backup do estado anterior: data/backups/' + r.preImportBackup);
    console.log('Agora ligue a VPS: vps start');
    return;
  }

  if (cmd === 'backup-auto') {
    const r = await portability.runAutoBackup(ROOT);
    console.log('Backup automático criado: ' + path.join(r.dir, r.file) + ' (' + r.sizeMB + ' MB)');
    if (r.rotatedOut.length) console.log('Rotação apagou os antigos: ' + r.rotatedOut.join(', '));
    console.log('Mantendo os ' + r.keep + ' mais recentes nessa pasta.');
    return;
  }

  if (cmd === 'config' || cmd === 'backup-config') {
    const patch = {};
    for (const a of args) {
      const eq = a.indexOf('=');
      if (eq < 0) continue;
      const k = a.slice(0, eq);
      const v = a.slice(eq + 1);
      if (k === 'enabled') patch.enabled = v !== 'false' && v !== '0';
      else if (k === 'intervalHours') patch.intervalHours = Number(v);
      else if (k === 'keep') patch.keep = Number(v);
      else if (k === 'dir') patch.dir = v;
    }
    const auto = Object.keys(patch).length
      ? portability.writeAutoConfig(ROOT, patch)
      : portability.readAutoConfig(ROOT);
    console.log('Backup automático: ' + (auto.enabled ? 'ligado' : 'desligado') +
      ' · a cada ' + auto.intervalHours + 'h · manter ' + auto.keep +
      ' · pasta: ' + portability.resolveAutoDir(ROOT, auto));
    console.log('Último: ' + (auto.lastRunAt || 'nunca') + (auto.lastFile ? ' (' + auto.lastFile + ')' : '') +
      (auto.lastError ? ' · último erro: ' + auto.lastError : ''));
    return;
  }

  usage();
  if (cmd) process.exitCode = 2;
}

main().catch((e) => {
  console.error('Erro: ' + e.message);
  process.exitCode = 1;
});
