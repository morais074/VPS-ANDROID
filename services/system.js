// services/system.js — módulo de sistema da VPS-ANDROID.
// Monitor, processos, portas, pacotes, agendamentos (cron interno), backups e SSH.
// Só módulos built-in do Node, sem dependências npm.
// Contrato: module.exports = { createRoutes(ctx) } -> async handler(req,res,url,authUser)
// retornando true se tratou a rota, false caso contrário.
// A autenticação já foi feita pelo server.js; TODAS as rotas daqui são só de admin.
// Nunca monta comando shell com entrada do usuário: execFile/spawn com array de
// argumentos + regexes estritas. A única exceção é o comando dos agendamentos,
// criado pelo próprio admin (igual ao /api/exec) — esse roda via shell de propósito.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const terminalSvc = require('./terminal');

const MB = 1024 * 1024;

function createRoutes(ctx) {
  const { send, readBody, requireAdmin, audit, ROOT, PROJECTS_DIR, DATA_DIR, LOGS_DIR, sec } = ctx;
  const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
  const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');

  // ---------- helpers gerais ----------
  function ensureDir(dir, mode) {
    try { fs.mkdirSync(dir, { recursive: true, mode: mode || 0o755 }); } catch (e) {}
  }
  function round2(n) { return Math.round(n * 100) / 100; }

  // execFile como promessa; nunca rejeita — devolve {code, stdout, stderr, error}.
  function run(file, args, opts) {
    return new Promise((resolve) => {
      execFile(file, args, Object.assign({ timeout: 30000, maxBuffer: 8 * MB }, opts || {}), (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout ? String(stdout) : '',
          stderr: stderr ? String(stderr) : '',
          error: err || null,
        });
      });
    });
  }

  // Procura um executável no PATH (sem shell).
  function which(name) {
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of dirs) {
      const p = path.join(d, name);
      try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (e) {}
    }
    return null;
  }

  // =====================================================================
  // MONITOR — GET /api/monitor
  // =====================================================================
  let lastCpuSample = null; // {idle,total} da leitura anterior de /proc/stat

  function readCpuTimes() {
    try {
      const lines = fs.readFileSync('/proc/stat', 'utf8').split('\n');
      let total = null;
      let cores = 0;
      for (const line of lines) {
        if (/^cpu\d+\s/.test(line)) cores++;
        else if (/^cpu\s/.test(line)) {
          const f = line.trim().split(/\s+/).slice(1).map(Number);
          // user nice system idle iowait irq softirq steal ...
          const idle = (f[3] || 0) + (f[4] || 0);
          const sum = f.reduce((a, b) => a + (b || 0), 0);
          total = { idle, total: sum };
        }
      }
      if (total) return { idle: total.idle, total: total.total, cores: cores || os.cpus().length };
    } catch (e) {}
    // Fallback sem /proc: soma os tempos do os.cpus().
    let idle = 0, sum = 0;
    const cpus = os.cpus();
    for (const c of cpus) {
      idle += c.times.idle;
      sum += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total: sum, cores: cpus.length };
  }

  async function cpuPercent() {
    let cur = readCpuTimes();
    if (!lastCpuSample || cur.total <= lastCpuSample.total) {
      // Primeira leitura (ou contador reiniciado): amostra duas vezes com pausa curta.
      lastCpuSample = cur;
      await new Promise((r) => setTimeout(r, 120));
      cur = readCpuTimes();
    }
    const dTotal = cur.total - lastCpuSample.total;
    const dIdle = cur.idle - lastCpuSample.idle;
    lastCpuSample = cur;
    if (dTotal <= 0) return { percent: 0, cores: cur.cores };
    const pct = Math.min(100, Math.max(0, (1 - dIdle / dTotal) * 100));
    return { percent: round2(pct), cores: cur.cores };
  }

  function memoryInfo() {
    try {
      const txt = fs.readFileSync('/proc/meminfo', 'utf8');
      const get = (key) => {
        const m = txt.match(new RegExp('^' + key + ':\\s+(\\d+)\\s*kB', 'm'));
        return m ? Number(m[1]) * 1024 : null;
      };
      const total = get('MemTotal');
      let avail = get('MemAvailable');
      if (avail == null) {
        const free = get('MemFree') || 0;
        avail = free + (get('Buffers') || 0) + (get('Cached') || 0);
      }
      if (total) {
        const used = Math.max(0, total - avail);
        return {
          totalMB: round2(total / MB),
          usedMB: round2(used / MB),
          freeMB: round2(avail / MB),
          percent: round2((used / total) * 100),
        };
      }
    } catch (e) {}
    const total = os.totalmem();
    const free = os.freemem();
    const used = Math.max(0, total - free);
    return {
      totalMB: round2(total / MB),
      usedMB: round2(used / MB),
      freeMB: round2(free / MB),
      percent: total ? round2((used / total) * 100) : 0,
    };
  }

  async function diskInfo() {
    const target = ROOT;
    try {
      if (typeof fs.statfsSync === 'function') {
        const s = fs.statfsSync(target);
        const total = s.blocks * s.bsize;
        const free = s.bavail * s.bsize;
        const used = Math.max(0, total - s.bfree * s.bsize);
        return {
          totalMB: round2(total / MB),
          usedMB: round2(used / MB),
          freeMB: round2(free / MB),
          percent: total ? round2((used / total) * 100) : 0,
          path: target,
        };
      }
    } catch (e) {}
    // Fallback: df -kP <caminho> (argumento em array, sem shell).
    const r = await run('df', ['-kP', target], { timeout: 10000 });
    const lines = r.stdout.trim().split('\n');
    if (r.code === 0 && lines.length >= 2) {
      const f = lines[lines.length - 1].trim().split(/\s+/);
      // Filesystem 1024-blocks Used Available Capacity Mounted-on
      const total = Number(f[1]) * 1024;
      const used = Number(f[2]) * 1024;
      const free = Number(f[3]) * 1024;
      if (total > 0) {
        return {
          totalMB: round2(total / MB),
          usedMB: round2(used / MB),
          freeMB: round2(free / MB),
          percent: round2((used / total) * 100),
          path: target,
        };
      }
    }
    return { totalMB: 0, usedMB: 0, freeMB: 0, percent: 0, path: target };
  }

  function networkInfo() {
    const interfaces = [];
    try {
      const lines = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2);
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const name = line.slice(0, idx).trim();
        const f = line.slice(idx + 1).trim().split(/\s+/).map(Number);
        if (!name || f.length < 16) continue;
        interfaces.push({ name, rxBytes: f[0] || 0, txBytes: f[8] || 0 });
      }
    } catch (e) {}
    // Totais somam as interfaces reais (sem loopback); se só houver loopback, soma ele.
    const real = interfaces.filter((i) => i.name !== 'lo');
    const base = real.length ? real : interfaces;
    return {
      rxBytes: base.reduce((a, i) => a + i.rxBytes, 0),
      txBytes: base.reduce((a, i) => a + i.txBytes, 0),
      interfaces,
    };
  }

  function uptimeSec() {
    try {
      const v = parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]);
      if (Number.isFinite(v)) return Math.floor(v);
    } catch (e) {}
    return Math.floor(os.uptime());
  }

  async function handleMonitor(req, res) {
    const cpu = await cpuPercent();
    const load = os.loadavg().map(round2);
    send(res, 200, {
      cpu: { percent: cpu.percent, cores: cpu.cores, load },
      memory: memoryInfo(),
      disk: await diskInfo(),
      network: networkInfo(),
      uptimeSec: uptimeSec(),
      hostname: os.hostname(),
      nodeVersion: process.version,
      platform: process.platform,
    });
  }

  // =====================================================================
  // PROCESSOS — GET /api/processes, POST /api/processes/:pid/kill
  // =====================================================================
  let passwdCache = null;
  function usernameForUid(uid) {
    if (!passwdCache) {
      passwdCache = new Map();
      try {
        for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
          const f = line.split(':');
          if (f.length >= 3) passwdCache.set(Number(f[2]), f[0]);
        }
      } catch (e) {}
    }
    return passwdCache.get(uid) || String(uid);
  }

  function listProcessesProc() {
    const out = [];
    const up = uptimeSec();
    const HZ = 100; // USER_HZ padrão no Linux/Android
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch (e) { return null; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const close = stat.lastIndexOf(')');
        const comm = stat.slice(stat.indexOf('(') + 1, close);
        const rest = stat.slice(close + 2).trim().split(/\s+/);
        // rest[0]=state(3) rest[1]=ppid(4) rest[11]=utime(14) rest[12]=stime(15)
        // rest[19]=starttime(22) rest[21]=rss em páginas(24)
        const state = rest[0];
        const ppid = Number(rest[1]);
        const cpuTicks = Number(rest[11]) + Number(rest[12]);
        const startTicks = Number(rest[19]);
        const rssPages = Number(rest[21]);
        let uid = null;
        let vmRssKB = null;
        try {
          const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
          const mu = status.match(/^Uid:\s+(\d+)/m);
          if (mu) uid = Number(mu[1]);
          const mr = status.match(/^VmRSS:\s+(\d+)\s*kB/m);
          if (mr) vmRssKB = Number(mr[1]);
        } catch (e) {}
        let command = comm;
        try {
          const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8')
            .split('\0').filter(Boolean).join(' ').trim();
          if (cmd) command = cmd;
        } catch (e) {}
        const elapsed = up - startTicks / HZ;
        const cpuPercent = elapsed > 0 ? round2(Math.min(100 * (os.cpus().length || 1), (cpuTicks / HZ / elapsed) * 100)) : 0;
        const memMB = vmRssKB != null ? round2(vmRssKB / 1024) : round2((Math.max(0, rssPages) * 4096) / MB);
        out.push({
          pid,
          ppid,
          user: uid == null ? '?' : usernameForUid(uid),
          state,
          cpuPercent,
          memMB,
          command: command.slice(0, 300),
        });
      } catch (e) { /* processo morreu durante a leitura — ignora */ }
    }
    return out;
  }

  async function handleProcesses(req, res) {
    let processes = listProcessesProc();
    if (!processes || !processes.length) {
      // Fallback: ps (sem shell).
      const r = await run('ps', ['-eo', 'pid=,ppid=,user=,stat=,%cpu=,rss=,comm='], { timeout: 10000 });
      processes = [];
      if (r.code === 0) {
        for (const line of r.stdout.split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.*)$/);
          if (!m) continue;
          processes.push({
            pid: Number(m[1]),
            ppid: Number(m[2]),
            user: m[3],
            state: m[4].charAt(0),
            cpuPercent: round2(Number(m[5])),
            memMB: round2(Number(m[6]) / 1024),
            command: m[7].slice(0, 300),
          });
        }
      }
    }
    processes.sort((a, b) => b.cpuPercent - a.cpuPercent || a.pid - b.pid);
    // Painel mostra os 60 primeiros; 100 já cobre com folga e corta o payload
    // do poll (a cada 4s) num aparelho com centenas de processos.
    send(res, 200, { processes: processes.slice(0, 100) });
  }

  async function handleKill(req, res, user, pidStr) {
    const pid = Number(pidStr);
    const body = await readBody(req).catch(() => ({}));
    const signal = body && body.signal ? String(body.signal) : 'SIGTERM';
    if (!Number.isInteger(pid) || pid <= 1) {
      return send(res, 400, { error: 'PID inválido: não é permitido encerrar o processo 1 nem PIDs menores.' });
    }
    if (pid === process.pid) {
      return send(res, 400, { error: 'Não é permitido encerrar o próprio servidor da VPS.' });
    }
    if (pid === process.ppid) {
      return send(res, 400, { error: 'Não é permitido encerrar o processo pai do servidor.' });
    }
    if (signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      return send(res, 400, { error: 'Sinal inválido: use SIGTERM ou SIGKILL.' });
    }
    try {
      process.kill(pid, signal);
      audit(user, 'process_kill', 'pid ' + pid, 'ok', 'sinal ' + signal);
      return send(res, 200, { ok: true, pid, signal });
    } catch (e) {
      audit(user, 'process_kill', 'pid ' + pid, 'fail', String(e.code || e.message));
      if (e.code === 'ESRCH') return send(res, 404, { error: 'Processo ' + pid + ' não existe (já terminou?).' });
      if (e.code === 'EPERM') return send(res, 403, { error: 'Sem permissão para encerrar o processo ' + pid + '.' });
      return send(res, 500, { error: 'Falha ao encerrar o processo ' + pid + ': ' + e.message });
    }
  }

  // =====================================================================
  // PORTAS — GET /api/ports
  // =====================================================================
  const TCP_STATES = {
    '01': 'ESTABLISHED', '02': 'SYN_SENT', '03': 'SYN_RECV', '04': 'FIN_WAIT1',
    '05': 'FIN_WAIT2', '06': 'TIME_WAIT', '07': 'CLOSE', '08': 'CLOSE_WAIT',
    '09': 'LAST_ACK', '0A': 'LISTEN', '0B': 'CLOSING',
  };

  function decodeIPv4(hex) {
    const b = [];
    for (let i = 0; i < 8; i += 2) b.push(parseInt(hex.slice(i, i + 2), 16));
    return b.reverse().join('.');
  }
  function decodeIPv6(hex) {
    const groups = [];
    for (let w = 0; w < 4; w++) {
      const word = hex.slice(w * 8, w * 8 + 8);
      // Cada palavra de 32 bits vem em little-endian no /proc.
      const bytes = [word.slice(6, 8), word.slice(4, 6), word.slice(2, 4), word.slice(0, 2)];
      groups.push(parseInt(bytes[0] + bytes[1], 16).toString(16));
      groups.push(parseInt(bytes[2] + bytes[3], 16).toString(16));
    }
    let addr = groups.join(':');
    addr = addr.replace(/(^|:)0(:0)+(:|$)/, '::');
    if (addr === '::' || addr === '0:0:0:0:0:0:0:0') addr = '::';
    return addr;
  }

  // Mapa inode de socket -> {pid, process} lendo /proc/*/fd (melhor esforço).
  function socketOwners() {
    const map = new Map();
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch (e) { return map; }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      let fds;
      try { fds = fs.readdirSync('/proc/' + pid + '/fd'); } catch (e) { continue; }
      let comm = null;
      for (const fd of fds) {
        try {
          const link = fs.readlinkSync('/proc/' + pid + '/fd/' + fd);
          const m = link.match(/^socket:\[(\d+)\]$/);
          if (!m) continue;
          if (comm === null) {
            try { comm = fs.readFileSync('/proc/' + pid + '/comm', 'utf8').trim(); } catch (e) { comm = ''; }
          }
          if (!map.has(m[1])) map.set(m[1], { pid, process: comm || null });
        } catch (e) {}
      }
    }
    return map;
  }

  function listPorts() {
    const owners = socketOwners();
    const ports = [];
    const files = [
      { file: '/proc/net/tcp', proto: 'tcp', v6: false },
      { file: '/proc/net/tcp6', proto: 'tcp6', v6: true },
      { file: '/proc/net/udp', proto: 'udp', v6: false },
      { file: '/proc/net/udp6', proto: 'udp6', v6: true },
    ];
    for (const { file, proto, v6 } of files) {
      let lines;
      try { lines = fs.readFileSync(file, 'utf8').split('\n').slice(1); } catch (e) { continue; }
      for (const line of lines) {
        const f = line.trim().split(/\s+/);
        if (f.length < 10) continue;
        const local = f[1];
        const colon = local.lastIndexOf(':');
        if (colon < 0) continue;
        const addrHex = local.slice(0, colon);
        const port = parseInt(local.slice(colon + 1), 16);
        const stateHex = f[3];
        const inode = f[9];
        const owner = owners.get(inode) || null;
        let state;
        if (proto.startsWith('tcp')) state = TCP_STATES[stateHex] || stateHex;
        else state = stateHex === '07' ? 'UNCONN' : (TCP_STATES[stateHex] || stateHex);
        ports.push({
          proto,
          address: v6 ? decodeIPv6(addrHex) : decodeIPv4(addrHex),
          port,
          state,
          pid: owner ? owner.pid : null,
          process: owner ? owner.process : null,
        });
      }
    }
    ports.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto));
    return ports.slice(0, 1000);
  }

  function handlePorts(req, res) {
    send(res, 200, { ports: listPorts() });
  }

  // =====================================================================
  // PACOTES — GET /api/packages, POST /api/packages/install|remove
  // =====================================================================
  function packageManager() {
    // Termux usa pkg; Linux comum usa apt-get/dpkg-query.
    if (which('pkg')) return 'pkg';
    if (which('apt-get') && which('dpkg-query')) return 'apt';
    return 'none';
  }

  async function handlePackages(req, res) {
    const manager = packageManager();
    if (manager === 'none') {
      return send(res, 200, {
        manager,
        available: false,
        installed: [],
        note: 'Nenhum gerenciador de pacotes encontrado (nem pkg do Termux, nem apt/dpkg).',
      });
    }
    let installed = [];
    let note = null;
    if (manager === 'pkg') {
      const r = await run('pkg', ['list-installed'], { timeout: 60000 });
      if (r.code !== 0) {
        return send(res, 200, { manager, available: false, installed: [], note: 'Falha ao listar pacotes: ' + (r.stderr || r.stdout).trim().slice(0, 300) });
      }
      for (const line of r.stdout.split('\n')) {
        // Ex.: openssh/stable,now 9.8p1 aarch64 [installed]
        const m = line.trim().match(/^([a-z0-9][a-z0-9+.-]*)\/\S+\s+(\S+)/);
        if (m) installed.push({ name: m[1], version: m[2] });
      }
    } else {
      const r = await run('dpkg-query', ['-W', '-f=${Package} ${Version}\n'], { timeout: 60000 });
      if (r.code !== 0) {
        return send(res, 200, { manager, available: false, installed: [], note: 'Falha ao listar pacotes: ' + (r.stderr || r.stdout).trim().slice(0, 300) });
      }
      for (const line of r.stdout.split('\n')) {
        const m = line.trim().match(/^(\S+)\s+(\S+)$/);
        if (m) installed.push({ name: m[1], version: m[2] });
      }
    }
    installed.sort((a, b) => a.name.localeCompare(b.name));
    if (installed.length > 500) {
      note = 'Lista cortada em 500 de ' + installed.length + ' pacotes instalados.';
      installed = installed.slice(0, 500);
    }
    send(res, 200, { manager, available: true, installed, note });
  }

  async function handlePackageChange(req, res, user, action) {
    const body = await readBody(req).catch(() => ({}));
    const name = body && typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^[a-z0-9][a-z0-9+.-]{0,63}$/.test(name)) {
      return send(res, 400, { error: 'Nome de pacote inválido (letras minúsculas, números, + . -, até 64 caracteres).' });
    }
    const manager = packageManager();
    if (manager === 'none') {
      return send(res, 503, { ok: false, error: 'Nenhum gerenciador de pacotes disponível neste aparelho (nem pkg, nem apt).' });
    }
    let cmd, args;
    if (manager === 'pkg') {
      cmd = 'pkg';
      args = action === 'install' ? ['install', '-y', name] : ['uninstall', '-y', name];
    } else {
      cmd = 'apt-get';
      args = action === 'install' ? ['install', '-y', name] : ['remove', '-y', name];
    }
    const r = await run(cmd, args, {
      timeout: 900000, // ffmpeg e cia: closure grande, 15 min
      env: Object.assign({}, process.env, { DEBIAN_FRONTEND: 'noninteractive' }),
    });
    const output = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim().slice(-8000);
    const auditAction = action === 'install' ? 'package_install' : 'package_remove';
    if (r.code === 0) {
      audit(user, auditAction, name, 'ok', 'gerenciador ' + manager);
      return send(res, 200, { ok: true, output });
    }
    audit(user, auditAction, name, 'fail', 'código ' + r.code);
    const timedOut = r.error && r.error.killed;
    return send(res, 500, {
      ok: false,
      error: timedOut
        ? 'Tempo esgotado (15 min) ao ' + (action === 'install' ? 'instalar' : 'remover') + ' ' + name + '.'
        : 'Falha ao ' + (action === 'install' ? 'instalar' : 'remover') + ' ' + name + ' (código ' + r.code + '). Veja a saída.',
      output,
    });
  }

  // =====================================================================
  // AGENDAMENTOS — cron interno (sem depender de crontab)
  // =====================================================================
  // Sintaxe aceita: 5 campos (minuto hora dia-do-mês mês dia-da-semana),
  // cada campo é lista separada por vírgula de: *, */n, número, a-b, a-b/n.
  const CRON_RANGES = [
    { min: 0, max: 59, label: 'minuto' },
    { min: 0, max: 23, label: 'hora' },
    { min: 1, max: 31, label: 'dia do mês' },
    { min: 1, max: 12, label: 'mês' },
    { min: 0, max: 7, label: 'dia da semana' }, // 0 e 7 = domingo
  ];

  function parseCronField(field, range) {
    const values = new Set();
    for (const part of field.split(',')) {
      if (!part) return null;
      let base = part;
      let step = 1;
      const slash = part.indexOf('/');
      if (slash >= 0) {
        base = part.slice(0, slash);
        const stepStr = part.slice(slash + 1);
        if (!/^\d+$/.test(stepStr)) return null;
        step = Number(stepStr);
        if (step < 1) return null;
        // Passo só é aceito com * ou intervalo (*/n, a-b/n).
        if (base !== '*' && !/^\d+-\d+$/.test(base)) return null;
      }
      let lo, hi;
      if (base === '*') {
        lo = range.min; hi = range.max;
      } else if (/^\d+$/.test(base)) {
        lo = hi = Number(base);
      } else if (/^\d+-\d+$/.test(base)) {
        const [a, b] = base.split('-').map(Number);
        lo = a; hi = b;
        if (lo > hi) return null;
      } else {
        return null;
      }
      if (lo < range.min || hi > range.max) return null;
      for (let v = lo; v <= hi; v += step) values.add(v === 7 && range.max === 7 ? 0 : v);
    }
    return values.size ? values : null;
  }

  // Retorna {sets, domRestricted, dowRestricted} ou null se inválido.
  function parseCron(expr) {
    if (typeof expr !== 'string') return null;
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5) return null;
    const sets = [];
    for (let i = 0; i < 5; i++) {
      const s = parseCronField(fields[i], CRON_RANGES[i]);
      if (!s) return null;
      sets.push(s);
    }
    return {
      sets,
      domRestricted: fields[2] !== '*',
      dowRestricted: fields[4] !== '*',
    };
  }

  function cronMatches(parsed, d) {
    const [min, hour, dom, month, dow] = parsed.sets;
    if (!min.has(d.getMinutes())) return false;
    if (!hour.has(d.getHours())) return false;
    if (!month.has(d.getMonth() + 1)) return false;
    const domOk = dom.has(d.getDate());
    const dowOk = dow.has(d.getDay());
    // Regra clássica do cron: se dia-do-mês E dia-da-semana estão restritos,
    // basta um dos dois casar (OU). Senão, os dois precisam casar (E).
    if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk;
    return domOk && dowOk;
  }

  // Próxima execução depois de `from` (resolução de 1 minuto), ou null se não
  // houver nenhuma em ~4 anos (ex.: 31 de fevereiro).
  function nextRunDate(parsed, from) {
    const d = new Date(from.getTime());
    d.setSeconds(0, 0);
    d.setMinutes(d.getMinutes() + 1);
    const limit = new Date(from.getTime() + 4 * 366 * 24 * 3600 * 1000);
    const [minSet, hourSet, , monthSet] = parsed.sets;
    while (d <= limit) {
      if (!monthSet.has(d.getMonth() + 1)) {
        d.setDate(1); d.setHours(0, 0, 0, 0);
        d.setMonth(d.getMonth() + 1);
        continue;
      }
      // Dia (mês/dia-da-semana) testado com hora/minuto zerados de mentira:
      // se o dia não casa, pula para o próximo dia à meia-noite.
      const probe = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0);
      const domOk = parsed.sets[2].has(probe.getDate());
      const dowOk = parsed.sets[4].has(probe.getDay());
      const dayOk = (parsed.domRestricted && parsed.dowRestricted) ? (domOk || dowOk) : (domOk && dowOk);
      if (!dayOk) {
        d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0);
        continue;
      }
      if (!hourSet.has(d.getHours())) {
        d.setHours(d.getHours() + 1, 0, 0, 0);
        continue;
      }
      if (!minSet.has(d.getMinutes())) {
        d.setMinutes(d.getMinutes() + 1);
        continue;
      }
      return new Date(d.getTime());
    }
    return null;
  }

  // ----- persistência dos agendamentos -----
  let schedules = [];
  const runningCron = new Set(); // ids executando agora
  const nextDue = new Map(); // id -> timestamp da próxima execução (em memória)

  function loadSchedules() {
    try {
      const raw = fs.readFileSync(SCHEDULES_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      schedules = Array.isArray(parsed) ? parsed.filter((s) => s && s.id && parseCron(s.schedule)) : [];
    } catch (e) {
      schedules = [];
    }
    refreshNextDue();
  }

  function saveSchedules() {
    ensureDir(DATA_DIR);
    const tmp = SCHEDULES_FILE + '.tmp-' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(schedules, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SCHEDULES_FILE);
    try { fs.chmodSync(SCHEDULES_FILE, 0o600); } catch (e) {}
  }

  function refreshNextDue() {
    const now = new Date();
    const alive = new Set();
    for (const s of schedules) {
      alive.add(s.id);
      if (!s.enabled) { nextDue.delete(s.id); continue; }
      const parsed = parseCron(s.schedule);
      const next = parsed ? nextRunDate(parsed, now) : null;
      if (next) nextDue.set(s.id, next.getTime());
      else nextDue.delete(s.id);
    }
    for (const id of Array.from(nextDue.keys())) {
      if (!alive.has(id)) nextDue.delete(id);
    }
  }

  function publicSchedule(s) {
    let nextRunAt = null;
    if (s.enabled) {
      const parsed = parseCron(s.schedule);
      const next = parsed ? nextRunDate(parsed, new Date()) : null;
      nextRunAt = next ? next.toISOString() : null;
    }
    return {
      id: s.id,
      name: s.name,
      schedule: s.schedule,
      command: s.command,
      enabled: Boolean(s.enabled),
      lastRunAt: s.lastRunAt || null,
      lastExitCode: s.lastExitCode == null ? null : s.lastExitCode,
      nextRunAt,
    };
  }

  function runSchedule(s, user) {
    if (runningCron.has(s.id)) return false;
    runningCron.add(s.id);
    s.lastRunAt = new Date().toISOString();
    try { saveSchedules(); } catch (e) {}
    ensureDir(LOGS_DIR);
    const logFile = path.join(LOGS_DIR, 'cron-' + s.id + '.log');
    const header = '\n[' + s.lastRunAt + '] ' + s.name + ' :: ' + s.command + '\n';
    try { fs.appendFileSync(logFile, header); } catch (e) {}
    // Comando criado pelo admin — roda via shell de propósito, igual ao /api/exec.
    // Teto de 2h por execução: job travado em loop não roda a noite toda
    // comendo CPU/bateria do aparelho (ajustável: VPS_CRON_TIMEOUT_MIN).
    const cronTimeoutMs = Math.max(1, Number(process.env.VPS_CRON_TIMEOUT_MIN) || 120) * 60 * 1000;
    const child = spawn(terminalSvc.automateCommand(s.command),
      { shell: terminalSvc.resolveShell(), cwd: ROOT, env: terminalSvc.termuxEnv() });
    const killTimer = setTimeout(() => {
      try { fs.appendFileSync(logFile, '[tempo esgotado: execução encerrada após ' + Math.round(cronTimeoutMs / 60000) + ' min]\n'); } catch (e) {}
      try { child.kill('SIGTERM'); } catch (e) {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 5000).unref();
    }, cronTimeoutMs);
    killTimer.unref();
    let written = 0;
    const onData = (chunk) => {
      if (written > 1024 * 1024) return; // teto de 1 MB por execução no log
      written += chunk.length;
      try { fs.appendFileSync(logFile, chunk); } catch (e) {}
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(killTimer);
      runningCron.delete(s.id);
      s.lastExitCode = -1;
      try { fs.appendFileSync(logFile, '[erro ao executar: ' + err.message + ']\n'); } catch (e) {}
      try { saveSchedules(); } catch (e) {}
      audit(user || null, 'cron_run', s.name, 'fail', err.message);
    });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      runningCron.delete(s.id);
      s.lastExitCode = code == null ? -1 : code;
      try { fs.appendFileSync(logFile, '[código de saída: ' + s.lastExitCode + ']\n'); } catch (e) {}
      try { saveSchedules(); } catch (e) {}
      audit(user || null, 'cron_run', s.name, s.lastExitCode === 0 ? 'ok' : 'fail', 'código ' + s.lastExitCode);
    });
    return true;
  }

  function cronTick() {
    const now = Date.now();
    for (const s of schedules) {
      if (!s.enabled) continue;
      const due = nextDue.get(s.id);
      if (due == null) {
        const parsed = parseCron(s.schedule);
        const next = parsed ? nextRunDate(parsed, new Date()) : null;
        if (next) nextDue.set(s.id, next.getTime());
        continue;
      }
      if (now >= due) {
        // Recalcula a próxima a partir de agora (não acumula execuções perdidas).
        const parsed = parseCron(s.schedule);
        const next = parsed ? nextRunDate(parsed, new Date()) : null;
        if (next) nextDue.set(s.id, next.getTime());
        else nextDue.delete(s.id);
        runSchedule(s, null);
      }
    }
  }

  function validateScheduleInput(body, partial) {
    const out = {};
    if (!partial || body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 80) return { error: 'Nome do agendamento é obrigatório (até 80 caracteres).' };
      out.name = name;
    }
    if (!partial || body.schedule !== undefined) {
      const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : '';
      if (!parseCron(schedule)) {
        return { error: 'Expressão cron inválida. Use 5 campos (minuto hora dia mês dia-da-semana) com *, */n, intervalos a-b, listas a,b e números. Ex.: "0 3 * * *" = todo dia às 3h.' };
      }
      out.schedule = schedule;
    }
    if (!partial || body.command !== undefined) {
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (!command || command.length > 500 || /[\r\n\0]/.test(command)) {
        return { error: 'Comando é obrigatório, com até 500 caracteres e sem quebra de linha.' };
      }
      out.command = command;
    }
    if (body.enabled !== undefined) out.enabled = Boolean(body.enabled);
    return { value: out };
  }

  function handleCronList(req, res) {
    send(res, 200, { schedules: schedules.map(publicSchedule) });
  }

  async function handleCronCreate(req, res, user) {
    const body = await readBody(req).catch(() => ({}));
    const v = validateScheduleInput(body || {}, false);
    if (v.error) return send(res, 400, { error: v.error });
    const s = {
      id: crypto.randomBytes(6).toString('hex'),
      name: v.value.name,
      schedule: v.value.schedule,
      command: v.value.command,
      enabled: v.value.enabled !== false,
      lastRunAt: null,
      lastExitCode: null,
    };
    schedules.push(s);
    try { saveSchedules(); } catch (e) {
      schedules = schedules.filter((x) => x.id !== s.id);
      return send(res, 500, { error: 'Falha ao salvar o agendamento: ' + e.message });
    }
    refreshNextDue();
    audit(user, 'cron_create', s.name, 'ok', s.schedule);
    send(res, 201, { ok: true, schedule: publicSchedule(s) });
  }

  async function handleCronUpdate(req, res, user, id) {
    const s = schedules.find((x) => x.id === id);
    if (!s) return send(res, 404, { error: 'Agendamento não encontrado.' });
    const body = await readBody(req).catch(() => ({}));
    const v = validateScheduleInput(body || {}, true);
    if (v.error) return send(res, 400, { error: v.error });
    Object.assign(s, v.value);
    try { saveSchedules(); } catch (e) {
      return send(res, 500, { error: 'Falha ao salvar o agendamento: ' + e.message });
    }
    refreshNextDue();
    audit(user, 'cron_update', s.name, 'ok', s.schedule + ' enabled=' + s.enabled);
    send(res, 200, { ok: true, schedule: publicSchedule(s) });
  }

  function handleCronDelete(req, res, user, id) {
    const s = schedules.find((x) => x.id === id);
    if (!s) return send(res, 404, { error: 'Agendamento não encontrado.' });
    schedules = schedules.filter((x) => x.id !== id);
    try { saveSchedules(); } catch (e) {
      return send(res, 500, { error: 'Falha ao apagar o agendamento: ' + e.message });
    }
    refreshNextDue();
    audit(user, 'cron_delete', s.name, 'ok');
    send(res, 200, { ok: true });
  }

  function handleCronRun(req, res, user, id) {
    const s = schedules.find((x) => x.id === id);
    if (!s) return send(res, 404, { error: 'Agendamento não encontrado.' });
    if (runningCron.has(s.id)) {
      return send(res, 409, { error: 'Este agendamento já está executando agora.' });
    }
    runSchedule(s, user);
    send(res, 200, { ok: true, started: true, schedule: publicSchedule(s) });
  }

  // =====================================================================
  // BACKUPS — DATA_DIR/backups/*.tar.gz (data + projects + .vps)
  // =====================================================================
  function backupNameOk(name) {
    return typeof name === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) &&
      !name.includes('..') &&
      name.endsWith('.tar.gz');
  }

  function timestampName(prefix) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return prefix + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.tar.gz';
  }

  // Cria o tar.gz. Retorna {name} ou lança Error com mensagem honesta.
  async function createBackupFile(name) {
    ensureDir(BACKUPS_DIR);
    ensureDir(DATA_DIR);
    ensureDir(PROJECTS_DIR);
    const dest = path.join(BACKUPS_DIR, name);
    if (fs.existsSync(dest)) {
      const e = new Error('Já existe um backup com o nome ' + name + '. Escolha outro nome.');
      e.status = 409;
      throw e;
    }
    const dataBase = path.basename(DATA_DIR);
    const projBase = path.basename(PROJECTS_DIR);
    const args = [
      '-czf', dest,
      '--exclude=*/node_modules',
      '--exclude=*/.git',
      '--exclude=' + dataBase + '/backups',
      '--exclude=' + dataBase + '/backups/*',
      '-C', path.dirname(DATA_DIR), dataBase,
      '-C', path.dirname(PROJECTS_DIR), projBase,
    ];
    const vpsDir = path.join(ROOT, '.vps');
    if (fs.existsSync(vpsDir)) args.push('-C', ROOT, '.vps');
    const r = await run('tar', args, { timeout: 600000 });
    try { fs.chmodSync(dest, 0o600); } catch (e) {} // backup leva data/ inteiro: só o dono lê
    if (r.code !== 0) {
      try { fs.unlinkSync(dest); } catch (e) {}
      const detail = (r.stderr || r.stdout).trim().slice(0, 400);
      throw new Error('Falha ao criar o backup com tar (código ' + r.code + ')' + (detail ? ': ' + detail : '') +
        (r.error && r.error.code === 'ENOENT' ? ' — o comando tar não foi encontrado neste aparelho.' : ''));
    }
    return name;
  }

  function handleBackupsList(req, res) {
    ensureDir(BACKUPS_DIR);
    let backups = [];
    try {
      backups = fs.readdirSync(BACKUPS_DIR)
        .filter((n) => backupNameOk(n))
        .map((n) => {
          const st = fs.statSync(path.join(BACKUPS_DIR, n));
          return { name: n, sizeMB: round2(st.size / MB), createdAt: st.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch (e) {}
    send(res, 200, { backups });
  }

  async function handleBackupCreate(req, res, user) {
    const body = await readBody(req).catch(() => ({}));
    let name = body && typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      name = timestampName('backup-');
    } else {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name.includes('..')) {
        return send(res, 400, { error: 'Nome de backup inválido: use apenas letras, números, ponto, hífen e sublinhado.' });
      }
      if (!name.endsWith('.tar.gz')) name += '.tar.gz';
    }
    try {
      await createBackupFile(name);
    } catch (e) {
      audit(user, 'backup_create', name, 'fail', e.message);
      return send(res, e.status || 500, { error: e.message });
    }
    const st = fs.statSync(path.join(BACKUPS_DIR, name));
    audit(user, 'backup_create', name, 'ok', round2(st.size / MB) + ' MB');
    send(res, 201, { ok: true, backup: { name, sizeMB: round2(st.size / MB), createdAt: st.mtime.toISOString() } });
  }

  function handleBackupDownload(req, res, name) {
    if (!backupNameOk(name)) return send(res, 400, { error: 'Nome de backup inválido.' });
    const file = path.join(BACKUPS_DIR, name);
    let st;
    try { st = fs.statSync(file); } catch (e) {
      return send(res, 404, { error: 'Backup não encontrado: ' + name });
    }
    if (!st.isFile()) return send(res, 404, { error: 'Backup não encontrado: ' + name });
    res.writeHead(200, Object.assign({}, sec && sec.SECURITY_HEADERS, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="' + name + '"',
      'Content-Length': st.size,
    }));
    const stream = fs.createReadStream(file);
    stream.on('error', () => { try { res.destroy(); } catch (e) {} });
    stream.pipe(res);
  }

  function handleBackupDelete(req, res, user, name) {
    if (!backupNameOk(name)) return send(res, 400, { error: 'Nome de backup inválido.' });
    const file = path.join(BACKUPS_DIR, name);
    try { fs.unlinkSync(file); } catch (e) {
      if (e.code === 'ENOENT') return send(res, 404, { error: 'Backup não encontrado: ' + name });
      return send(res, 500, { error: 'Falha ao apagar o backup: ' + e.message });
    }
    audit(user, 'backup_delete', name, 'ok');
    send(res, 200, { ok: true });
  }

  async function handleBackupRestore(req, res, user, name) {
    if (!backupNameOk(name)) return send(res, 400, { error: 'Nome de backup inválido.' });
    const body = await readBody(req).catch(() => ({}));
    if (!body || body.confirm !== true) {
      return send(res, 400, { error: 'Restauração exige confirmação explícita: envie {"confirm": true}. Nada foi alterado.' });
    }
    const file = path.join(BACKUPS_DIR, name);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'Backup não encontrado: ' + name });

    // 1) Snapshot de segurança do estado atual antes de mexer em qualquer coisa.
    let snapshot;
    try {
      snapshot = await createBackupFile(timestampName('pre-restore-'));
    } catch (e) {
      audit(user, 'backup_restore', name, 'fail', 'snapshot pré-restauração falhou: ' + e.message);
      return send(res, 500, { error: 'Não foi possível criar o snapshot de segurança antes de restaurar, então nada foi alterado. ' + e.message });
    }

    // 2) Confere as entradas do arquivo (nada de caminho absoluto nem ../).
    const list = await run('tar', ['-tzf', file], { timeout: 120000 });
    if (list.code !== 0) {
      audit(user, 'backup_restore', name, 'fail', 'arquivo ilegível');
      return send(res, 400, { error: 'O arquivo de backup está ilegível ou corrompido. Nada foi alterado; snapshot de segurança: ' + snapshot });
    }
    for (const entry of list.stdout.split('\n')) {
      const e = entry.trim();
      if (!e) continue;
      if (e.startsWith('/') || e.split('/').includes('..')) {
        audit(user, 'backup_restore', name, 'fail', 'entrada perigosa no arquivo: ' + e.slice(0, 120));
        return send(res, 400, { error: 'O backup contém um caminho perigoso (' + e.slice(0, 120) + ') e foi recusado. Nada foi alterado.' });
      }
    }

    // 3) Extrai para uma pasta temporária de staging.
    const rand = crypto.randomBytes(6).toString('hex');
    const staging = path.join(ROOT, '.restore-staging-' + rand);
    const oldDir = path.join(ROOT, '.restore-old-' + rand);
    const keepBackups = path.join(ROOT, '.backups-keep-' + rand);
    ensureDir(staging);
    const extract = await run('tar', ['-xzf', file, '--no-same-owner', '-C', staging], { timeout: 600000 });
    if (extract.code !== 0) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
      audit(user, 'backup_restore', name, 'fail', 'extração falhou');
      return send(res, 500, {
        error: 'Falha ao extrair o backup: ' + (extract.stderr || '').trim().slice(0, 300) +
          '. Nada foi alterado (a extração era numa pasta temporária). Snapshot de segurança: ' + snapshot,
      });
    }

    // 4) Troca data/, projects/ e .vps/ pelo conteúdo restaurado.
    //    A pasta de backups NUNCA é apagada: ela é guardada e devolvida.
    const dataBase = path.basename(DATA_DIR);
    const projBase = path.basename(PROJECTS_DIR);
    const swaps = [
      { staged: path.join(staging, dataBase), target: DATA_DIR },
      { staged: path.join(staging, projBase), target: PROJECTS_DIR },
      { staged: path.join(staging, '.vps'), target: path.join(ROOT, '.vps') },
    ].filter((s) => fs.existsSync(s.staged));
    if (!swaps.length) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
      audit(user, 'backup_restore', name, 'fail', 'backup sem data/projects/.vps');
      return send(res, 400, { error: 'Este backup não contém data/, projects/ nem .vps/. Nada foi alterado.' });
    }

    ensureDir(oldDir);
    let movedBackups = false;
    try {
      if (fs.existsSync(BACKUPS_DIR)) {
        fs.renameSync(BACKUPS_DIR, keepBackups);
        movedBackups = true;
      }
      for (const s of swaps) {
        const oldPath = path.join(oldDir, path.basename(s.target) + '-' + crypto.randomBytes(3).toString('hex'));
        if (fs.existsSync(s.target)) fs.renameSync(s.target, oldPath);
        ensureDir(path.dirname(s.target));
        fs.renameSync(s.staged, s.target);
      }
      // Devolve a pasta de backups para dentro do data/ restaurado.
      ensureDir(DATA_DIR);
      const restoredBackups = path.join(DATA_DIR, 'backups');
      if (fs.existsSync(restoredBackups)) fs.rmSync(restoredBackups, { recursive: true, force: true });
      if (movedBackups) fs.renameSync(keepBackups, restoredBackups);
      else ensureDir(restoredBackups);
    } catch (e) {
      // Rollback de melhor esforço: devolve os backups e avisa onde ficou o estado anterior.
      try {
        ensureDir(DATA_DIR);
        if (movedBackups && fs.existsSync(keepBackups) && !fs.existsSync(path.join(DATA_DIR, 'backups'))) {
          fs.renameSync(keepBackups, path.join(DATA_DIR, 'backups'));
        }
      } catch (e2) {}
      audit(user, 'backup_restore', name, 'fail', 'troca de pastas falhou: ' + e.message);
      return send(res, 500, {
        error: 'Falha durante a troca das pastas restauradas: ' + e.message +
          '. O estado anterior ficou guardado em ' + oldDir + ' e o snapshot completo é ' + snapshot +
          ' (em data/backups). Restaure o snapshot ou mova as pastas de volta manualmente.',
      });
    }
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (e) {}
    // O banco aberto em memória aponta para o arquivo antigo (movido/apagado):
    // sem reiniciar, toda escrita falha com "readonly database". Reinicia
    // sozinho, igual à atualização, para reler o banco restaurado.
    try { audit(user, 'backup_restore', name, 'ok', 'snapshot pré-restauração: ' + snapshot); } catch (e) {}
    const canRestart = typeof ctx.requestRestart === 'function';
    send(res, 200, {
      ok: true,
      snapshot,
      restarting: canRestart,
      note: canRestart
        ? 'Backup restaurado. O servidor está reiniciando sozinho para reler o banco — aguarde alguns segundos e recarregue a página.'
        : 'Backup restaurado. Reinicie o servidor da VPS para ele reler o banco de dados e as configurações restauradas.',
    });
    if (canRestart) {
      setTimeout(() => {
        try { ctx.requestRestart(); } catch (e) {
          console.error('[restore] backup restaurado, mas o reinício automático falhou — reinicie o VPS manualmente.');
        }
      }, 500);
    }
  }

  // =====================================================================
  // SSH — GET /api/ssh, chaves autorizadas, start/stop do sshd
  // =====================================================================
  const SSH_KEY_TYPES = [
    'ssh-rsa', 'ssh-ed25519', 'ssh-dss',
    'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
    'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com',
  ];

  function sshDir() {
    const home = process.env.HOME || os.homedir();
    return path.join(home, '.ssh');
  }
  function authorizedKeysFile() {
    return path.join(sshDir(), 'authorized_keys');
  }

  // Fingerprint no formato do OpenSSH: SHA256:<base64 sem padding>.
  function keyFingerprint(blobB64) {
    const blob = Buffer.from(blobB64, 'base64');
    const hash = crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
    return 'SHA256:' + hash;
  }

  // Valida uma linha de chave pública OpenSSH. Retorna {type, blob, comment} ou null.
  function parsePublicKey(line) {
    if (typeof line !== 'string') return null;
    const trimmed = line.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) return null;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) return null;
    const [type, blob] = parts;
    if (!SSH_KEY_TYPES.includes(type)) return null;
    if (!/^[A-Za-z0-9+/]+={0,3}$/.test(blob)) return null;
    let decoded;
    try { decoded = Buffer.from(blob, 'base64'); } catch (e) { return null; }
    if (decoded.length < 8) return null;
    // O blob começa com uint32 (big-endian) + nome do tipo; precisa bater.
    const len = decoded.readUInt32BE(0);
    if (len <= 0 || 4 + len > decoded.length) return null;
    if (decoded.slice(4, 4 + len).toString('utf8') !== type) return null;
    return { type, blob, comment: parts.slice(2).join(' ') };
  }

  function readAuthorizedKeys() {
    const keys = [];
    let raw = '';
    try { raw = fs.readFileSync(authorizedKeysFile(), 'utf8'); } catch (e) { return keys; }
    for (const line of raw.split('\n')) {
      const parsed = parsePublicKey(line);
      if (!parsed) continue;
      keys.push({
        fingerprint: keyFingerprint(parsed.blob),
        comment: parsed.comment || '',
        type: parsed.type,
      });
    }
    return keys;
  }

  function sshdStatus() {
    let running = false;
    try {
      for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const comm = fs.readFileSync('/proc/' + name + '/comm', 'utf8').trim();
          if (comm === 'sshd') { running = true; break; }
        } catch (e) {}
      }
    } catch (e) {}
    let port = null;
    if (running) {
      const listening = listPorts().filter((p) => p.proto.startsWith('tcp') && p.state === 'LISTEN');
      if (listening.some((p) => p.port === 8022)) port = 8022;
      else if (listening.some((p) => p.port === 22)) port = 22;
    }
    return { running, port };
  }

  function handleSshGet(req, res) {
    const { running, port } = sshdStatus();
    send(res, 200, {
      running,
      port,
      authorizedKeys: readAuthorizedKeys(),
      note: running
        ? 'Servidor SSH (sshd) rodando' + (port ? ' na porta ' + port : ' (porta não identificada)') + '.'
        : 'Servidor SSH parado. No Termux: instale com "pkg install openssh" e inicie — ele escuta na porta 8022.',
    });
  }

  async function handleSshKeyAdd(req, res, user) {
    const body = await readBody(req).catch(() => ({}));
    const parsed = parsePublicKey(body && body.publicKey);
    if (!parsed) {
      return send(res, 400, { error: 'Chave pública inválida. Cole uma linha no formato OpenSSH, ex.: "ssh-ed25519 AAAAC3... comentario".' });
    }
    const dir = sshDir();
    const file = authorizedKeysFile();
    ensureDir(dir, 0o700);
    try { fs.chmodSync(dir, 0o700); } catch (e) {}
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {}
    for (const line of raw.split('\n')) {
      const existing = parsePublicKey(line);
      if (existing && existing.blob === parsed.blob) {
        return send(res, 200, { ok: true, alreadyExists: true, fingerprint: keyFingerprint(parsed.blob) });
      }
    }
    const line = parsed.type + ' ' + parsed.blob + (parsed.comment ? ' ' + parsed.comment : '') + '\n';
    fs.appendFileSync(file, (raw && !raw.endsWith('\n') ? '\n' : '') + line, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) {}
    const fingerprint = keyFingerprint(parsed.blob);
    audit(user, 'ssh_key_add', fingerprint, 'ok', parsed.type + (parsed.comment ? ' ' + parsed.comment : ''));
    send(res, 201, { ok: true, fingerprint });
  }

  function handleSshKeyRemove(req, res, user, fingerprintRaw) {
    let wanted = fingerprintRaw;
    try { wanted = decodeURIComponent(fingerprintRaw); } catch (e) {}
    const normalize = (fp) => fp.replace(/^SHA256:/i, '').replace(/=+$/, '');
    const file = authorizedKeysFile();
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
      return send(res, 404, { error: 'Nenhuma chave autorizada encontrada.' });
    }
    const lines = raw.split('\n');
    const kept = [];
    let removed = null;
    for (const line of lines) {
      const parsed = parsePublicKey(line);
      if (parsed && normalize(keyFingerprint(parsed.blob)) === normalize(wanted)) {
        removed = keyFingerprint(parsed.blob);
        continue;
      }
      kept.push(line);
    }
    if (!removed) return send(res, 404, { error: 'Chave com esse fingerprint não encontrada.' });
    fs.writeFileSync(file, kept.join('\n'), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (e) {}
    audit(user, 'ssh_key_remove', removed, 'ok');
    send(res, 200, { ok: true, fingerprint: removed });
  }

  async function handleSshStart(req, res, user) {
    const before = sshdStatus();
    if (before.running) {
      return send(res, 200, { ok: true, running: true, port: before.port, note: 'O sshd já estava rodando.' });
    }
    const r = await run('sshd', [], { timeout: 15000 });
    if (r.error && r.error.code === 'ENOENT') {
      audit(user, 'ssh_start', 'sshd', 'fail', 'sshd não instalado');
      return send(res, 503, { ok: false, error: 'O servidor SSH (sshd) não está instalado neste aparelho. No Termux, instale com "pkg install openssh".' });
    }
    // Dá um instante para o daemon subir e escutar a porta.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const after = sshdStatus();
    if (after.running) {
      audit(user, 'ssh_start', 'sshd', 'ok', 'porta ' + (after.port || '?'));
      return send(res, 200, { ok: true, running: true, port: after.port });
    }
    audit(user, 'ssh_start', 'sshd', 'fail', (r.stderr || '').trim().slice(0, 200));
    send(res, 500, {
      ok: false,
      error: 'O sshd não subiu.' + ((r.stderr || '').trim() ? ' Saída: ' + r.stderr.trim().slice(0, 300) : ' Verifique se as chaves do servidor existem (ssh-keygen -A).'),
    });
  }

  async function handleSshStop(req, res, user) {
    const before = sshdStatus();
    if (!before.running) {
      return send(res, 200, { ok: true, running: false, note: 'O sshd já estava parado.' });
    }
    const r = await run('pkill', ['-x', 'sshd'], { timeout: 15000 });
    if (r.error && r.error.code === 'ENOENT') {
      audit(user, 'ssh_stop', 'sshd', 'fail', 'pkill não encontrado');
      return send(res, 503, { ok: false, error: 'Comando pkill não encontrado neste aparelho; pare o sshd manualmente.' });
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    const after = sshdStatus();
    if (!after.running) {
      audit(user, 'ssh_stop', 'sshd', 'ok');
      return send(res, 200, { ok: true, running: false });
    }
    audit(user, 'ssh_stop', 'sshd', 'fail', 'sshd continua rodando');
    send(res, 500, { ok: false, error: 'O sshd continua rodando mesmo após o pkill (permissão?).' });
  }

  // =====================================================================
  // Roteador
  // =====================================================================
  loadSchedules();
  const tick = setInterval(cronTick, 20000);
  if (tick.unref) tick.unref();

  return async function systemRoutes(req, res, url, authUser) {
    const method = req.method;
    const pathname = url.pathname;
    let m;

    // Tabela de rotas: [método, regex, handler]
    const routes = [
      ['GET', /^\/api\/monitor$/, () => handleMonitor(req, res)],
      ['GET', /^\/api\/processes$/, () => handleProcesses(req, res)],
      ['POST', /^\/api\/processes\/(\d+)\/kill$/, (mm) => handleKill(req, res, authUser, mm[1])],
      ['GET', /^\/api\/ports$/, () => handlePorts(req, res)],
      ['GET', /^\/api\/packages$/, () => handlePackages(req, res)],
      ['POST', /^\/api\/packages\/install$/, () => handlePackageChange(req, res, authUser, 'install')],
      ['POST', /^\/api\/packages\/remove$/, () => handlePackageChange(req, res, authUser, 'remove')],
      ['GET', /^\/api\/cron$/, () => handleCronList(req, res)],
      ['POST', /^\/api\/cron$/, () => handleCronCreate(req, res, authUser)],
      ['PUT', /^\/api\/cron\/([A-Za-z0-9_-]+)$/, (mm) => handleCronUpdate(req, res, authUser, mm[1])],
      ['DELETE', /^\/api\/cron\/([A-Za-z0-9_-]+)$/, (mm) => handleCronDelete(req, res, authUser, mm[1])],
      ['POST', /^\/api\/cron\/([A-Za-z0-9_-]+)\/run$/, (mm) => handleCronRun(req, res, authUser, mm[1])],
      ['GET', /^\/api\/backups$/, () => handleBackupsList(req, res)],
      ['POST', /^\/api\/backups$/, () => handleBackupCreate(req, res, authUser)],
      ['GET', /^\/api\/backups\/([^/]+)\/download$/, (mm) => handleBackupDownload(req, res, safeDecode(mm[1]))],
      ['POST', /^\/api\/backups\/([^/]+)\/restore$/, (mm) => handleBackupRestore(req, res, authUser, safeDecode(mm[1]))],
      ['DELETE', /^\/api\/backups\/([^/]+)$/, (mm) => handleBackupDelete(req, res, authUser, safeDecode(mm[1]))],
      ['GET', /^\/api\/ssh$/, () => handleSshGet(req, res)],
      ['POST', /^\/api\/ssh\/keys$/, () => handleSshKeyAdd(req, res, authUser)],
      ['DELETE', /^\/api\/ssh\/keys\/(.+)$/, (mm) => handleSshKeyRemove(req, res, authUser, mm[1])],
      ['POST', /^\/api\/ssh\/start$/, () => handleSshStart(req, res, authUser)],
      ['POST', /^\/api\/ssh\/stop$/, () => handleSshStop(req, res, authUser)],
    ];

    function safeDecode(s) {
      try { return decodeURIComponent(s); } catch (e) { return s; }
    }

    for (const [routeMethod, regex, handler] of routes) {
      if (method !== routeMethod) continue;
      m = pathname.match(regex);
      if (!m) continue;
      // Todas as rotas deste módulo são só de admin.
      if (!requireAdmin(authUser, res, pathname)) return true;
      await handler(m);
      return true;
    }
    return false;
  };
}

module.exports = { createRoutes };
