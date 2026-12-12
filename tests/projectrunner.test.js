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

  clearInterval(keepAlive);console.log('\nprojectrunner: ' + pass + ' PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
