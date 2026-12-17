// Otimizador Android da VPS: limpa cache/lixo/temp e aplica ajustes ADB
// seguros (sem root, sem apagar dados de apps). Se não houver aparelho
// ADB conectado, devolve erro honesto — nunca finge que otimizou.
'use strict';
const { execFile } = require('child_process');
const fs = require('fs'); const path = require('path');
// Comandos ADB seguros e reversíveis.
const ADB_COMMANDS = [
  ['shell','pm','trim-caches','999999999999'],                 // limpa cache de todos os apps
  ['shell','cmd','package','bg-dexopt-job'],                    // recompila apps em segundo plano
  ['shell','settings','put','global','window_animation_scale','0.5'],
  ['shell','settings','put','global','transition_animation_scale','0.5'],
  ['shell','settings','put','global','animator_duration_scale','0.5'],
  ['shell','settings','put','global','stay_on_while_plugged_in','0'],
  ['shell','rm','-rf','/data/local/tmp/*'],                     // temporários do sistema
  ['shell','cmd','activity','idle-maintenance'],                // manutenção ociosa (fstrim/dexopt)
];
function run(cmd, args, timeout=60000){
  return new Promise((resolve)=>execFile(cmd,args,{timeout},(err,stdout,stderr)=>
    resolve({ ok:!err, out:String(stdout||'').trim().slice(0,500), err:String(stderr||(err&&err.message)||'').trim().slice(0,300) })));
}
function dirSize(dir){ let s=0; try{ for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  const p=path.join(dir,e.name); s += e.isDirectory()?dirSize(p):fs.statSync(p).size; } }catch(e){} return s; }
// Limpeza local da própria VPS: logs antigos e temporários dela.
function cleanLocal(root){
  let freed=0; const removed=[];
  for (const sub of ['logs','data/tmp','.cache']){
    const dir=path.join(root,sub); if(!fs.existsSync(dir)) continue;
    for(const e of fs.readdirSync(dir,{withFileTypes:true})){
      const p=path.join(dir,e.name);
      try{ const st=fs.statSync(p);
        if (Date.now()-st.mtimeMs > 7*24*3600*1000){ freed+= e.isDirectory()?dirSize(p):st.size;
          fs.rmSync(p,{recursive:true,force:true}); removed.push(sub+'/'+e.name); }
      }catch(err){}
    }
  }
  return { freedBytes:freed, removed:removed.slice(0,50) };
}
async function optimize(root){
  const local = cleanLocal(root);
  const devices = await run('adb',['devices'],15000);
  const hasDevice = devices.ok && /\tdevice\b/.test(devices.out);
  if (!hasDevice) return { ok:false, local,
    error:'Nenhum aparelho ADB conectado. Conecte o tablet/celular (depuração USB ou ADB Wi-Fi) e toque de novo. A limpeza local da VPS já foi feita.',
    adb: devices.err || devices.out };
  const steps=[];
  for (const args of ADB_COMMANDS){ const r=await run('adb',args); steps.push({ cmd:'adb '+args.join(' '), ok:r.ok, err:r.ok?undefined:r.err }); }
  return { ok: steps.every(s=>s.ok), local, steps };
}
module.exports = { ADB_COMMANDS, cleanLocal, optimize };
