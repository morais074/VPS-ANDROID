// services/catalog.js — Catálogo de serviços de um clique (inspirado no Homedroid,
// github.com/sudiptacmd/homedroid, GPL-3.0). NÃO copia código dele: GPL obrigaria
// abrir o fonte da VPS inteira. Catálogo e implementação são nossos; os serviços
// instalados são os projetos originais (cada um com sua licença).
// Segurança: só admin, nome de pacote só da lista fixa abaixo (nunca entrada do
// usuário), spawn/execFile com array de argumentos, serviço escuta em localhost
// quando o programa permite, parar só mata PID que nós iniciamos.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const sysinfo = require('./sysinfo');

// support: 'builtin' (nosso), 'pkg' (Termux pkg install), 'manual' (declarado,
// sem fingir um clique), 'inviavel' (não roda neste ambiente, com o motivo).
const CATALOG = [
  { id: 'hospedagem-web', name: 'Hospedagem web', desc: 'Serve uma pasta como site estático na rede local.', support: 'builtin', port: Number(process.env.VPS_CATALOG_WEB_PORT) || 8080 },
  { id: 'ssh', name: 'SSH / SFTP', desc: 'Acesso remoto por terminal e arquivos. Gerenciado na aba SSH.', support: 'pkg', pkg: 'openssh', bin: 'sshd', port: 8022, startArgs: null, note: 'Iniciar/parar e chaves ficam na aba SSH.' },
  { id: 'aria2', name: 'aria2 (downloads)', desc: 'Gerenciador de downloads com RPC local.', support: 'pkg', pkg: 'aria2', bin: 'aria2c', port: 6800,
    startArgs: (dir) => ['--enable-rpc', '--rpc-listen-all=false', '--rpc-listen-port=6800', '--dir=' + dir, '--continue=true'] },
  { id: 'mosquitto', name: 'Mosquitto (MQTT)', desc: 'Broker MQTT para automação e IoT.', support: 'pkg', pkg: 'mosquitto', bin: 'mosquitto', port: 1883,
    startArgs: () => ['-p', '1883'] },
  { id: 'syncthing', name: 'Syncthing', desc: 'Sincroniza pastas entre aparelhos sem nuvem.', support: 'pkg', pkg: 'syncthing', bin: 'syncthing', port: 8384,
    startArgs: (dir) => ['--home=' + dir, '--gui-address=127.0.0.1:8384', '--no-browser'] },
  { id: 'vaultwarden', name: 'Vaultwarden', desc: 'Cofre de senhas compatível com Bitwarden.', support: 'pkg', pkg: 'vaultwarden', bin: 'vaultwarden', port: 8082,
    startArgs: () => [], env: (dir) => ({ DATA_FOLDER: dir, ROCKET_ADDRESS: '127.0.0.1', ROCKET_PORT: '8082' }) },
  { id: 'qbittorrent', name: 'qBittorrent', desc: 'Cliente torrent com interface web.', support: 'pkg', pkg: 'qbittorrent', bin: 'qbittorrent-nox', port: 8081,
    startArgs: (dir) => ['--webui-port=8081', '--profile=' + dir] },
  { id: 'jellyfin', name: 'Jellyfin', desc: 'Sua Netflix caseira: filmes e séries do aparelho.', support: 'pkg', pkg: 'jellyfin', bin: 'jellyfin', port: 8096,
    startArgs: (dir) => ['--datadir', dir, '--cachedir', path.join(dir, 'cache')] },
  { id: 'adguard', name: 'AdGuard Home', desc: 'Bloqueia anúncios na rede inteira via DNS.', support: 'pkg', pkg: 'adguard-home', bin: 'AdGuardHome', port: 3000,
    startArgs: (dir) => ['-w', dir, '-c', path.join(dir, 'AdGuardHome.yaml'), '--no-check-update'] },
  { id: 'cloudflare-tunnel', name: 'Cloudflare Tunnel', desc: 'Expõe serviço local sem abrir porta. A VPS já tem túnel próprio.', support: 'manual', bin: 'cloudflared',
    note: 'Instale com scripts/install-cloudflared.sh e configure o token no painel da Cloudflare. Nosso túnel próprio já cobre o uso normal.' },
  { id: 'tailscale', name: 'Tailscale', desc: 'VPN mesh para acessar o aparelho de fora.', support: 'manual', bin: 'tailscaled',
    note: 'No Android o caminho suportado é o app oficial do Tailscale (VPN do sistema); o binário no Termux exige root para TUN.' },
  { id: 'home-assistant', name: 'Home Assistant', desc: 'Automação residencial completa.', support: 'manual', bin: 'hass',
    note: 'Instala via pip (python + homeassistant), pesado e com compilação no Termux. Não é um clique honesto; guia manual.' },
  { id: 'minecraft', name: 'Minecraft (Paper)', desc: 'Servidor de Minecraft sempre ligado.', support: 'manual', bin: 'java',
    note: 'Precisa de Java (pkg install openjdk-21) + baixar o jar do Paper e aceitar o EULA. Manual para não baixar binário sem você ver.' },
  { id: 'llama', name: 'IA local (llama.cpp)', desc: 'Modelo de IA rodando no aparelho.', support: 'manual', bin: 'llama-server',
    note: 'Precisa compilar/baixar modelo (GBs) e o desempenho depende do aparelho. Manual.' },
  { id: 'immich', name: 'Immich (fotos)', desc: 'Backup de fotos estilo Google Fotos.', support: 'inviavel',
    note: 'Exige PostgreSQL + Redis + ML e vários serviços; não roda de forma confiável no Termux sem Docker/root.' },
  { id: 'arr', name: 'Radarr / Sonarr / Prowlarr', desc: 'Automação de downloads de filmes e séries.', support: 'inviavel',
    note: 'São .NET e não têm pacote Termux; sem Docker/root não instalam aqui.' },
];

function createRoutes(ctx) {
  const { send, readBody, requireAdmin, audit, DATA_DIR, LOGS_DIR } = ctx;
  const BASE = path.join(DATA_DIR, 'catalog');
  const running = new Map(); // id -> {pid, child, startedAt}

  function which(name) {
    for (const d of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const p = path.join(d, name);
      try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (e) {}
    }
    return null;
  }
  function dirOf(id) { return path.join(BASE, id); }
  function logOf(id) { return path.join(LOGS_DIR, 'catalog-' + id + '.log'); }
  function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }

  function statusOf(m) {
    const r = running.get(m.id);
    const alive = !!(r && isAlive(r.pid));
    if (r && !alive) running.delete(m.id);
    const installed = m.support === 'builtin' ? true : (m.bin ? !!which(m.bin) : false);
    return {
      id: m.id, name: m.name, desc: m.desc, support: m.support, port: m.port || null,
      installed, running: alive, pid: alive ? r.pid : null,
      startedAt: alive ? r.startedAt : null, note: m.note || null,
      canInstall: m.support === 'pkg' && !installed,
      canStart: alive ? false : (m.support === 'builtin' || (installed && !!m.startArgs)),
      canStop: alive,
    };
  }

  // ---------- vitais do aparelho ----------
  function battery() {
    // Termux:API se existir; senão /sys (Linux/Android); senão null honesto.
    try {
      const base = '/sys/class/power_supply';
      for (const name of fs.readdirSync(base)) {
        const cap = path.join(base, name, 'capacity');
        if (!fs.existsSync(cap)) continue;
        const percent = Number(fs.readFileSync(cap, 'utf8').trim());
        let status = null;
        try { status = fs.readFileSync(path.join(base, name, 'status'), 'utf8').trim(); } catch (e) {}
        if (Number.isFinite(percent)) return { percent, status, source: 'sysfs' };
      }
    } catch (e) {}
    return null;
  }
  function temperature() {
    try {
      const base = '/sys/class/thermal';
      let best = null;
      for (const name of fs.readdirSync(base)) {
        if (!name.startsWith('thermal_zone')) continue;
        try {
          const v = Number(fs.readFileSync(path.join(base, name, 'temp'), 'utf8').trim());
          const c = v > 1000 ? v / 1000 : v;
          if (Number.isFinite(c) && c > 0 && c < 150) best = best == null ? c : Math.max(best, c);
        } catch (e) {}
      }
      if (best != null) return Math.round(best * 10) / 10;
    } catch (e) {}
    return null;
  }
  async function vitals() {
    // RAM e armazenamento separados e reais (services/sysinfo.js):
    // memory.freeMB = MemFree, availableMB = MemAvailable; storage/disk =
    // partição de dados. totalGB/freeGB antigos mantidos, agora em GiB
    // (MB/1024) pra bater com o resto do painel — antes eram GB decimais.
    const memory = sysinfo.memoryInfo();
    const storage = await sysinfo.storageInfo(
      [DATA_DIR, process.env.HOME, ...sysinfo.ANDROID_DATA_PATHS]);
    const disk = storage.totalMB > 0 ? {
      ...storage,
      totalGB: Math.round(storage.totalMB / 1024 * 10) / 10,
      freeGB: Math.round(storage.freeMB / 1024 * 10) / 10,
      usedGB: Math.round(storage.usedMB / 1024 * 10) / 10,
    } : null;
    return {
      battery: battery(), temperatureC: temperature(),
      cpuCores: os.cpus().length, load: os.loadavg().map((n) => Math.round(n * 100) / 100),
      memory, storage: disk, disk,
      uptimeSec: Math.floor(os.uptime()), platform: process.platform,
    };
  }

  // ---------- ações ----------
  function install(m, res, user) { return new Promise((resolve) => { const done=(c,o)=>{send(res,c,o);resolve()};
    if (m.support !== 'pkg') return done(400, { error: 'Este serviço não instala por um clique aqui. ' + (m.note || '') });
    if (!which('pkg')) return done(503, { error: 'Gerenciador pkg do Termux não encontrado neste ambiente. Instale no aparelho: pkg install ' + m.pkg });
    audit(user, 'catalog_install', m.id, 'start', m.pkg);
    execFile('pkg', ['install', '-y', m.pkg], { timeout: 15 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const ok = !err && !!which(m.bin);
      audit(user, 'catalog_install', m.id, ok ? 'ok' : 'fail', String(stderr || '').slice(-300));
      done(ok ? 200 : 502, ok
        ? { ok: true, service: statusOf(m) }
        : { error: 'Instalação falhou. Saída do pkg: ' + String(stderr || stdout || '').slice(-500) });
    });
  }); }

  function start(m, res, user) { return new Promise((resolve) => { const done=(c,o)=>{send(res,c,o);resolve()};
    if (running.has(m.id) && isAlive(running.get(m.id).pid)) return done(200, { ok: true, service: statusOf(m), note: 'Já estava rodando.' });
    fs.mkdirSync(dirOf(m.id), { recursive: true });
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const logFd = fs.openSync(logOf(m.id), 'a');
    let child;
    if (m.support === 'builtin') {
      const www = path.join(dirOf(m.id), 'www');
      fs.mkdirSync(www, { recursive: true });
      const index = path.join(www, 'index.html');
      if (!fs.existsSync(index)) fs.writeFileSync(index, '<!doctype html><meta charset="utf-8"><title>Minha VPS</title><h1>Site no ar</h1><p>Troque este arquivo em data/catalog/hospedagem-web/www/index.html</p>\n');
      child = spawn(process.execPath, [path.join(__dirname, 'catalog-webhost.js'), www, String(m.port)], { stdio: ['ignore', logFd, logFd] });
    } else {
      if (!m.startArgs) return done(400, { error: m.note || 'Sem comando de início definido.' });
      const bin = which(m.bin);
      if (!bin) return done(503, { error: m.name + ' não está instalado. Instale primeiro.' });
      child = spawn(bin, m.startArgs(dirOf(m.id)), {
        cwd: dirOf(m.id), stdio: ['ignore', logFd, logFd],
        env: Object.assign({}, process.env, m.env ? m.env(dirOf(m.id)) : {}),
      });
    }
    running.set(m.id, { pid: child.pid, child, startedAt: new Date().toISOString() });
    child.on('exit', () => { const r = running.get(m.id); if (r && r.pid === child.pid) running.delete(m.id); });
    audit(user, 'catalog_start', m.id, 'ok', 'pid ' + child.pid);
    // Confirma que não morreu na largada antes de dizer que ligou.
    setTimeout(() => {
      const alive = isAlive(child.pid);
      done(alive ? 200 : 502, alive
        ? { ok: true, service: statusOf(m) }
        : { error: m.name + ' caiu ao iniciar. Veja o log do serviço.' });
    }, 600);
  }); }

  function stop(m, res, user) { return new Promise((resolve) => { const done=(c,o)=>{send(res,c,o);resolve()};
    const r = running.get(m.id);
    if (!r || !isAlive(r.pid)) { running.delete(m.id); return done(200, { ok: true, service: statusOf(m), note: 'Já estava parado (ou foi iniciado fora do catálogo).' }); }
    try { process.kill(r.pid, 'SIGTERM'); } catch (e) {}
    audit(user, 'catalog_stop', m.id, 'ok', 'pid ' + r.pid);
    setTimeout(() => done(200, { ok: true, service: statusOf(m) }), 400);
  }); }

  function logs(m, res) {
    let text = '';
    try {
      const buf = fs.readFileSync(logOf(m.id));
      text = buf.slice(Math.max(0, buf.length - 8000)).toString('utf8');
    } catch (e) { text = ''; }
    send(res, 200, { id: m.id, log: text || '(sem log ainda — inicie o serviço)' });
  }

  return async function handler(req, res, url, authUser) {
    const p = url.pathname;
    if (!p.startsWith('/api/catalog')) return false;
    if (!requireAdmin(authUser, res, p)) return true;
    if (p === '/api/catalog' && req.method === 'GET') {
      send(res, 200, { services: CATALOG.map(statusOf), vitals: await vitals() });
      return true;
    }
    const match = p.match(/^\/api\/catalog\/([a-z0-9-]+)\/(install|start|stop|logs)$/);
    if (match) {
      const m = CATALOG.find((x) => x.id === match[1]);
      if (!m) { send(res, 404, { error: 'Serviço não existe no catálogo.' }); return true; }
      const action = match[2];
      if (action === 'logs' && req.method === 'GET') { logs(m, res); return true; }
      if (req.method !== 'POST') { send(res, 405, { error: 'Método não permitido.' }); return true; }
      await readBody(req).catch(() => ({}));
      if (action === 'install') await install(m, res, authUser);
      else if (action === 'start') await start(m, res, authUser);
      else await stop(m, res, authUser);
      return true;
    }
    send(res, 404, { error: 'Rota do catálogo não encontrada.' });
    return true;
  };
}

module.exports = { createRoutes, CATALOG };
