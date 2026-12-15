// services/sysinfo.js — RAM e armazenamento REAIS do aparelho, separados.
//
// RAM != armazenamento: nunca somar, nunca trocar o rótulo.
//   RAM (memória): /proc/meminfo do Android/Linux.
//     totalMB     = MemTotal
//     freeMB      = MemFree       (livre de verdade, sem cache — costuma ser
//                                  pequeno no Android, isso é normal)
//     availableMB = MemAvailable  (o que dá pra usar sem matar app: livre +
//                                  cache liberável; é o "livre" útil)
//     usedMB      = total - available
//     percent     = used / total * 100
//   Armazenamento (disco): statfs da partição de dados (onde o app mora:
//   filesDir/vps no APK, $HOME no Termux — mesma partição userdata que
//   /storage/emulated/0). Num aparelho "32 GB", o total daqui é o da
//   partição de dados (menor que 32: sistema e outras partições ocupam o
//   resto) — é o espaço real onde arquivos podem viver, igual ao que o
//   Android mostra como utilizável.
//     totalMB = blocks * frsize
//     freeMB  = bavail * frsize   (livre utilizável por usuário comum)
//     usedMB  = total - free      (blocos reservados contam como usados:
//                                  o usuário não consegue usá-los)
//     percent = used / total * 100
//     path    = caminho medido (prova de qual partição foi lida)
//
// Todas as unidades são MiB (1024*1024 bytes), campo *MB. GB exibido no
// painel = MB/1024 (GiB), consistente em todo lugar.
// Fallbacks honestos, com campo `source` dizendo de onde veio:
//   RAM sem /proc/meminfo -> os.totalmem()/os.freemem() (freemem do Node no
//   Linux/Android aproxima MemAvailable, NÃO MemFree: por isso freeMB e
//   availableMB saem iguais nesse caminho, nunca fingindo precisão).
//   Disco sem statfsSync -> `df -kP` (execFile, array de args, sem shell).
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const MB = 1024 * 1024;
function round2(n) { return Math.round(n * 100) / 100; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

// ---- RAM ----
function parseMeminfo(txt) {
  if (typeof txt !== 'string') return null;
  const get = (key) => {
    const m = txt.match(new RegExp('^' + key + ':\\s+(\\d+)\\s*kB', 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = get('MemTotal');
  if (!total || total <= 0) return null;
  let available = get('MemAvailable');
  let free = get('MemFree');
  if (available == null) {
    // Kernel antigo sem MemAvailable: estima como o kernel faria.
    available = (free || 0) + (get('Buffers') || 0) + (get('Cached') || 0);
  }
  if (free == null) free = available;
  available = clamp(available, 0, total);
  free = clamp(free, 0, total);
  const used = total - available;
  return {
    totalMB: round2(total / MB),
    freeMB: round2(free / MB),
    availableMB: round2(available / MB),
    usedMB: round2(used / MB),
    percent: round2((used / total) * 100),
    source: 'proc-meminfo',
  };
}

function memoryInfo(deps) {
  const d = deps || {};
  const readFile = d.readFileSync || fs.readFileSync;
  try {
    const parsed = parseMeminfo(readFile('/proc/meminfo', 'utf8'));
    if (parsed) return parsed;
  } catch (e) {}
  const total = (d.totalmem || os.totalmem)();
  const avail = clamp((d.freemem || os.freemem)(), 0, total || 0);
  const used = Math.max(0, total - avail);
  return {
    totalMB: round2(total / MB),
    freeMB: round2(avail / MB), // sem /proc não dá pra separar MemFree
    availableMB: round2(avail / MB),
    usedMB: round2(used / MB),
    percent: total ? round2((used / total) * 100) : 0,
    source: 'os',
  };
}

// ---- Armazenamento ----
function parseStatfs(s, targetPath) {
  if (!s) return null;
  // blocks/bfree/bavail são contados em frsize (statvfs); bsize pode diferir.
  const unit = Number(s.frsize) || Number(s.bsize) || 0;
  const total = Number(s.blocks) * unit;
  if (!unit || !Number.isFinite(total) || total <= 0) return null;
  const free = clamp(Number(s.bavail) * unit, 0, total);
  const used = total - free;
  return {
    totalMB: round2(total / MB),
    freeMB: round2(free / MB),
    usedMB: round2(used / MB),
    percent: round2((used / total) * 100),
    path: targetPath,
    source: 'statfs',
  };
}

// Saída de `df -kP <caminho>`: última linha, colunas
// Filesystem 1024-blocks Used Available Capacity Mounted-on
function parseDf(stdout, targetPath) {
  const lines = String(stdout || '').trim().split('\n');
  if (lines.length < 2) return null;
  const f = lines[lines.length - 1].trim().split(/\s+/);
  const total = Number(f[1]) * 1024;
  const free = Number(f[3]) * 1024; // Available (utilizável), não Used do df
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) return null;
  const freeClamped = clamp(free, 0, total);
  const used = total - freeClamped;
  return {
    totalMB: round2(total / MB),
    freeMB: round2(freeClamped / MB),
    usedMB: round2(used / MB),
    percent: round2((used / total) * 100),
    path: targetPath,
    source: 'df',
  };
}

function runDf(targetPath) {
  return new Promise((resolve) => {
    execFile('df', ['-kP', targetPath], { timeout: 10000 }, (err, stdout) => {
      resolve(err ? null : parseDf(stdout, targetPath));
    });
  });
}

// candidates: caminhos em ordem de preferência (partição de dados primeiro).
// deps injetáveis pra teste: { statfsSync, runDf }.
async function storageInfo(candidates, deps) {
  const d = deps || {};
  const statfsSync = d.statfsSync || fs.statfsSync;
  const paths = (Array.isArray(candidates) ? candidates : [candidates])
    .filter((p) => typeof p === 'string' && p.length > 0);
  const seen = new Set();
  const unique = paths.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
  if (typeof statfsSync === 'function') {
    for (const p of unique) {
      try {
        const info = parseStatfs(statfsSync(p), p);
        if (info) return info;
      } catch (e) { /* caminho não existe/sem permissão: tenta o próximo */ }
    }
  }
  for (const p of unique) {
    const info = await (d.runDf || runDf)(p);
    if (info) return info;
  }
  return { totalMB: 0, freeMB: 0, usedMB: 0, percent: 0, path: unique[0] || null, source: 'none' };
}

// ---- IP local (LAN) ----
// Endereço para abrir projeto de outro aparelho na mesma rede Wi-Fi.
// Ranking: interface Wi-Fi/Ethernet e faixa privada doméstica primeiro;
// CGNAT (100.64/10, Tailscale/dados móveis) por último, link-local fora.
function lanAddresses(interfaces) {
  const ifaces = interfaces || os.networkInterfaces();
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (!a || a.internal) continue;
      const fam = a.family === 'IPv4' || a.family === 4;
      if (!fam) continue;
      const ip = String(a.address || '');
      const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
      if (!m) continue;
      const [o1, o2] = [Number(m[1]), Number(m[2])];
      if (o1 === 0 || o1 === 127 || (o1 === 169 && o2 === 254)) continue;
      let score = 0; let kind = 'rede';
      if (o1 === 192 && o2 === 168) { score += 30; kind = 'Wi-Fi / rede local'; }
      else if (o1 === 10) { score += 20; kind = 'rede local'; }
      else if (o1 === 172 && o2 >= 16 && o2 <= 31) { score += 10; kind = 'rede local'; }
      else if (o1 === 100 && o2 >= 64 && o2 <= 127) { score -= 20; kind = 'rede privada (Tailscale/dados)'; }
      if (/wlan|wifi|wi-fi|eth|en\d/i.test(name)) score += 5;
      if (/rmnet|ccmni|tun|tailscale/i.test(name)) score -= 5;
      out.push({ address: ip, interface: name, kind, score });
    }
  }
  out.sort((x, y) => y.score - x.score);
  const seen = new Set();
  return out.filter((x) => !seen.has(x.address) && seen.add(x.address))
    .map(({ address, interface: iface, kind }) => ({ address, interface: iface, kind }));
}

// Caminhos da partição de dados no Android, depois dos caminhos do app.
const ANDROID_DATA_PATHS = ['/storage/emulated/0', '/data', '/sdcard'];

module.exports = {
  MB, round2, parseMeminfo, memoryInfo, parseStatfs, parseDf, storageInfo, lanAddresses,
  ANDROID_DATA_PATHS,
};
