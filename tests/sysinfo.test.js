'use strict';
// tests/sysinfo.test.js — RAM livre/total separado de armazenamento
// livre/total, valores reais Android (/proc/meminfo + statfs da partição
// de dados). Rodar: node --test tests/sysinfo.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sysinfo = require('../services/sysinfo');
const { createRoutes } = require('../services/system');

// Amostra tipo Redmi A2 (3 GB RAM): MemFree pequeno, MemAvailable maior.
const MEMINFO = [
  'MemTotal:        3145728 kB',
  'MemFree:          262144 kB',
  'MemAvailable:    1048576 kB',
  'Buffers:           65536 kB',
  'Cached:           524288 kB',
  'SwapTotal:       1048576 kB',
  'SwapFree:        1048576 kB',
].join('\n');

test('meminfo: free=MemFree, available=MemAvailable, usados=total-available', () => {
  const m = sysinfo.parseMeminfo(MEMINFO);
  assert.equal(m.totalMB, 3072);
  assert.equal(m.freeMB, 256);        // MemFree, NÃO o available
  assert.equal(m.availableMB, 1024);  // MemAvailable
  assert.equal(m.usedMB, 2048);
  assert.equal(m.percent, 66.67);
  assert.equal(m.source, 'proc-meminfo');
  assert.notEqual(m.freeMB, m.availableMB);
});

test('meminfo sem MemAvailable estima livre+buffers+cached; lixo vira null', () => {
  const m = sysinfo.parseMeminfo('MemTotal: 1048576 kB\nMemFree: 131072 kB\nBuffers: 65536 kB\nCached: 262144 kB\n');
  assert.equal(m.totalMB, 1024);
  assert.equal(m.freeMB, 128);
  assert.equal(m.availableMB, 448);
  assert.equal(m.usedMB, 576);
  assert.equal(sysinfo.parseMeminfo('sem numeros'), null);
  assert.equal(sysinfo.parseMeminfo(null), null);
});

test('memoryInfo sem /proc cai pra os.* e declara source=os', () => {
  const m = sysinfo.memoryInfo({
    readFileSync() { throw new Error('sem proc'); },
    totalmem: () => 4 * 1024 * 1048576,
    freemem: () => 1024 * 1048576,
  });
  assert.deepEqual(
    { t: m.totalMB, f: m.freeMB, a: m.availableMB, u: m.usedMB, p: m.percent, s: m.source },
    { t: 4096, f: 1024, a: 1024, u: 3072, p: 75, s: 'os' });
});

// Partição de dados de aparelho 32 GB: ~25 GiB utilizáveis, 10 GiB livres.
// bfree > bavail (blocos reservados): usados = total - bavail, soma fecha.
const STATFS_32GB = { bsize: 4096, frsize: 4096, blocks: 6553600, bfree: 2700000, bavail: 2621440 };

test('statfs: armazenamento total/livre/usados fecham a conta', () => {
  const s = sysinfo.parseStatfs(STATFS_32GB, '/data/user/0/app/files/vps/data');
  assert.equal(s.totalMB, 25600);
  assert.equal(s.freeMB, 10240);
  assert.equal(s.usedMB, 15360);
  assert.equal(s.usedMB + s.freeMB, s.totalMB);
  assert.equal(s.percent, 60);
  assert.equal(s.path, '/data/user/0/app/files/vps/data');
  assert.equal(s.source, 'statfs');
  assert.equal(sysinfo.parseStatfs({ blocks: 0, bsize: 4096, bavail: 0 }, '/x'), null);
  assert.equal(sysinfo.parseStatfs(null, '/x'), null);
});

test('df: parse usa Available como livre e fecha a conta', () => {
  const out = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
    '/dev/block/dm-47 26214400 15728640 10485760 60% /data\n';
  const s = sysinfo.parseDf(out, '/data');
  assert.equal(s.totalMB, 25600);
  assert.equal(s.freeMB, 10240);
  assert.equal(s.usedMB, 15360);
  assert.equal(s.percent, 60);
  assert.equal(s.source, 'df');
  assert.equal(sysinfo.parseDf('lixo', '/data'), null);
});

test('storageInfo: pula caminho que falha, usa o próximo; sem statfs usa df', async () => {
  const s = await sysinfo.storageInfo(['/nao/existe', '/data'], {
    statfsSync(p) {
      if (p === '/nao/existe') { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return STATFS_32GB;
    },
  });
  assert.equal(s.path, '/data');
  assert.equal(s.totalMB, 25600);

  const viaDf = await sysinfo.storageInfo(['/data'], {
    statfsSync() { throw new Error('sem statfs'); },
    runDf: async (p) => sysinfo.parseDf(
      'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 26214400 1 10485760 60% /data\n', p),
  });
  assert.equal(viaDf.source, 'df');
  assert.equal(viaDf.freeMB, 10240);

  const none = await sysinfo.storageInfo(['/nada'], {
    statfsSync() { throw new Error('x'); },
    runDf: async () => null,
  });
  assert.equal(none.totalMB, 0);
  assert.equal(none.source, 'none');
});

test('RAM e armazenamento nunca se misturam nos números da amostra', () => {
  const ram = sysinfo.parseMeminfo(MEMINFO);
  const storage = sysinfo.parseStatfs(STATFS_32GB, '/data');
  assert.ok(storage.totalMB > ram.totalMB * 8); // 25 GiB disco vs 3 GiB RAM
  assert.ok(ram.availableMB <= ram.totalMB && ram.freeMB <= ram.availableMB);
});

test('GET /api/monitor: memory (RAM) e storage/disk (disco) separados e completos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-sysinfo-'));
  const ctx = {
    ROOT: dir, PROJECTS_DIR: path.join(dir, 'projects'),
    DATA_DIR: path.join(dir, 'data'), LOGS_DIR: path.join(dir, 'logs'),
    send(res, code, obj) { res.code = code; res.body = obj; },
    async readBody() { return {}; },
    requireAdmin(user, res) {
      if (user && user.role === 'admin') return true;
      res.code = 403; res.body = { error: 'acesso negado' };
      return false;
    },
    audit() {}, sec: {},
  };
  fs.mkdirSync(ctx.DATA_DIR, { recursive: true });
  const handler = createRoutes(ctx);
  const res = {};
  const handled = await handler(
    { method: 'GET', headers: {} }, res,
    new URL('http://x/api/monitor'), { username: 'admin', role: 'admin' });
  assert.equal(handled, true);
  assert.equal(res.code, 200);
  const { memory, storage, disk } = res.body;
  for (const k of ['totalMB', 'freeMB', 'availableMB', 'usedMB', 'percent']) {
    assert.equal(typeof memory[k], 'number', 'memory.' + k);
  }
  for (const k of ['totalMB', 'freeMB', 'usedMB', 'percent', 'path']) {
    assert.ok(k in storage, 'storage.' + k);
  }
  assert.deepEqual(disk, storage); // nome antigo = mesmo objeto
  assert.ok(memory.totalMB > 0 && storage.totalMB > 0);
  assert.ok(memory.usedMB + memory.availableMB - memory.totalMB < 0.02);
  assert.ok(storage.usedMB + storage.freeMB - storage.totalMB < 0.02);
  assert.ok(memory.percent >= 0 && memory.percent <= 100);
  assert.ok(storage.percent >= 0 && storage.percent <= 100);
  assert.equal(storage.path, ctx.DATA_DIR);
});

test('lanAddresses: Wi-Fi 192.168 primeiro, loopback/link-local fora, CGNAT por último', () => {
  const list = sysinfo.lanAddresses({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    wlan0: [{ address: '192.168.1.50', family: 'IPv4', internal: false },
            { address: 'fe80::1', family: 'IPv6', internal: false }],
    eth0: [{ address: '169.254.9.9', family: 'IPv4', internal: false }],
    tun0: [{ address: '100.80.1.2', family: 'IPv4', internal: false }],
    rmnet0: [{ address: '10.20.30.40', family: 'IPv4', internal: false }],
  });
  assert.deepEqual(list.map((x) => x.address), ['192.168.1.50', '10.20.30.40', '100.80.1.2']);
  assert.equal(list[0].interface, 'wlan0');
  assert.deepEqual(sysinfo.lanAddresses({}), []);
});
