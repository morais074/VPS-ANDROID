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

  // 8) Vite Permission denied: .bin sem +x e shebang /usr/bin/env
  //    (inexistente no Android) é reparado pro node real e executa.
  const viteProj = path.join(PROJECTS_DIR, 'vite-sim');
  const viteBin = path.join(viteProj, 'node_modules', 'vite', 'bin');
  fs.mkdirSync(path.join(viteProj, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(viteBin, { recursive: true });
  fs.writeFileSync(path.join(viteBin, 'vite.js'),
    "#!/usr/bin/env node\nconsole.log('vite-ok');\n", { mode: 0o644 });
  fs.symlinkSync(path.join('..', 'vite', 'bin', 'vite.js'),
    path.join(viteProj, 'node_modules', '.bin', 'vite'));
  const fixed = runner.fixBins(viteProj);
  ok('fixBins reparou shebang do vite', fixed >= 1 &&
    fs.readFileSync(path.join(viteBin, 'vite.js'), 'utf8').startsWith('#!' + process.execPath));
  ok('vite.js executável depois do reparo',
    (fs.statSync(path.join(viteBin, 'vite.js')).mode & 0o111) !== 0);
  const viteOut = require('child_process').execFileSync(
    path.join(viteProj, 'node_modules', '.bin', 'vite'), [], { encoding: 'utf8' });
  ok('.bin/vite executa direto', /vite-ok/.test(viteOut));

  // 9) % real do git e marcos do build.
  const gp = runner.parseGitProgress('Receiving objects:  40% (400/1000), 2.00 MiB');
  ok('git receiving % + contagem', gp.percent === 30 && /400 de 1000/.test(gp.detail));
  const gd = runner.parseGitProgress('Resolving deltas: 100% (50/50)');
  ok('git deltas fecha 90', gd.percent === 90);
  ok('build módulos transformados sem % inventada', runner.parseBuildLine('✓ 1234 modules transformed.').percent === null && runner.parseBuildLine('✓ 1234 modules transformed.').detail.includes('1234'));
  ok('build built in 100', runner.parseBuildLine('✓ built in 3.21s').percent === 100);

  // 10) node_modules existe mas faltam dependências: plano reinstala.
  const partial = path.join(PROJECTS_DIR, 'parcial');
  fs.mkdirSync(path.join(partial, 'node_modules', 'express'), { recursive: true });
  fs.writeFileSync(path.join(partial, 'node_modules', 'express', 'package.json'), '{}');
  fs.writeFileSync(path.join(partial, 'package.json'), JSON.stringify({
    name: 'parcial', scripts: { start: 'node server.js' },
    dependencies: { express: '^4', vite: '^5' } }));
  fs.writeFileSync(path.join(partial, 'server.js'), 'setInterval(()=>{},1000);\n');
  ok('instalação parcial reinstala', runner.plan(partial).steps[0].phase === 'instalando');

  // 11) Pipeline compilando grava % real no estado (marcos da saída).
  const builder = path.join(PROJECTS_DIR, 'compila');
  fs.mkdirSync(builder);
  fs.writeFileSync(path.join(builder, 'package.json'), JSON.stringify({
    name: 'compila', scripts: { start: 'node server.js', build: 'node build.js' } }));
  fs.writeFileSync(path.join(builder, 'build.js'),
    "console.log('transforming...');" +
    "setTimeout(()=>console.log('✓ 321 modules transformed.'),700);" +
    "setTimeout(()=>{require('fs').mkdirSync('dist',{recursive:true});" +
    "console.log('✓ built in 1.40s')},1400);\n");
  fs.writeFileSync(path.join(builder, 'server.js'),
    "require('http').createServer((q,s)=>s.end('built-ok')).listen(process.env.PORT);\n");
  const rBuild = await runner.start('compila');
  ok('start compila em background', rBuild.ok && rBuild.phase === 'compilando');
  const seen = [];
  for (let i = 0; i < 40; i++) {
    const st = runner.readState('compila') || {};
    if (st.progress) {
      seen.push(st.phase + ':' + st.progress.percent + ':' + (st.progress.detail || ''));
    }
    if (st.phase === 'online') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  ok('progresso compilando com detalhe medido, sem % inventada',
    seen.some((x) => x.startsWith('compilando:null:') && /321 módulos/.test(x)));
  const stFinal = runner.readState('compila');
  ok('online com progresso 100', stFinal.phase === 'online' && stFinal.progress.percent === 100);
  runner.cancel('compila');
  try { process.kill(-stFinal.pid, 'SIGKILL'); } catch (e) { try { process.kill(stFinal.pid, 'SIGKILL'); } catch (e2) {} }

  // 12) lightningcss/oxide sem binário android-arm (Redmi 32-bit):
  //     detecção aponta WASM; shim aponta pro pacote WASM; dist válido
  //     pula o build, dist vazio não.
  const tw = path.join(PROJECTS_DIR, 'tailwind-sim');
  fs.mkdirSync(path.join(tw, 'node_modules', 'lightningcss', 'node'), { recursive: true });
  fs.mkdirSync(path.join(tw, 'node_modules', '@tailwindcss', 'oxide'), { recursive: true });
  fs.writeFileSync(path.join(tw, 'node_modules', 'lightningcss', 'package.json'),
    JSON.stringify({ name: 'lightningcss', version: '1.33.0' }));
  fs.writeFileSync(path.join(tw, 'node_modules', 'lightningcss', 'node', 'index.js'),
    "require('../lightningcss.android-arm.node');\n");
  fs.writeFileSync(path.join(tw, 'node_modules', '@tailwindcss', 'oxide', 'package.json'),
    JSON.stringify({ name: '@tailwindcss/oxide', version: '4.3.5' }));
  const needsArm = runner.nativeNeeds(tw, 'android', 'arm');
  ok('android-arm sem nativo detectado', needsArm.any && needsArm.nativeOk === false &&
    needsArm.lightning.version === '1.33.0' && needsArm.oxide.version === '4.3.5');
  const needsArm64 = runner.nativeNeeds(tw, 'android', 'arm64');
  ok('android-arm64 tem pacote nativo', needsArm64.any && needsArm64.nativeOk === true);
  ok('shim WASM aplicado com backup', runner.applyLightningWasmShim(tw) &&
    /lightningcss-wasm/.test(fs.readFileSync(
      path.join(tw, 'node_modules', 'lightningcss', 'node', 'index.js'), 'utf8')) &&
    fs.existsSync(path.join(tw, 'node_modules', 'lightningcss', 'node', 'index.js.orig')));
  fs.mkdirSync(path.join(tw, 'node_modules', 'lightningcss-wasm'), { recursive: true });
  fs.mkdirSync(path.join(tw, 'node_modules', '@tailwindcss', 'oxide-wasm32-wasi'), { recursive: true });
  ok('com WASM instalado não falta nada', runner.nativeNeeds(tw, 'android', 'arm').any === false);
  fs.writeFileSync(path.join(tw, 'package.json'), JSON.stringify({
    name: 'tailwind-sim', scripts: { start: 'node server.js', build: 'vite build' } }));
  fs.writeFileSync(path.join(tw, 'server.js'), 'setInterval(()=>{},1000);\n');
  fs.mkdirSync(path.join(tw, 'dist'), { recursive: true });
  ok('dist vazio compila', runner.plan(tw).steps.some((s) => s.phase === 'compilando'));
  fs.writeFileSync(path.join(tw, 'dist', 'index.html'), '<html>ok</html>');
  ok('dist válido pula build', !runner.plan(tw).steps.some((s) => s.phase === 'compilando'));

  // 13) dist cortado (asset referenciado nao veio) compila; esbuild/
  //     rollup sem pacote da plataforma entram no preparo nativo.
  fs.writeFileSync(path.join(tw, 'dist', 'index.html'),
    '<html><script src="/assets/app-abc.js"></script></html>');
  ok('dist sem asset compila', runner.plan(tw).steps.some((x) => x.phase === 'compilando'));
  fs.mkdirSync(path.join(tw, 'dist', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(tw, 'dist', 'assets', 'app-abc.js'), 'console.log(1)');
  ok('dist com asset pula build', !runner.plan(tw).steps.some((x) => x.phase === 'compilando'));
  fs.mkdirSync(path.join(tw, 'node_modules', 'esbuild'), { recursive: true });
  fs.mkdirSync(path.join(tw, 'node_modules', 'rollup'), { recursive: true });
  fs.writeFileSync(path.join(tw, 'node_modules', 'esbuild', 'package.json'),
    JSON.stringify({ name: 'esbuild', version: '0.25.0' }));
  fs.writeFileSync(path.join(tw, 'node_modules', 'rollup', 'package.json'),
    JSON.stringify({ name: 'rollup', version: '4.40.0' }));
  const needsExtra = runner.nativeNeeds(tw, 'android', 'arm');
  ok('esbuild/rollup android-arm detectados', needsExtra.extra.includes('@esbuild/android-arm@0.25.0') &&
    needsExtra.extra.includes('@rollup/rollup-android-arm-eabi@4.40.0'));

  // 14) Build que morre em pipe fechado tenta de novo leve e liga
  //     (foto 2026-12-14 23:10, esbuild Go no Redmi).
  const pipeProj = path.join(PROJECTS_DIR, 'pipe-sim');
  fs.mkdirSync(pipeProj);
  fs.writeFileSync(path.join(pipeProj, 'package.json'), JSON.stringify({
    name: 'pipe-sim', scripts: { start: 'node server.js', build: 'vite build' } }));
  fs.writeFileSync(path.join(pipeProj, 'server.js'),
    "require('http').createServer((q,s)=>s.end('pipe-ok')).listen(process.env.PORT);\n");
  // npm real nao entra: simula via build script trocado apos o plan?
  // plan usa npm run build; o script vite nao existe -> erro generico.
  // Em vez disso prova o retry pelo log: projeto com build node que
  // falha pipe na 1a vez e passa na 2a (marcador em arquivo).
  fs.writeFileSync(path.join(pipeProj, 'package.json'), JSON.stringify({
    name: 'pipe-sim', scripts: { start: 'node server.js', build: 'node build.js && vite build' } }));
  fs.writeFileSync(path.join(pipeProj, 'build.js'),
    "const fs=require('fs');" +
    "if(!fs.existsSync('.tentou')){fs.writeFileSync('.tentou','1');" +
    "console.error('fatal error: too many writes on closed pipe');process.exit(1);}" +
    "console.log('segunda tentativa ok');\n");
  fs.mkdirSync(path.join(pipeProj, 'node_modules', '.bin'), { recursive: true });
  const viteStub = path.join(pipeProj, 'node_modules', '.bin', 'vite');
  fs.writeFileSync(viteStub, '#!/usr/bin/env node\nconsole.log("built in 0.10s");\n');
  fs.chmodSync(viteStub, 0o755);
  await runner.start('pipe-sim');
  let stPipe = null;
  for (let i = 0; i < 60; i++) {
    stPipe = runner.readState('pipe-sim') || {};
    if (stPipe.phase === 'online' || stPipe.phase === 'erro') break;
    await new Promise((r) => setTimeout(r, 250));
  }
  ok('retry leve apos closed pipe liga', stPipe.phase === 'online');
  runner.cancel('pipe-sim');
  try { process.kill(-stPipe.pid, 'SIGKILL'); } catch (e) { try { process.kill(stPipe.pid, 'SIGKILL'); } catch (e2) {} }

  // 15) Prebuilt (dist válido): só produção, sem build, start direto
  //     no server-app.js (start via tsx é devDependency).
  const pre = path.join(PROJECTS_DIR, 'prebuilt');
  fs.mkdirSync(path.join(pre, 'dist', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(pre, 'package.json'), JSON.stringify({
    name: 'prebuilt',
    scripts: { start: 'node server.ts', build: 'vite build' },
    dependencies: { express: '^4.0.0' },
    devDependencies: { vite: '^5.0.0', tsx: '^4.0.0' } }));
  fs.writeFileSync(path.join(pre, 'server-app.js'), 'setInterval(()=>{},1000);\n');
  fs.writeFileSync(path.join(pre, 'dist', 'index.html'),
    '<html><script src="/assets/app-abc.js"></script></html>');
  fs.writeFileSync(path.join(pre, 'dist', 'assets', 'app-abc.js'), 'console.log(1)');
  const prePlan = runner.plan(pre);
  ok('prebuilt pula build', !prePlan.steps.some((s) => s.phase === 'compilando'));
  ok('prebuilt instala só produção', prePlan.steps.length === 1 &&
    prePlan.steps[0].args.includes('--omit=dev'));
  ok('prebuilt liga direto server-app.js',
    prePlan.start.args[0] === 'server-app.js');
  // devDeps ausentes não forçam install quando produção já está lá
  fs.mkdirSync(path.join(pre, 'node_modules', 'express'), { recursive: true });
  fs.writeFileSync(path.join(pre, 'node_modules', 'express', 'package.json'), '{}');
  ok('prebuilt sem devDeps não instala', runner.plan(pre).steps.length === 0);

  // 16) Erro limpo e completo: ANSI fora, motivo junto (foto 23:35).
  runner.appendLog('prebuilt',
    '\x1b[31merror during build:\x1b[39m\nCannot find module lightningcss.android-arm.node\n');
  const cleanErr = runner.lastErrorLine('prebuilt');
  ok('erro sem ANSI', !/\x1b|\[31m/.test(cleanErr));
  ok('erro completo com motivo', /error during build/.test(cleanErr) &&
    /lightningcss\.android-arm/.test(cleanErr));

  // 17) Clone antigo sem dist: needsBuild (servidor baixa versao pronta
  //     em vez de compilar); com dist: prebuilt, needsBuild falso.
  ok('sem dist needsBuild', runner.plan(fab).needsBuild === true);
  ok('com dist prebuilt sem build', runner.plan(pre).prebuilt === true &&
    runner.plan(pre).needsBuild === false);

  clearInterval(keepAlive);console.log('\nprojectrunner: ' + pass + ' PASS');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
