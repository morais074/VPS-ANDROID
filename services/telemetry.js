// Telemetria opt-in ("Mandar dados de uso") + relatório de bug.
//
// Regras (pedido do Wenderson 2026-12-14 23:52):
// - DESLIGADO por padrão. Só envia se o usuário ligar o consentimento
//   no painel (ou tocar em "Enviar bug", que é consentimento daquele
//   relatório específico).
// - Só erro técnico sanitizado: crash do painel, erro de projeto
//   (build/start), erro de atualização e bug manual. NUNCA segredo,
//   senha, token, email, IP, caminho pessoal ou conteúdo de arquivo —
//   tudo passa por sanitize() antes de entrar na fila.
// - Fila offline em disco (data/telemetry-queue.json): sem internet o
//   relatório espera e sai sozinho quando a rede voltar (flush
//   periódico + no boot). Dedupe por hash: mesmo erro repetido vira
//   contador, não enxurrada.
// - Destino configurável pelo dono: webhook (ex.: a VPS do Morais em
//   /api/telemetry/ingest com segredo) ou tabela Supabase
//   vps_bug_reports (chave publishable/anon; insert-only via policy).
//   Sem destino, nada sai do aparelho — fica só no painel do dono.
// - Painel do dono: status, fila, histórico enviado/recebido e
//   configuração. Segredo de destino/ingest nunca volta para a tela.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const atomicJson = require('./atomicjson');

const MAX_QUEUE = 200;
const MAX_HISTORY = 100;
const MAX_MESSAGE = 600;
const MAX_STACK = 3000;
const FLUSH_INTERVAL_MS = 5 * 60 * 1000;

// ---------- sanitização ----------
// Remove qualquer coisa que pareça segredo ou dado pessoal. Na dúvida,
// apaga: relatório de bug não precisa de valor nenhum.
function sanitize(text, maxLen) {
  let s = String(text == null ? '' : text);
  s = s.replace(/\x1b\[[0-9;]*m/g, ''); // ANSI
  // Tokens/chaves conhecidos
  s = s.replace(/ghp_[A-Za-z0-9]{20,}/g, '<token>');
  s = s.replace(/github_pat_[A-Za-z0-9_]{20,}/g, '<token>');
  s = s.replace(/gho_[A-Za-z0-9]{20,}/g, '<token>');
  s = s.replace(/sk-(live|test|proj)-[A-Za-z0-9_-]{8,}/g, '<chave>');
  s = s.replace(/sk-[A-Za-z0-9]{20,}/g, '<chave>');
  s = s.replace(/sb_(secret|publishable)_[A-Za-z0-9_-]{8,}/g, '<chave>');
  s = s.replace(/service_role/gi, '<chave>');
  s = s.replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, '<token>');
  s = s.replace(/AKIA[0-9A-Z]{16}/g, '<chave>');
  // JWT (3 partes base64url)
  s = s.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '<token>');
  // Authorization / Bearer
  s = s.replace(/(authorization\s*[:=]\s*)\S+(\s+\S+)?/gi, '$1<oculto>');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/g, 'Bearer <oculto>');
  // chave=valor sensível (senha, token, secret, api_key, cookie...)
  s = s.replace(/\b(password|passwd|senha|token|secret|api[_-]?key|apikey|cookie|session|auth)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1$2<oculto>');
  // URL com credencial ou query sensível
  s = s.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1<oculto>@');
  s = s.replace(/([?&](?:token|key|secret|password|senha|access_token|api_key)=)[^&\s]+/gi, '$1<oculto>');
  // Email e IP (dado pessoal / rede do usuário)
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
  s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>');
  // Caminhos pessoais -> genérico (mantém o nome do arquivo, útil p/ bug)
  s = s.replace(/\/data\/user\/\d+\/br\.morais\.vps\/files\//g, '<app>/');
  s = s.replace(/\/data\/data\/br\.morais\.vps\/files\//g, '<app>/');
  s = s.replace(/\/(?:home|Users)\/[^/\s]+\//g, '<home>/');
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s]+\\/g, '<home>\\');
  s = s.replace(/\/storage\/emulated\/\d+\//g, '<storage>/');
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen) + '…';
  return s;
}
function sanitizeContext(ctx) {
  const out = {};
  if (!ctx || typeof ctx !== 'object') return out;
  for (const [k, v] of Object.entries(ctx)) {
    if (/pass|senha|token|secret|key|cookie|auth|email|user(name)?$/i.test(k)) continue;
    if (typeof v === 'string') out[k] = sanitize(v, 300);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function createTelemetry(ctx, opts) {
  const { send, readBody, requireAdmin, audit, DATA_DIR } = ctx;
  const options = opts || {};
  const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const appVersion = options.appVersion || null;
  const codeCommit = typeof options.codeCommit === 'function' ? options.codeCommit : () => null;
  const CONFIG_FILE = path.join(DATA_DIR, 'telemetry.json');
  const QUEUE_FILE = path.join(DATA_DIR, 'telemetry-queue.json');
  const HISTORY_FILE = path.join(DATA_DIR, 'telemetry-history.json');

  function readJson(file, fallback) {
    try { return atomicJson.readJsonWithBak(file, fallback); } catch (e) { return fallback; }
  }
  function writeJson(file, obj) {
    try { atomicJson.writeJsonAtomic(file, obj, 0o600); } catch (e) {}
  }
  function loadConfig() {
    const c = readJson(CONFIG_FILE, null) || {};
    return {
      enabled: c.enabled === true, // opt-in: padrão desligado
      consentAt: c.consentAt || null,
      deviceId: c.deviceId || null,
      destination: c.destination && typeof c.destination === 'object' ? c.destination : { type: 'none' },
      ingestSecret: c.ingestSecret || null,
    };
  }
  function saveConfig(c) { writeJson(CONFIG_FILE, c); }
  function ensureDeviceId(c) {
    if (!c.deviceId) { c.deviceId = crypto.randomBytes(8).toString('hex'); saveConfig(c); }
    return c.deviceId;
  }
  const loadQueue = () => { const q = readJson(QUEUE_FILE, []); return Array.isArray(q) ? q : []; };
  const saveQueue = (q) => writeJson(QUEUE_FILE, q.slice(-MAX_QUEUE));
  const loadHistory = () => { const h = readJson(HISTORY_FILE, []); return Array.isArray(h) ? h : []; };
  function pushHistory(entry) {
    const h = loadHistory();
    h.push(entry);
    writeJson(HISTORY_FILE, h.slice(-MAX_HISTORY));
  }

  function deviceInfo() {
    let ramMB = null;
    try { ramMB = Math.round(os.totalmem() / 1048576); } catch (e) {}
    return {
      appVersion,
      codeCommit: codeCommit(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      ramMB,
    };
  }

  // Captura um erro. Automático (crash/projeto/update) só com
  // consentimento ligado; manual (botão Enviar bug) é consentimento
  // explícito daquele relatório. Nunca lança.
  function capture(kind, error, context, captureOpts) {
    try {
      const manual = Boolean(captureOpts && captureOpts.manual);
      const config = loadConfig();
      if (!manual && !config.enabled) return { queued: false, reason: 'sem_consentimento' };
      const rawMessage = error && error.message ? error.message : String(error || '');
      const message = sanitize(rawMessage, MAX_MESSAGE) || '(sem mensagem)';
      const stack = error && error.stack ? sanitize(error.stack, MAX_STACK) : null;
      const cleanContext = sanitizeContext(context);
      const hash = crypto.createHash('sha256')
        .update(kind + '|' + message + '|' + (cleanContext.project || '') + '|' + (cleanContext.stage || ''))
        .digest('hex').slice(0, 16);
      const queue = loadQueue();
      const existing = queue.find((r) => r.hash === hash);
      if (existing) {
        existing.count = (existing.count || 1) + 1;
        existing.lastAt = new Date().toISOString();
        saveQueue(queue);
        return { queued: true, deduped: true, id: existing.id };
      }
      const report = {
        id: crypto.randomBytes(8).toString('hex'),
        hash,
        kind: String(kind || 'erro').slice(0, 40),
        message,
        stack,
        context: cleanContext,
        device: { id: ensureDeviceId(config), ...deviceInfo() },
        count: 1,
        firstAt: new Date().toISOString(),
        lastAt: new Date().toISOString(),
        manual,
      };
      queue.push(report);
      saveQueue(queue);
      // Tenta enviar já (sem bloquear quem chamou); se falhar, a fila
      // offline segura e o flush periódico tenta de novo.
      setTimeout(() => { flush().catch(() => {}); }, 50).unref();
      return { queued: true, id: report.id };
    } catch (e) {
      return { queued: false, reason: 'falha_interna' };
    }
  }

  let flushing = false;
  async function flush() {
    if (flushing) return { sent: 0, pending: loadQueue().length, busy: true };
    const config = loadConfig();
    const dest = config.destination || { type: 'none' };
    const queue = loadQueue();
    if (!queue.length) return { sent: 0, pending: 0 };
    if (!dest.type || dest.type === 'none' || !dest.url) {
      return { sent: 0, pending: queue.length, reason: 'sem_destino' };
    }
    if (!fetchImpl) return { sent: 0, pending: queue.length, reason: 'sem_rede' };
    flushing = true;
    try {
      const batch = queue.slice(0, 50);
      let res;
      if (dest.type === 'supabase') {
        const base = String(dest.url).replace(/\/+$/, '');
        res = await fetchImpl(base + '/rest/v1/vps_bug_reports', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: dest.key || '',
            Authorization: 'Bearer ' + (dest.key || ''),
            Prefer: 'return=minimal',
          },
          body: JSON.stringify(batch.map((r) => ({
            report_id: r.id, kind: r.kind, message: r.message, stack: r.stack,
            context: r.context, device: r.device, occurrences: r.count || 1,
            first_at: r.firstAt, last_at: r.lastAt,
          }))),
          signal: AbortSignal.timeout(20000),
        });
      } else { // webhook (ex.: VPS do dono /api/telemetry/ingest)
        const headers = { 'Content-Type': 'application/json' };
        if (dest.secret) headers['x-morais-telemetry'] = dest.secret;
        res = await fetchImpl(dest.url, {
          method: 'POST', headers,
          body: JSON.stringify({ source: 'vps-android', reports: batch }),
          signal: AbortSignal.timeout(20000),
        });
      }
      if (!res || !(res.status >= 200 && res.status < 300)) {
        return { sent: 0, pending: queue.length, reason: 'destino_http_' + (res ? res.status : 'sem_resposta') };
      }
      const sentIds = new Set(batch.map((r) => r.id));
      saveQueue(loadQueue().filter((r) => !sentIds.has(r.id)));
      for (const r of batch) pushHistory({ ...r, sentAt: new Date().toISOString(), via: dest.type });
      return { sent: batch.length, pending: loadQueue().length };
    } catch (e) {
      // Offline / destino fora: fila fica, tenta no próximo flush.
      return { sent: 0, pending: loadQueue().length, reason: 'offline' };
    } finally {
      flushing = false;
    }
  }

  function publicStatus() {
    const config = loadConfig();
    const dest = config.destination || { type: 'none' };
    const queue = loadQueue();
    return {
      enabled: config.enabled,
      consentAt: config.consentAt,
      destination: {
        type: dest.type || 'none',
        url: dest.url ? sanitize(dest.url, 300) : null,
        hasSecret: Boolean(dest.secret || dest.key),
      },
      ingestConfigured: Boolean(config.ingestSecret),
      queued: queue.length,
      queuedReports: queue.slice(-20).reverse(),
      history: loadHistory().slice(-30).reverse(),
    };
  }

  function validDestination(d) {
    if (!d || typeof d !== 'object') return { type: 'none' };
    const type = ['none', 'webhook', 'supabase'].includes(d.type) ? d.type : 'none';
    if (type === 'none') return { type: 'none' };
    let url = String(d.url || '').trim();
    if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url)) {
      return null; // destino só HTTPS (ou localhost p/ teste)
    }
    url = url.slice(0, 500);
    const out = { type, url };
    if (type === 'webhook' && d.secret) out.secret = String(d.secret).slice(0, 200);
    if (type === 'supabase') {
      const key = String(d.key || '').trim();
      // Nunca service_role/secret no destino: só publishable/anon.
      if (/sb_secret_|service_role/i.test(key)) return null;
      if (key) out.key = key.slice(0, 500);
    }
    return out;
  }

  async function handler(req, res, u, authUser) {
    const pathname = u.pathname;
    if (!pathname.startsWith('/api/telemetry/')) return false;

    // Ingest: aparelho do cliente -> VPS do dono. Público, mas exige o
    // segredo que o dono configurou; sem segredo configurado, fechado.
    if (pathname === '/api/telemetry/ingest' && req.method === 'POST') {
      const config = loadConfig();
      if (!config.ingestSecret) { send(res, 403, { error: 'recebimento desligado' }); return true; }
      const given = String(req.headers['x-morais-telemetry'] || '');
      const a = Buffer.from(given);
      const b = Buffer.from(config.ingestSecret);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        send(res, 403, { error: 'segredo inválido' }); return true;
      }
      const body = await readBody(req);
      const reports = Array.isArray(body && body.reports) ? body.reports.slice(0, 50) : [];
      let accepted = 0;
      for (const r of reports) {
        if (!r || typeof r !== 'object') continue;
        pushHistory({
          id: sanitize(r.id || crypto.randomBytes(8).toString('hex'), 40),
          kind: sanitize(r.kind || 'erro', 40),
          message: sanitize(r.message || '', MAX_MESSAGE),
          stack: r.stack ? sanitize(r.stack, MAX_STACK) : null,
          context: sanitizeContext(r.context),
          device: sanitizeContext(r.device),
          count: Math.max(1, Number(r.count) || 1),
          firstAt: sanitize(r.firstAt || '', 40) || null,
          lastAt: sanitize(r.lastAt || '', 40) || null,
          receivedAt: new Date().toISOString(),
          via: 'ingest',
        });
        accepted++;
      }
      send(res, 200, { ok: true, accepted });
      return true;
    }

    if (!requireAdmin(authUser, res, pathname)) return true;

    if (pathname === '/api/telemetry/status' && req.method === 'GET') {
      send(res, 200, publicStatus());
      return true;
    }
    if (pathname === '/api/telemetry/config' && req.method === 'POST') {
      const body = await readBody(req);
      const config = loadConfig();
      if (typeof body.enabled === 'boolean') {
        config.enabled = body.enabled;
        config.consentAt = body.enabled ? new Date().toISOString() : config.consentAt;
        if (body.enabled) ensureDeviceId(config);
      }
      if (body.destination !== undefined) {
        const dest = validDestination(body.destination);
        if (!dest) {
          send(res, 400, { error: 'Destino inválido: use HTTPS e nunca chave secreta/service_role (só publishable/anon).' });
          return true;
        }
        // Campo de segredo vazio = mantém o já guardado (nunca volta p/ tela).
        const old = config.destination || {};
        if (dest.type === old.type && dest.url === old.url) {
          if (!dest.secret && old.secret) dest.secret = old.secret;
          if (!dest.key && old.key) dest.key = old.key;
        }
        config.destination = dest;
      }
      if (typeof body.ingestSecret === 'string') {
        config.ingestSecret = body.ingestSecret.trim() ? body.ingestSecret.trim().slice(0, 200) : null;
      }
      saveConfig(config);
      audit(authUser, 'telemetry_config', null, 'ok',
        'dados de uso ' + (config.enabled ? 'ligado' : 'desligado') + ', destino ' + (config.destination.type || 'none'));
      if (config.enabled) setTimeout(() => { flush().catch(() => {}); }, 50).unref();
      send(res, 200, publicStatus());
      return true;
    }
    if (pathname === '/api/telemetry/report' && req.method === 'POST') {
      const body = await readBody(req);
      const message = String((body && body.message) || '').trim();
      if (!message) { send(res, 400, { error: 'Descreva o bug em uma frase.' }); return true; }
      const r = capture('manual', new Error(message),
        { screen: body && body.screen ? String(body.screen).slice(0, 60) : 'painel' },
        { manual: true });
      const flushed = await flush().catch(() => ({ sent: 0 }));
      send(res, 200, {
        ok: true, queued: r.queued,
        sent: flushed.sent > 0,
        pending: loadQueue().length,
        destination: (loadConfig().destination || {}).type || 'none',
      });
      return true;
    }
    if (pathname === '/api/telemetry/flush' && req.method === 'POST') {
      const r = await flush();
      send(res, 200, { ok: true, ...r });
      return true;
    }
    if (pathname === '/api/telemetry/queue' && req.method === 'DELETE') {
      saveQueue([]);
      audit(authUser, 'telemetry_queue_clear', null, 'ok', 'fila de relatórios apagada pelo dono');
      send(res, 200, { ok: true, queued: 0 });
      return true;
    }
    send(res, 404, { error: 'Rota não encontrada: ' + pathname });
    return true;
  }

  let timer = null;
  function start() {
    if (timer) return;
    setTimeout(() => { flush().catch(() => {}); }, 15000).unref();
    timer = setInterval(() => { flush().catch(() => {}); }, FLUSH_INTERVAL_MS);
    timer.unref();
  }

  return { handler, capture, flush, start, publicStatus, _test: { sanitize, sanitizeContext, loadConfig, loadQueue, loadHistory } };
}

module.exports = { createTelemetry, sanitize, sanitizeContext };
