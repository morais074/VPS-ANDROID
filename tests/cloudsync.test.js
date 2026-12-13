'use strict';
// Cloud sync da VPS: aparelho A sincroniza estado criptografado para um
// Supabase fake (PostgREST em memória), aparelho B novo importa o código
// de recuperação e restaura. Garante: segredo nunca sobe (nem arquivo de
// segredo, nem chave dentro do estado JSON — limpa da cópia, hash/salt/
// publishable ficam), restore no mesmo aparelho preserva a chave local,
// aparelho novo recebe '' e reconecta, JSON inválido cancela o sync,
// código errado não toca em nada, conflito 409 + force, hash igual não
// reenvia, retenção de 5 snapshots, persistência ao fechar/reabrir.
const fs = require('fs'); const os = require('os'); const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const assert = require('assert');
const { createCloudSync, keyToRecoveryCode, recoveryCodeToKey } = require('../services/cloudsync');

let n = 0; const ok = (c, m) => { assert(c, m); n++; console.log('PASS', m); };
const ANON = 'anon-key-fake-1234567890';
const SERVICE = 'service-role-key-fake-0987654321';
// Chaves falsas DENTRO do estado JSON (Fábrica server-data, Quadro saas):
// nenhuma pode aparecer no snapshot/manifesto/status nem no aparelho novo.
const STATE_SECRETS = [
  'sk_live_fabrica_falsa_123', 'SEGREDO-ACCESS-XYZ', 'SEGREDO-API-XYZ',
  'whsec_falso_123', 'SEGREDO-AI-XYZ', 'SEGREDO-OAUTH-ACCESS',
  'SEGREDO-OAUTH-REFRESH', 'SEGREDO-OAUTH-ID', 'SEGREDO-WEBHOOK-XYZ',
  'sk_test_solto_falso', 'ghp_solto_falso123', 'senha-pura-xyz',
  'xoxb-falso-123', 'sb_secret_falso123', 'github_pat_falso123',
  'AKIA1234567890ABCDEF', 'SEGREDO-PEM-XYZ', 'sk_live_quadro_falsa_456',
  'SEGREDO-LOCAL-SERVER',
];
const SECRET_VALUES = ['SEGREDO-CHAVE-IA-XYZ', 'SEGREDO-TOKEN-BOT-XYZ', 'SEGREDO-ENV-XYZ', SERVICE,
  ...STATE_SECRETS];

// ---------- Supabase fake (PostgREST das 2 tabelas) ----------
function makeFakeSupabase() {
  const snapshots = new Map(); // id -> row
  const chunks = new Map(); // snapshot_id|idx -> row
  const calls = [];
  const eqVal = (params, name) => {
    const v = params.get(name);
    return v && v.startsWith('eq.') ? v.slice(3) : null;
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const table = u.pathname.split('/rest/v1/')[1];
    const method = (init && init.method) || 'GET';
    calls.push({ table, method, url });
    const body = init && init.body ? JSON.parse(init.body) : null;
    const reply = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (table === 'vps_state_snapshots') {
      if (method === 'POST') { snapshots.set(body.id, body); return reply(201, null); }
      if (method === 'DELETE') { snapshots.delete(eqVal(u.searchParams, 'id')); return reply(200, null); }
      if (method === 'GET') {
        let rows = [...snapshots.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
        const id = eqVal(u.searchParams, 'id');
        if (id) rows = rows.filter((r) => r.id === id);
        const limit = Number(u.searchParams.get('limit') || 1000);
        return reply(200, rows.slice(0, limit));
      }
    }
    if (table === 'vps_state_chunks') {
      if (method === 'POST') {
        for (const row of Array.isArray(body) ? body : [body]) {
          chunks.set(row.snapshot_id + '|' + row.idx, row);
        }
        return reply(201, null);
      }
      if (method === 'DELETE') {
        const sid = eqVal(u.searchParams, 'snapshot_id');
        for (const k of [...chunks.keys()]) if (k.startsWith(sid + '|')) chunks.delete(k);
        return reply(200, null);
      }
      if (method === 'GET') {
        const sid = eqVal(u.searchParams, 'snapshot_id');
        let rows = [...chunks.values()].filter((r) => r.snapshot_id === sid)
          .sort((a, b) => a.idx - b.idx);
        const offset = Number(u.searchParams.get('offset') || 0);
        const limit = Number(u.searchParams.get('limit') || 1000);
        return reply(200, rows.slice(offset, offset + limit));
      }
    }
    return reply(404, { message: 'relation "' + table + '" does not exist' });
  };
  return { fetchImpl, snapshots, chunks, calls };
}

// ---------- aparelho simulado ----------
let nowMs = Date.now();
function makeDevice(fake, deviceId, label, supabase) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-cloudsync-'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(root, '.vps'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'accountsync.json'), JSON.stringify({
    supabase: supabase === undefined
      ? { url: 'https://abc.supabase.co', anonKey: ANON, serviceKey: SERVICE }
      : supabase,
    device: { deviceId, label, fingerprint: 'f'.repeat(64) },
  }), { mode: 0o600 });
  const audits = [];
  let last = null; let restarts = 0;
  const ctx = {
    send: (res, code, obj) => { last = { code, obj }; },
    readBody: async (req) => req._body || {},
    requireAdmin: (u, res) => {
      if (u && u.role === 'admin') return true;
      ctx.send(res, 403, { error: 'acesso negado pela política' });
      return false;
    },
    audit: (u, action, target, result, detail) => audits.push({ action, target, result, detail }),
    ROOT: root,
    DATA_DIR: path.join(root, 'data'),
    PROJECTS_DIR: path.join(root, 'projects'),
    requestRestart: () => { restarts++; },
  };
  const svc = createCloudSync(ctx, { fetchImpl: fake.fetchImpl, now: () => nowMs });
  const admin = { id: 1, username: 'wenderson', role: 'admin' };
  const call = async (method, pathname, body, user) => {
    last = null;
    const req = { method, headers: {}, _body: body, socket: {} };
    const handled = await svc.handler(req, {}, new URL('http://x' + pathname), user === undefined ? admin : user);
    return { handled, ...last };
  };
  const write = (rel, content) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
  };
  const read = (rel) => fs.readFileSync(path.join(root, rel));
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  return { svc, root, call, write, read, exists, audits, restarts: () => restarts };
}

(async () => {
  const fake = makeFakeSupabase();
  const A = makeDevice(fake, 'vps_aparelho_a', 'Emulador (antigo)');

  // Estado do aparelho A: contas no banco, Fábrica, Quadro, bot, segredos.
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(A.root, 'data', 'vps.db'));
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT);"
    + "INSERT INTO users VALUES (1, 'wenderson', 'scrypt$hash-fake-nao-e-senha'); VACUUM;");
  db.close();
  A.write('data/settings.json', JSON.stringify({ tema: 'claro', cor: '#7c3aed' }));
  A.write('data/keys.json', JSON.stringify({ openai: 'SEGREDO-CHAVE-IA-XYZ' }));
  A.write('data/updates-signing-key.json', JSON.stringify({ k: 'SEGREDO-CHAVE-IA-XYZ' }));
  A.write('.vps/config.json', JSON.stringify({ tunnel: 'fixo' }));
  A.write('projects/fabrica/server-data.json', JSON.stringify({
    cor: 'roxo', bot: { nome: 'BotPromo', ativo: true }, contas: ['@conta1'],
    stripeConfig: { secretKey: 'sk_live_fabrica_falsa_123', publishableKey: 'pk_live_publica_ok' },
    commerceConfig: { accessToken: 'SEGREDO-ACCESS-XYZ', apiKey: 'SEGREDO-API-XYZ', webhookSecret: 'whsec_falso_123' },
    aiProviders: [{ nome: 'provedor', apiKey: 'SEGREDO-AI-XYZ' }],
    oauth: { accessToken: 'SEGREDO-OAUTH-ACCESS', refreshToken: 'SEGREDO-OAUTH-REFRESH', idToken: 'SEGREDO-OAUTH-ID' },
    discordWebhookUrl: 'https://discord.com/api/webhooks/123/SEGREDO-WEBHOOK-XYZ',
    nota: 'chave solta sk_test_solto_falso e ghp_solto_falso123',
    soltos: {
      a: 'xoxb-falso-123', b: 'sb_secret_falso123', c: 'github_pat_falso123',
      d: 'AKIA1234567890ABCDEF',
      privateKey: '-----BEGIN PRIVATE KEY-----\nSEGREDO-PEM-XYZ\n-----END PRIVATE KEY-----',
    },
    usuario: {
      password: 'senha-pura-xyz', passwordHash: 'scrypt$hash-preservar',
      salt: 'salt-preservar', publicKey: 'publica-preservar',
    },
  }));
  A.write('projects/fabrica/data/bots/bot1/config.json', JSON.stringify({ nicho: 'calças' }));
  A.write('projects/fabrica/data/bots/bot1/secrets.json', JSON.stringify({ token: 'SEGREDO-TOKEN-BOT-XYZ' }));
  A.write('projects/fabrica/data/node_modules/x/index.js', 'module.exports = "NAO-VIAJA";');
  A.write('projects/fabrica/data/big.bin', Buffer.alloc(25 * 1024 * 1024 + 1, 7));
  // mídia do usuário + servidores locais (auditoria: fora do snapshot antes)
  A.write('projects/fabrica/public/uploads/production/video1.mp4', Buffer.from('VIDEO-PRODUZIDO-XYZ'));
  A.write('projects/fabrica/public/uploads/backgrounds/fundo.png', Buffer.from('FUNDO-XYZ'));
  A.write('projects/fabrica/public/uploads/browser/print.png', Buffer.from('PRINT-SESSAO-XYZ'));
  A.write('projects/fabrica/local-servers/meu-servidor/index.js', 'console.log("servidor local");');
  // código, não estado: tsconfig com comentários não é parseado nem trava o sync
  A.write('projects/fabrica/local-servers/meu-servidor/tsconfig.json', '{ // comentario\n  "compilerOptions": {}\n}');
  A.write('projects/fabrica/local-servers/meu-servidor/config.json',
    JSON.stringify({ nome: 'meu-servidor', apiKey: 'SEGREDO-LOCAL-SERVER' }));
  A.write('projects/fabrica/local-servers/meu-servidor/node_modules/x/index.js', 'module.exports = "NAO-VIAJA";');
  // caches regeneráveis: nunca sobem
  A.write('projects/fabrica/data/clips/raw.mp4', Buffer.from('CLIP-CRU-880MB'));
  A.write('projects/fabrica/data/clips.json', JSON.stringify({ cortes: [] }));
  A.write('projects/fabrica/data/tmp/temp.bin', Buffer.from('TMP'));
  A.write('projects/fabrica/data/argos/model.bin', Buffer.from('MODELO'));
  A.write('projects/fabrica/data/tts/voz.onnx', Buffer.from('VOZ'));
  A.write('projects/fabrica/data/remotion-bundle/bundle.js', 'bundle');
  A.write('projects/fabrica/data/browser-profile/Default/Cookies', 'cookies-google');
  A.write('projects/fabrica/data/browser-profile-conta1/Default/Cookies', 'cookies-conta1');
  A.write('projects/fabrica/data/sfx/cache/efeito.mp3', Buffer.from('SFX-CACHE'));
  A.write('projects/fabrica/data/sfx/beds/trilha.mp3', Buffer.from('SFX-BED'));
  A.write('projects/quadro/server-data.json', JSON.stringify({ plano: 'master' }));
  // saas.json ~10 MB: passava do teto antigo de 8 MB e era pulado inteiro
  A.write('projects/quadro/.data/saas.json', JSON.stringify({
    boards: [{ titulo: 'Estratégia £50/dia', cards: [1, 2, 3] }],
    pagamentos: { secretKey: 'sk_live_quadro_falsa_456', publishableKey: 'pk_live_quadro_ok' },
    pad: 'x'.repeat(10 * 1024 * 1024),
  }));
  A.write('projects/quadro/.data/.env', 'TOKEN=SEGREDO-ENV-XYZ');
  A.write('projects/quadro/.data/backups/backup-ontem.json', JSON.stringify({ copia: 'redundante' }));
  const bvOld = A.write('projects/quadro/.data/board-versions/default/2026-12-11T10-00-00-000Z.json',
    JSON.stringify({ versao: 'antiga' }));
  const bvNew = A.write('projects/quadro/.data/board-versions/default/2026-12-12T10-00-00-000Z.json',
    JSON.stringify({ versao: 'recente' }));
  fs.utimesSync(bvOld, new Date('2026-12-11T10:00:00Z'), new Date('2026-12-11T10:00:00Z'));
  fs.utimesSync(bvNew, new Date('2026-12-12T10:00:00Z'), new Date('2026-12-12T10:00:00Z'));
  // estado acima do teto de 64 MB (esparso): fica fora, listado
  const hugeAbs = A.write('projects/quadro/.data/huge.json', '{}');
  fs.truncateSync(hugeAbs, 64 * 1024 * 1024 + 1);

  // guarda admin em tudo
  let r = await A.call('GET', '/api/cloudsync/status', null, { id: 2, username: 'comum', role: 'user' });
  ok(r.code === 403, 'status exige admin');
  r = await A.call('POST', '/api/cloudsync/recovery-code', {}, null);
  ok(r.code === 403, 'código de recuperação exige admin');
  r = await A.call('GET', '/api/outra-coisa/status');
  ok(r.handled === false, 'rota fora de /api/cloudsync/ não é tratada');

  // status antes do sync: pendente, segredos fora, grandes fora
  r = await A.call('GET', '/api/cloudsync/status');
  ok(r.code === 200 && r.obj.configured && r.obj.hasServiceKey && r.obj.deviceId === 'vps_aparelho_a',
    'status mostra Supabase conectado e o aparelho');
  ok(r.obj.pendingChanges === true && r.obj.tudoSalvo === false && r.obj.neverSynced === true,
    'antes do primeiro sync: pendente, nada de "tudo salvo" fingido');
  ok(r.obj.excludedSecrets.includes('data/keys.json')
    && r.obj.excludedSecrets.includes('data/accountsync.json')
    && r.obj.excludedSecrets.includes('projects/fabrica/data/bots/bot1/secrets.json')
    && r.obj.excludedSecrets.includes('projects/quadro/.data/.env')
    && r.obj.excludedSecrets.includes('data/updates-signing-key.json'),
    'segredos listados como excluídos (inclusive dentro dos projetos)');
  ok(r.obj.skipped.some((s) => s.path === 'projects/fabrica/data/big.bin' && /25 MB/.test(s.reason))
    && r.obj.skipped.some((s) => s.path.includes('node_modules')),
    'mídia >25MB e node_modules fora, listados honestamente');
  ok(!r.obj.skipped.some((s) => s.path === 'projects/quadro/.data/saas.json')
    && r.obj.snapshotBytes > 10 * 1024 * 1024 && r.obj.snapshotOverLimit === false,
    'saas.json de ~10MB entra no snapshot (teto de estado é 64MB)');
  ok(r.obj.skipped.some((s) => s.path === 'projects/quadro/.data/huge.json' && /64 MB/.test(s.reason)),
    'estado >64MB fica fora, listado com o teto');
  const skippedPaths = r.obj.skipped.map((s) => s.path);
  ok(skippedPaths.includes('projects/fabrica/data/clips')
    && skippedPaths.includes('projects/fabrica/data/tmp')
    && skippedPaths.includes('projects/fabrica/data/argos')
    && skippedPaths.includes('projects/fabrica/data/tts')
    && skippedPaths.includes('projects/fabrica/data/remotion-bundle')
    && skippedPaths.includes('projects/fabrica/data/browser-profile')
    && skippedPaths.includes('projects/fabrica/data/browser-profile-conta1')
    && skippedPaths.includes('projects/fabrica/data/sfx/cache')
    && skippedPaths.includes('projects/quadro/.data/backups')
    && skippedPaths.includes('projects/fabrica/public/uploads/browser')
    && !skippedPaths.includes('projects/fabrica/data/clips.json')
    && !skippedPaths.includes('projects/fabrica/public/uploads/production/video1.mp4'),
    'caches/browser-profile/.data/backups fora; clips.json e mídia de uploads dentro');
  ok(skippedPaths.includes('projects/quadro/.data/board-versions/default/2026-12-11T10-00-00-000Z.json')
    && !skippedPaths.includes('projects/quadro/.data/board-versions/default/2026-12-12T10-00-00-000Z.json'),
    'board-versions: só a versão mais recente de cada quadro sobe');
  ok(r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:stripeConfig.secretKey')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:commerceConfig.accessToken')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:commerceConfig.apiKey')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:commerceConfig.webhookSecret')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:aiProviders[0].apiKey')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:oauth.refreshToken')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:discordWebhookUrl')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:nota')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:soltos.privateKey')
    && r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:usuario.password')
    && r.obj.cleanedSecretFields.includes('projects/quadro/.data/saas.json:pagamentos.secretKey')
    && !r.obj.cleanedSecretFields.some((f) => /passwordHash|salt|publicKey|publishableKey/.test(f)),
    'status lista campos de chave limpos da cópia (sem hash/salt/pública/publishable)');
  ok(/apagadas da cópia/.test(r.obj.limites) && /reconecte no aparelho novo/.test(r.obj.limites)
    && /Trocar só uma chave não gera pendência/.test(r.obj.limites),
    'limites honestos: chave no estado é limpa, reconecta no novo, trocar só chave não gera pendência');
  ok(!JSON.stringify(r.obj).includes(SERVICE) && !JSON.stringify(r.obj).includes(ANON)
    && STATE_SECRETS.every((s) => !JSON.stringify(r.obj).includes(s)),
    'status nunca devolve chave nenhuma (Supabase nem do estado)');

  // código de recuperação
  r = await A.call('POST', '/api/cloudsync/recovery-code', {});
  const recoveryCode = r.obj.recoveryCode;
  ok(/^MORAIS(-[A-Z2-7]{4}){13}$/.test(recoveryCode), 'código de recuperação agrupado e copiável');
  ok(r.obj.qrSvg && r.obj.qrSvg.includes('<svg'), 'QR do código de recuperação gerado');
  const mode = (fs.statSync(path.join(A.root, 'data', 'cloudsync.json')).mode & 0o777).toString(8);
  ok(mode === '600', 'cloudsync.json (chave de sync) em modo 600');

  // sync de verdade
  nowMs += 1000;
  r = await A.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.code === 200 && r.obj.ok && r.obj.skipped === false && r.obj.files >= 7,
    'sync-now sobe snapshot (' + r.obj.files + ' arquivos)');
  ok(r.obj.cleanedSecretFields.includes('projects/fabrica/server-data.json:stripeConfig.secretKey')
    && STATE_SECRETS.every((s) => !JSON.stringify(r.obj).includes(s)),
    'resposta do sync lista campos limpos sem vazar valor');
  ok(r.obj.status.tudoSalvo === true && r.obj.status.pendingChanges === false,
    'depois do sync: tudo salvo, sem pendência');
  r = await A.call('GET', '/api/cloudsync/snapshots');
  ok(r.obj.snapshots.length === 1 && r.obj.snapshots[0].deviceId === 'vps_aparelho_a'
    && r.obj.snapshots[0].deviceLabel === 'Emulador (antigo)',
    'lista de snapshots mostra aparelho de origem');
  const blob = Buffer.concat([...fake.chunks.values()]
    .sort((a, b) => a.idx - b.idx).map((c) => Buffer.from(c.data, 'base64')));
  ok([...fake.chunks.values()].every((c) => Buffer.from(c.data, 'base64').length <= 400 * 1024),
    'pedaços de no máximo 400KB crus');
  ok(SECRET_VALUES.every((s) => !blob.includes(s)), 'nenhum segredo no blob enviado (decodificado)');
  ok(!blob.includes('BotPromo') && !blob.includes('Estratégia') && !blob.includes('scrypt$hash'),
    'blob é criptografado: nem estado nem hash de senha em texto puro');
  // Abre o snapshot de verdade (decripta + tar): manifesto e conteúdo
  // sem nenhum valor de chave; campos limpos listados sem valores.
  {
    const key = recoveryCodeToKey(recoveryCode);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-cloudsync-open-'));
    fs.writeFileSync(path.join(dir, 'snap.tar.gz'), plain);
    execFileSync('tar', ['-xzf', path.join(dir, 'snap.tar.gz'), '-C', dir]);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    ok(manifest.cleanedSecretFields.includes('projects/fabrica/server-data.json:stripeConfig.secretKey')
      && manifest.cleanedSecretFields.includes('projects/quadro/.data/saas.json:pagamentos.secretKey'),
      'manifesto registra cleanedSecretFields (caminhos, sem valores)');
    const walkFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name);
      return e.isDirectory() ? walkFiles(p) : [p];
    });
    const allBytes = Buffer.concat(walkFiles(path.join(dir, 'payload'))
      .concat([path.join(dir, 'manifest.json')]).map((p) => fs.readFileSync(p)));
    ok(SECRET_VALUES.every((s) => !allBytes.includes(s)),
      'conteúdo + manifesto do snapshot sem nenhum valor de segredo');
    const sd = JSON.parse(fs.readFileSync(
      path.join(dir, 'payload', 'projects', 'fabrica', 'server-data.json'), 'utf8'));
    ok(sd.stripeConfig.secretKey === '' && sd.stripeConfig.publishableKey === 'pk_live_publica_ok'
      && sd.usuario.password === '' && sd.usuario.passwordHash === 'scrypt$hash-preservar'
      && sd.usuario.salt === 'salt-preservar' && sd.usuario.publicKey === 'publica-preservar'
      && sd.cor === 'roxo',
      'cópia no snapshot: chave apagada, publishable/hash/salt/pública e estado preservados');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // arquivo local de A não foi tocado pela limpeza da cópia
  ok(JSON.parse(A.read('projects/fabrica/server-data.json').toString('utf8'))
    .stripeConfig.secretKey === 'sk_live_fabrica_falsa_123',
    'limpeza é só na cópia: chave local de A continua lá');

  // hash igual: segundo sync não envia nada
  const postsBefore = fake.calls.filter((c) => c.method === 'POST').length;
  r = await A.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.obj.ok && r.obj.skipped === true
    && fake.calls.filter((c) => c.method === 'POST').length === postsBefore,
    'sem alteração, sync não reenvia nada');

  // fechar e reabrir (nova instância, mesmo aparelho): continua tudo salvo
  const A2 = makeDevice(fake, 'vps_aparelho_a', 'Emulador (antigo)');
  // reaproveita a raiz de A (makeDevice criou outra): monta serviço direto nela
  const reopened = createCloudSync({
    send: () => {}, readBody: async () => ({}), requireAdmin: () => true, audit: () => {},
    ROOT: A.root, DATA_DIR: path.join(A.root, 'data'), PROJECTS_DIR: path.join(A.root, 'projects'),
  }, { fetchImpl: fake.fetchImpl, now: () => nowMs });
  const stReopened = await reopened.status();
  ok(stReopened.tudoSalvo === true && stReopened.pendingChanges === false && stReopened.recoveryKeySet,
    'fechar/reabrir: status continua "tudo salvo" com a chave guardada');
  fs.rmSync(A2.root, { recursive: true, force: true });

  // ---------- aparelho B novo (tablet, outra casa) ----------
  const B = makeDevice(fake, 'vps_aparelho_b', 'Tablet (novo)');
  B.write('data/settings.json', JSON.stringify({ tema: 'padrao-de-fabrica' }));
  B.write('data/local-only.json', JSON.stringify({ soNesteAparelho: true }));
  r = await B.call('GET', '/api/cloudsync/status');
  ok(r.obj.recoveryKeySet === false && r.obj.tudoSalvo === false, 'aparelho novo ainda não tem a chave');
  r = await B.call('POST', '/api/cloudsync/restore', {});
  ok(r.code === 400 && r.obj.code === 'RECOVERY_CODE_REQUIRED',
    'restore sem código de recuperação é recusado com explicação');
  r = await B.call('POST', '/api/cloudsync/recovery-code/import', { recoveryCode: 'MORAIS-XXXX' });
  ok(r.code === 400, 'código com formato inválido recusado no import');
  r = await B.call('POST', '/api/cloudsync/recovery-code/import', { recoveryCode });
  ok(r.code === 200 && r.obj.recoveryKeySet === true, 'código importado no aparelho novo');

  nowMs += 1000;
  r = await B.call('POST', '/api/cloudsync/restore', {});
  ok(r.code === 200 && r.obj.ok && r.obj.fromDeviceLabel === 'Emulador (antigo)',
    'restore do snapshot mais recente no aparelho novo');
  ok(B.read('data/settings.json').equals(A.read('data/settings.json'))
    && B.read('.vps/config.json').equals(A.read('.vps/config.json'))
    && B.read('projects/fabrica/data/bots/bot1/config.json')
      .equals(A.read('projects/fabrica/data/bots/bot1/config.json'))
    && B.read('projects/fabrica/public/uploads/production/video1.mp4')
      .equals(A.read('projects/fabrica/public/uploads/production/video1.mp4'))
    && B.read('projects/fabrica/public/uploads/backgrounds/fundo.png')
      .equals(A.read('projects/fabrica/public/uploads/backgrounds/fundo.png'))
    && B.read('projects/fabrica/local-servers/meu-servidor/index.js')
      .equals(A.read('projects/fabrica/local-servers/meu-servidor/index.js'))
    && B.read('projects/fabrica/local-servers/meu-servidor/tsconfig.json')
      .equals(A.read('projects/fabrica/local-servers/meu-servidor/tsconfig.json'))
    && B.read('projects/fabrica/data/clips.json').equals(A.read('projects/fabrica/data/clips.json'))
    && B.read('projects/fabrica/data/sfx/beds/trilha.mp3')
      .equals(A.read('projects/fabrica/data/sfx/beds/trilha.mp3'))
    && B.read('projects/quadro/.data/board-versions/default/2026-12-12T10-00-00-000Z.json')
      .equals(A.read('projects/quadro/.data/board-versions/default/2026-12-12T10-00-00-000Z.json')),
    'estado sem chave restaurado byte a byte (uploads, local-servers, versão recente)');
  // Aparelho novo: estado vem, chave vem vazia (reconecta), login fica.
  const sdB = JSON.parse(B.read('projects/fabrica/server-data.json').toString('utf8'));
  const saasB = JSON.parse(B.read('projects/quadro/.data/saas.json').toString('utf8'));
  ok(sdB.cor === 'roxo' && sdB.bot.nome === 'BotPromo'
    && sdB.stripeConfig.secretKey === '' && sdB.stripeConfig.publishableKey === 'pk_live_publica_ok'
    && sdB.commerceConfig.accessToken === '' && sdB.commerceConfig.apiKey === ''
    && sdB.commerceConfig.webhookSecret === '' && sdB.aiProviders[0].apiKey === ''
    && sdB.oauth.accessToken === '' && sdB.oauth.refreshToken === '' && sdB.oauth.idToken === ''
    && sdB.discordWebhookUrl === '' && sdB.nota === ''
    && Object.values(sdB.soltos).every((v) => v === '')
    && sdB.usuario.password === '' && sdB.usuario.passwordHash === 'scrypt$hash-preservar'
    && sdB.usuario.salt === 'salt-preservar' && sdB.usuario.publicKey === 'publica-preservar',
    'aparelho novo: chaves vazias, hash/salt/pública/publishable e estado preservados');
  ok(saasB.boards[0].titulo === 'Estratégia £50/dia' && saasB.pad.length === 10 * 1024 * 1024
    && saasB.pagamentos.secretKey === '' && saasB.pagamentos.publishableKey === 'pk_live_quadro_ok',
    'Quadro ~10MB restaurado com secretKey vazia e publishable preservada');
  const cfgLocalB = JSON.parse(B.read('projects/fabrica/local-servers/meu-servidor/config.json').toString('utf8'));
  ok(cfgLocalB.nome === 'meu-servidor' && cfgLocalB.apiKey === '',
    'config.json de local-servers também vai limpo (tsconfig com comentário vai cru)');
  ok(STATE_SECRETS.every((s) => !B.read('projects/fabrica/server-data.json').includes(s)
    && !B.read('projects/quadro/.data/saas.json').includes(s))
    && r.obj.preservedLocalSecretFields.length === 0 && r.obj.needReconnect.length >= 15
    && /reconecte neste aparelho/.test(r.obj.note),
    'restore avisa quantas chaves reconectar; nenhuma chave veio junto');
  const dbB = new DatabaseSync(path.join(B.root, 'data', 'vps.db'), { readOnly: true });
  const userB = dbB.prepare('SELECT username, password_hash FROM users WHERE id = 1').get();
  dbB.close();
  ok(userB.username === 'wenderson' && userB.password_hash === 'scrypt$hash-fake-nao-e-senha',
    'banco restaurado com a conta (só hash scrypt, como já estava)');
  ok(!B.exists('data/keys.json') && !B.exists('projects/fabrica/data/bots/bot1/secrets.json')
    && !B.exists('projects/quadro/.data/.env') && !B.exists('projects/fabrica/data/big.bin')
    && !B.exists('projects/fabrica/data/node_modules/x/index.js')
    && !B.exists('projects/fabrica/local-servers/meu-servidor/node_modules/x/index.js'),
    'segredos/arquivo grande/node_modules não vieram (limite declarado)');
  ok(!B.exists('projects/fabrica/data/clips/raw.mp4') && !B.exists('projects/fabrica/data/tmp/temp.bin')
    && !B.exists('projects/fabrica/data/argos/model.bin') && !B.exists('projects/fabrica/data/tts/voz.onnx')
    && !B.exists('projects/fabrica/data/remotion-bundle/bundle.js')
    && !B.exists('projects/fabrica/data/browser-profile/Default/Cookies')
    && !B.exists('projects/fabrica/data/browser-profile-conta1/Default/Cookies')
    && !B.exists('projects/fabrica/data/sfx/cache/efeito.mp3')
    && !B.exists('projects/quadro/.data/backups/backup-ontem.json')
    && !B.exists('projects/fabrica/public/uploads/browser/print.png')
    && !B.exists('projects/quadro/.data/huge.json')
    && !B.exists('projects/quadro/.data/board-versions/default/2026-12-11T10-00-00-000Z.json'),
    'caches, browser-profile, .data/backups, print de sessão e versão antiga não vieram');
  ok(B.exists('data/local-only.json'), 'arquivo local fora do snapshot é preservado no restore');
  const accB = JSON.parse(B.read('data/accountsync.json').toString('utf8'));
  ok(accB.device.deviceId === 'vps_aparelho_b', 'identidade do aparelho novo não é sobrescrita');
  const backups = fs.readdirSync(path.join(B.root, 'data', 'backups'))
    .filter((d) => d.startsWith('pre-cloud-restore-'));
  ok(backups.length === 1
    && fs.existsSync(path.join(B.root, 'data', 'backups', backups[0], 'backup.json'))
    && JSON.parse(fs.readFileSync(path.join(B.root, 'data', 'backups', backups[0], 'data', 'settings.json'), 'utf8')).tema === 'padrao-de-fabrica',
    'backup pré-restore guardou o estado anterior do aparelho novo');
  await new Promise((resolve) => setTimeout(resolve, 700));
  ok(B.restarts() === 1, 'restore pede reinício do servidor para reler tudo');
  r = await B.call('GET', '/api/cloudsync/status');
  ok(r.obj.pendingChanges === false && r.obj.tudoSalvo === true && r.obj.lastRestore.ok,
    'após restore: sem pendência e tudo salvo');

  // ---------- mesmo aparelho: reconecta a chave, restore preserva ----------
  const sdReconectado = JSON.parse(B.read('projects/fabrica/server-data.json').toString('utf8'));
  sdReconectado.stripeConfig.secretKey = 'sk_live_tablet_reconectada';
  sdReconectado.commerceConfig.apiKey = 'SEGREDO-TABLET-XYZ';
  B.write('projects/fabrica/server-data.json', JSON.stringify(sdReconectado));
  r = await B.call('GET', '/api/cloudsync/status');
  ok(r.obj.pendingChanges === false,
    'trocar só a chave não gera pendência (cópia limpa idêntica — aceito e declarado)');
  r = await B.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.obj.ok && r.obj.skipped === true, 'sync após só trocar chave: nada reenviado');
  nowMs += 1000;
  r = await B.call('POST', '/api/cloudsync/restore', {});
  const sdPreservado = JSON.parse(B.read('projects/fabrica/server-data.json').toString('utf8'));
  ok(r.code === 200 && sdPreservado.stripeConfig.secretKey === 'sk_live_tablet_reconectada'
    && sdPreservado.commerceConfig.apiKey === 'SEGREDO-TABLET-XYZ'
    && sdPreservado.cor === 'roxo' && sdPreservado.discordWebhookUrl === ''
    && r.obj.preservedLocalSecretFields.includes('projects/fabrica/server-data.json:stripeConfig.secretKey')
    && !r.obj.needReconnect.includes('projects/fabrica/server-data.json:stripeConfig.secretKey'),
    'restore no mesmo aparelho preserva a chave local onde o snapshot vem vazio');
  const backupsRaw = fs.readdirSync(path.join(B.root, 'data', 'backups'))
    .filter((d) => d.startsWith('pre-cloud-restore-')).sort();
  const sdBackup = JSON.parse(fs.readFileSync(path.join(B.root, 'data', 'backups',
    backupsRaw[backupsRaw.length - 1], 'projects', 'fabrica', 'server-data.json'), 'utf8'));
  ok(sdBackup.stripeConfig.secretKey === 'sk_live_tablet_reconectada',
    'backup pré-restore é local e cru: guarda a chave local completa');
  r = await B.call('GET', '/api/cloudsync/status');
  ok(r.obj.pendingChanges === false && r.obj.tudoSalvo === true,
    'após restore com chave preservada: baseline bate, sem pendência falsa');

  // ---------- código errado: nada é tocado ----------
  const C = makeDevice(fake, 'vps_aparelho_c', 'Aparelho C');
  C.write('data/settings.json', JSON.stringify({ tema: 'intacto' }));
  const wrongCode = keyToRecoveryCode(crypto.randomBytes(32));
  r = await C.call('POST', '/api/cloudsync/recovery-code/import', { recoveryCode: wrongCode });
  ok(r.code === 200, 'código errado mas bem-formado importa (o erro aparece ao abrir)');
  r = await C.call('POST', '/api/cloudsync/restore', {});
  ok(r.code === 400 && r.obj.code === 'RECOVERY_CODE_WRONG', 'código errado: restore recusado');
  ok(JSON.parse(C.read('data/settings.json').toString('utf8')).tema === 'intacto'
    && !C.exists('projects/fabrica/server-data.json') && !C.exists('data/vps.db'),
    'código errado não tocou em nenhum arquivo');

  // ---------- conflito: B mudou, A sincronizou depois ----------
  B.write('projects/fabrica/server-data.json', JSON.stringify({ cor: 'verde-do-tablet' }));
  r = await B.call('GET', '/api/cloudsync/status');
  ok(r.obj.pendingChanges === true && r.obj.tudoSalvo === false, 'mudança local vira pendência');
  A.write('projects/fabrica/server-data.json', JSON.stringify({ cor: 'azul-do-emulador' }));
  nowMs += 1000;
  r = await A.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.obj.ok && !r.obj.skipped, 'aparelho A sincroniza a mudança dele');
  r = await B.call('POST', '/api/cloudsync/restore', {});
  ok(r.code === 409 && r.obj.code === 'CONFLITO' && r.obj.pendingChanges === true,
    'restore por cima de alteração não sincronizada: 409 CONFLITO');
  ok(JSON.parse(B.read('projects/fabrica/server-data.json').toString('utf8')).cor === 'verde-do-tablet',
    'conflito não sobrescreveu nada');
  r = await B.call('POST', '/api/cloudsync/restore', { force: true });
  ok(r.code === 200 && JSON.parse(B.read('projects/fabrica/server-data.json').toString('utf8')).cor === 'azul-do-emulador',
    'force:true restaura por cima (com backup prévio)');
  const backupsB = fs.readdirSync(path.join(B.root, 'data', 'backups'))
    .filter((d) => d.startsWith('pre-cloud-restore-')).sort();
  const lastBackup = backupsB[backupsB.length - 1];
  ok(JSON.parse(fs.readFileSync(path.join(B.root, 'data', 'backups', lastBackup,
    'projects', 'fabrica', 'server-data.json'), 'utf8')).cor === 'verde-do-tablet',
    'backup prévio do force guardou a versão do tablet');

  // ---------- sem service_role: erro honesto ----------
  const D = makeDevice(fake, 'vps_aparelho_d', 'Sem service key',
    { url: 'https://abc.supabase.co', anonKey: ANON, serviceKey: null });
  D.write('data/settings.json', '{}');
  r = await D.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.code === 400 && r.obj.code === 'SERVICE_KEY_REQUIRED' && /service_role/.test(r.obj.error),
    'só com anon, sync falha honestamente pedindo a service_role');
  const E = makeDevice(fake, 'vps_aparelho_e', 'Sem Supabase', null);
  E.write('data/settings.json', '{}');
  r = await E.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.code === 400 && r.obj.code === 'SUPABASE_NOT_CONFIGURED', 'sem Supabase conectado, erro honesto');

  // ---------- config do auto-sync ----------
  r = await A.call('POST', '/api/cloudsync/config', { autoEnabled: false, intervalMinutes: 15 });
  ok(r.obj.status.auto.enabled === false && r.obj.status.auto.intervalMinutes === 15,
    'config do auto-sync salva');
  r = await A.call('POST', '/api/cloudsync/config', { autoEnabled: true, intervalMinutes: 1 });
  ok(r.obj.status.auto.enabled === true && r.obj.status.auto.intervalMinutes === 5,
    'intervalo mínimo de 5 minutos (clamp)');
  A.svc.start(); A.svc.stop();
  ok(true, 'start/stop do auto-sync sem erro');

  // ---------- teto total de 400MB: erro honesto, sem upload parcial ----------
  const F = makeDevice(fake, 'vps_aparelho_f', 'Mídia demais');
  F.write('data/settings.json', '{}');
  for (let i = 0; i < 17; i++) {
    const abs = F.write('projects/fabrica/public/uploads/production/video-' + i + '.mp4', '');
    fs.truncateSync(abs, 25 * 1024 * 1024); // esparso: 17 x 25MB = 425MB
  }
  const snapshotsBefore = fake.snapshots.size;
  const postsBeforeCap = fake.calls.filter((c) => c.method === 'POST').length;
  r = await F.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.code === 413 && r.obj.ok === false && r.obj.code === 'SNAPSHOT_TOO_LARGE'
    && /400 MB/.test(r.obj.error) && /video-\d+\.mp4/.test(r.obj.error),
    'snapshot >400MB falha nomeando os maiores arquivos');
  ok(fake.snapshots.size === snapshotsBefore
    && fake.calls.filter((c) => c.method === 'POST').length === postsBeforeCap,
    'teto estourado: nenhum pedaço/snapshot foi enviado (sem parcial)');
  r = await F.call('GET', '/api/cloudsync/status');
  ok(r.obj.snapshotOverLimit === true && r.obj.snapshotBytes > 400 * 1024 * 1024,
    'status avisa que o snapshot passa do teto');
  fs.rmSync(F.root, { recursive: true, force: true });

  // ---------- retenção: últimos 5 snapshots ----------
  for (let i = 0; i < 6; i++) {
    A.write('data/settings.json', JSON.stringify({ tema: 'claro', rodada: i }));
    nowMs += 1000;
    r = await A.call('POST', '/api/cloudsync/sync-now', {});
    assert(r.obj.ok && !r.obj.skipped, 'sync da rodada ' + i);
  }
  r = await A.call('GET', '/api/cloudsync/snapshots');
  ok(r.obj.snapshots.length === 5, 'mantém só os últimos 5 snapshots');
  const keptIds = new Set(r.obj.snapshots.map((s) => s.id));
  ok([...fake.chunks.keys()].every((k) => keptIds.has(k.split('|')[0])),
    'pedaços dos snapshots podados foram apagados');

  // ---------- JSON de estado inválido: sync cancela, nada sobe cru ----------
  const G = makeDevice(fake, 'vps_aparelho_g', 'JSON quebrado');
  G.write('data/settings.json', '{}');
  G.write('projects/fabrica/server-data.json', '{"stripeConfig":{"secretKey":"sk_live_quebrada",}}');
  r = await G.call('GET', '/api/cloudsync/status');
  ok(r.obj.pendingChanges === true && /projects\/fabrica\/server-data\.json/.test(r.obj.stateError || ''),
    'status nomeia o JSON de estado inválido');
  const snapshotsBeforeBad = fake.snapshots.size;
  const postsBeforeBad = fake.calls.filter((c) => c.method === 'POST').length;
  r = await G.call('POST', '/api/cloudsync/sync-now', {});
  ok(r.code === 400 && r.obj.ok === false && r.obj.code === 'STATE_JSON_INVALID'
    && /projects\/fabrica\/server-data\.json/.test(r.obj.error)
    && !r.obj.error.includes('sk_live_quebrada'),
    'sync com JSON inválido falha nomeando o arquivo, sem vazar a chave');
  ok(fake.snapshots.size === snapshotsBeforeBad
    && fake.calls.filter((c) => c.method === 'POST').length === postsBeforeBad,
    'JSON inválido: nenhum pedaço/snapshot enviado (nunca sobe cru)');

  // auditoria sem segredo
  ok(A.audits.some((a) => a.action === 'cloudsync_sync' && a.result === 'ok')
    && B.audits.some((a) => a.action === 'cloudsync_restore' && a.result === 'ok')
    && !JSON.stringify([...A.audits, ...B.audits]).includes(recoveryCode),
    'sync/restore auditados sem vazar o código de recuperação');

  // schema: tabelas novas com RLS e sem policy liberando anon
  const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
  ok(/create table if not exists public\.vps_state_snapshots/.test(schema)
    && /create table if not exists public\.vps_state_chunks/.test(schema)
    && /alter table public\.vps_state_snapshots\s+enable row level security/.test(schema)
    && /alter table public\.vps_state_chunks\s+enable row level security/.test(schema)
    && !/^create policy/im.test(schema),
    'schema com tabelas do cloud sync, RLS ligado e sem policy para anon');

  for (const dev of [A, B, C, D, E, G]) fs.rmSync(dev.root, { recursive: true, force: true });
  console.log('\ncloudsync: ' + n + ' PASS');
})().catch((e) => { console.error(e); process.exit(1); });
