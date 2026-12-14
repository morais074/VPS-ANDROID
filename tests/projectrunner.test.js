// Start de projeto nunca derruba o painel (regressão 2026-12-12:
// spawn('npm') com shebang do Termux -> ENOENT sem handler -> backend offline).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { createProjectRunner } = require('../services/projectrunner');

let pass = 0;
const ok = (name, cond) => { assert(cond, name); pass++; console.log('PASS', name); };

const keepAlive=setInterval(()=>{},1000);
(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-runner-'));
  const PROJECTS_DIR = path.join(root, 'projects');
  const LOGS_DIR = path.join(root, 'logs');
  const VPS_DIR = path.join(root, '.vps');
  fs.mkdirSync(PROJECTS_DIR, { recursive: true });
  const runner = createProjectRunner({ PROJECTS_DIR, LOGS_DIR, VPS_DIR });

  // 1) Projeto que morre na largada: erro honesto, processo pai vivo.
  const bad = path.join(PROJECTS_DIR, 'quebra');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, 'package.json'),
    JSON.stringify({ name: 'quebra', scripts: { start: 'node server.js' } }));
  fs.writeFileSync(path.join(bad, 'server.js'),
    "console.error('Error: Cannot find module express');process.exit(1);\n");
  const r1 = await runner.start('quebra');
  ok('projeto que quebra retorna erro', !!r1.error);
  ok('erro cita o motivo do log', /express/.test(r1.error));
  ok('estado fica erro', runner.readState('quebra').phase === 'erro');
  ok('pai continua vivo', true);

  // 2) Comando inexistente (ENOENT): handler segura, pai vivo.
  const ghost = path.join(PROJECTS_DIR, 'fantasma');
  fs.mkdirSync(ghost);
  fs.writeFileSync(path.join(ghost, 'start.sh'), '#!/bin/sh\nexec /nao/existe/binario\n');
  const r2 = await runner.start('fantasma');
  ok('start.sh quebrado retorna erro sem derrubar', !!r2.error);

  // 3) Projeto bom sobe e fica online na porta alocada.
  const good = path.join(PROJECTS_DIR, 'bom');
  fs.mkdirSync(good);
  fs.writeFileSync(path.join(good, 'package.json'),
    JSON.stringify({ name: 'bom', scripts: { start: 'node server.js' } }));
  fs.writeFileSync(path.join(good, 'server.js'),
    "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT);\n");
  const r3 = await runner.start('bom');
  ok('projeto bom online', r3.ok && r3.phase === 'online' && r3.port >= 3000);
  const body = await (await fetch('http://127.0.0.1:' + r3.port + '/')).text();
  ok('projeto responde HTTP', body === 'ok');
  runner.cancel('bom');
  try { process.kill(-r3.pid, 'SIGKILL'); } catch (e) { try { process.kill(r3.pid, 'SIGKILL'); } catch (e2) {} }

  // 4) Sem node_modules + dependências: plano instala antes de ligar;
  //    com build e sem dist: compila também.
  const fab = path.join(PROJECTS_DIR, 'fabrica-sim');
  fs.mkdirSync(fab);
  fs.writeFileSync(path.join(fab, 'package.json'), JSON.stringify({
    name: 'fabrica-sim', scripts: { start: 'node server.ts', build: 'vite build' },
    dependencies: { express: '^4.0.0' },
  }));
  const plan = runner.plan(fab);
  ok('plano instala dependências', plan.steps[0].phase === 'instalando');
  ok('plano compila sem dist', plan.steps[1].phase === 'compilando');
  ok('npm roda via node+npm-cli (sem shebang)',
    plan.steps[0].cmd === process.execPath && /npm-cli\.js$/.test(plan.steps[0].args[0]));

  // 5) Clone incompleto (1 MB, sem nada que ligue): detectado sozinho,
  //    mensagem curta com Reparar, sem erro técnico.
  const inc = path.join(PROJECTS_DIR, 'FABRICS');
  fs.mkdirSync(path.join(inc, '.git'), { recursive: true });
  fs.writeFileSync(path.join(inc, 'README.md'), 'clone cortado\n');
  const infoInc = runner.inspect(inc);
  ok('incompleto detectado', infoInc.incomplete === true && !infoInc.root);
  const planInc = runner.plan(inc);
  ok('plano incompleto pede Reparar', planInc.incomplete === true && /Reparar/.test(planInc.error));
  const rInc = await runner.start('FABRICS');
  ok('start incompleto erro curto', /incompleto/i.test(rInc.error) && rInc.error.length < 80);

  // 6) Raiz aninhada (pasta dentro da pasta): acha e liga de lá.
  const nest = path.join(PROJECTS_DIR, 'aninhado');
  const nestRoot = path.join(nest, 'Fabrica-de-videos');
  fs.mkdirSync(nestRoot, { recursive: true });
  fs.writeFileSync(path.join(nestRoot, 'package.json'),
    JSON.stringify({ name: 'fab', scripts: { start: 'node server-app.js' } }));
  fs.writeFileSync(path.join(nestRoot, 'server-app.js'),
    "require('http').createServer((q,s)=>s.end('nested-ok')).listen(process.env.PORT);\n");
  const infoNest = runner.inspect(nest);
  ok('aninhado detectado', infoNest.incomplete === false && infoNest.nested === 'Fabrica-de-videos');
  const planNest = runner.plan(nest);
  ok('plano aninhado usa raiz interna', planNest.root === nestRoot && !planNest.error);
  const rNest = await runner.start('aninhado');
  ok('aninhado online', rNest.ok && rNest.phase === 'online');
  const bodyNest = await (await fetch('http://127.0.0.1:' + rNest.port + '/')).text();
  ok('aninhado responde HTTP', bodyNest === 'nested-ok');
  runner.cancel('aninhado');
  try { process.kill(-rNest.pid, 'SIGKILL'); } catch (e) { try { process.kill(rNest.pid, 'SIGKILL'); } catch (e2) {} }

  // 7) npm NUNCA pelado: ou node + npm-cli.js do prefixo, ou erro curto.
  const npm = runner.npmCmd(['install']);
  ok('npm via node+npm-cli ou erro curto',
    npm.error ? /npm/.test(npm.error)
      : (npm.cmd === process.execPath && /npm-cli\.js$/.test(npm.args[0]) && npm.cmd !== 'npm'));

  clearInterval(keepAlive);console.log('\nprojectrunner: ' + pass + ' PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
