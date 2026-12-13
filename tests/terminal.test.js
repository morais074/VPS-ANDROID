// tests/terminal.test.js — Termux dentro do app: shell certo (nunca
// /bin/sh do Android), pkg automático, comandos reais rodando.
const fs = require('fs');
const os = require('os');
const path = require('path');
const t = require('../services/terminal');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; } else { fail++; console.log('FAIL', name); } }

(async () => {
  // Ambiente simulado do APK: prefixo com bash/pkg próprios, sem /bin/sh
  // utilizável pelo caminho antigo.
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-prefix-'));
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.symlinkSync('/bin/bash', path.join(prefix, 'bin', 'bash'));
  fs.writeFileSync(path.join(prefix, 'bin', 'pkg'),
    '#!/bin/bash\necho "pkg chamado: $@"\n', { mode: 0o755 });
  const env = { PREFIX: prefix, PATH: '/system/bin', HOME: prefix, SHELL: '/bin/sh-inexistente' };

  ok('shell resolve p/ bash do prefixo', t.resolveShell(env) === path.join(prefix, 'bin', 'bash'));
  const e2 = t.termuxEnv(env);
  ok('PATH inclui prefix/bin primeiro', e2.PATH.startsWith(path.join(prefix, 'bin')));
  ok('SHELL corrigido', e2.SHELL === path.join(prefix, 'bin', 'bash'));

  ok('pkg install ganha -y', t.automateCommand('pkg install ffmpeg') === 'pkg install -y ffmpeg');
  ok('pkg install -y não duplica', t.automateCommand('pkg install -y ffmpeg') === 'pkg install -y ffmpeg');
  ok('pkg upgrade ganha -y', t.automateCommand('pkg upgrade') === 'pkg upgrade -y');
  ok('apt install ganha -y', t.automateCommand('apt install curl') === 'apt install -y curl');
  ok('comando comum intacto', t.automateCommand('ls -la') === 'ls -la');
  ok('após && também', t.automateCommand('pkg update && pkg install git').includes('pkg install -y git'));

  let r = await t.run('pwd; echo oi', { env, cwd: prefix });
  ok('pwd roda (era EACCES)', r.code === 0 && r.output.includes(prefix) && r.output.includes('oi'));
  r = await t.run('pkg install ffmpeg', { env, cwd: prefix });
  ok('pkg roda sozinho com -y', r.code === 0 && r.output.includes('pkg chamado: install -y ffmpeg'));
  r = await t.run('echo $PREFIX', { env, cwd: prefix });
  ok('PREFIX no ambiente', r.output.trim() === prefix);

  ok('sudo sai fora (nao existe no Termux)', t.automateCommand('sudo pkg install ffmpeg') === 'pkg install -y ffmpeg');
  ok('pkg uninstall ganha -y', t.automateCommand('pkg uninstall wget') === 'pkg uninstall -y wget');
  ok('LD_LIBRARY_PATH do prefixo', e2.LD_LIBRARY_PATH.startsWith(path.join(prefix, 'lib')));
  ok('pip sem trava', e2.PIP_BREAK_SYSTEM_PACKAGES === '1');
  const matrix = t.commandMatrix(env);
  ok('matriz cobre comandos pedidos', ['bash','git','node','npm','python3','pip','curl','wget','ssh','tar','unzip','zip','ffmpeg','pkg','apt']
    .every((n) => matrix.some((m) => m.name === n)));
  ok('matriz acha bash do prefixo', matrix.find((m) => m.name === 'bash').ok);
  ok('matriz honesta no que falta', matrix.find((m) => m.name === 'ffmpeg').ok === false);
  r = await t.run('read x; echo fim', { env, cwd: prefix, timeout: 5000 });
  ok('stdin fechado nao trava', r.code === 0 && r.output.includes('fim'));

  console.log(pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})();
