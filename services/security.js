// services/security.js — senhas (scrypt), tokens, validação, rate limiting, headers.
// Só módulos built-in do Node.
const crypto = require('crypto');

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  // HSTS: navegador só honra vindo de HTTPS (túnel/relay com TLS) e ignora
  // em HTTP local/LAN — sem includeSubDomains p/ não prender subdomínio
  // alheio se o link rodar em domínio compartilhado.
  'Strict-Transport-Security': 'max-age=31536000',
};

// Arquivo que NUNCA pode sair pelo servidor estático do painel, mesmo se
// cair dentro de panel/ por engano (checklist Pierre: .env, backup, .git
// acessível via HTTP). Qualquer segmento oculto (.env, .git/config) ou
// extensão de segredo/backup/banco é recusado — o painel só tem index.html.
const SENSITIVE_STATIC_EXT = /\.(env|bak|backup|sql|sqlite|db|zip|tar|gz|tgz|7z|rar|key|pem|p12|pfx|log)$/i;
function isSensitiveStaticPath(rel) {
  const segments = String(rel || '').split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => s.startsWith('.'))) return true;
  const name = segments[segments.length - 1] || '';
  return SENSITIVE_STATIC_EXT.test(name) || name.endsWith('~');
}

// O painel (panel/index.html) usa <script> inline e handlers onclick — o CSP estrito
// (script-src 'self') bloquearia o painel. Nos arquivos estáticos o script-src ganha
// 'unsafe-inline'; a API (/api/*) usa o CSP estrito acima. Documentado no README.
const PANEL_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

// ---------- senhas ----------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    if (hash.length !== expected.length) return false;
    return crypto.timingSafeEqual(hash, expected);
  } catch (e) { return false; }
}

// Hash descartável p/ login de usuário inexistente: verificar a senha contra
// ele custa o mesmo scrypt de um usuário real, então o tempo de resposta não
// revela se a conta existe (a mensagem já era genérica; o relógio não era).
let dummyHash = null;
function verifyDummyPassword(password) {
  if (!dummyHash) dummyHash = hashPassword(crypto.randomBytes(24).toString('hex'));
  return verifyPassword(password, dummyHash);
}

const COMMON_PASSWORDS = new Set(['12345678','123456789','1234567890','password','password1','qwerty123','11111111','00000000','abc12345','senha123','123mudar','futebol1','brasil123','admin123','letmein1','iloveyou','sunshine','princess','dragon123','monkey123','football','baseball','superman','trustno1','starwars','whatever','welcome1','login123','passw0rd','p@ssw0rd','morais123','quadro123']);
function isCommonPassword(pw){ return COMMON_PASSWORDS.has(String(pw||'').toLowerCase()); }
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8) return 'Senha muito curta (mínimo 8 caracteres)';
  if (!/[A-Za-z]/.test(password)) return 'Senha precisa ter pelo menos uma letra';
  if (!/[0-9]/.test(password)) return 'Senha precisa ter pelo menos um número';
  if (isCommonPassword(password)) return 'Senha comum/vazada demais — escolha outra';
  return null;
}

function validateUsername(username) {
  return typeof username === 'string' && /^[A-Za-z0-9._-]{3,32}$/.test(username);
}

// ---------- tokens / sessões ----------
function randomToken() { return crypto.randomBytes(32).toString('hex'); }
function sha256hex(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }

// ---------- rate limiting (em memória) ----------
class ApiLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map(); // ip -> [timestamps]
  }
  check(ip) {
    const now = Date.now();
    const arr = (this.hits.get(ip) || []).filter((t) => now - t < this.windowMs);
    // Bloqueado NÃO entra na lista: senão um robô martelando faz o array (e o
    // filtro O(n) de cada requisição) crescer sem teto dentro da janela.
    if (arr.length >= this.max) {
      this.hits.set(ip, arr);
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((arr[0] + this.windowMs - now) / 1000)) };
    }
    arr.push(now);
    this.hits.set(ip, arr);
    // Teto de chaves: IPs rotativos não enchem a memória do aparelho.
    if (this.hits.size > 10000) {
      for (const [k, v] of this.hits) {
        if (!v.length || now - v[v.length - 1] >= this.windowMs) this.hits.delete(k);
        if (this.hits.size <= 10000) break;
      }
    }
    return { allowed: true, retryAfter: 0 };
  }
}

function createLoginTracker() {
  const MAX_FAILURES = 5;
  const WINDOW_MS = 15 * 60 * 1000;
  const attempts = new Map(); // ip -> [{at, username}]
  function prune(ip) {
    const now = Date.now();
    const list = (attempts.get(ip) || []).filter((a) => now - a.at < WINDOW_MS);
    if (list.length) attempts.set(ip, list); else attempts.delete(ip);
    return list;
  }
  return {
    isBlocked(ip) { return prune(ip).length >= MAX_FAILURES; },
    minutesLeft(ip) {
      const list = prune(ip);
      if (!list.length) return 0;
      const oldest = Math.min(...list.map((a) => a.at));
      return Math.max(1, Math.ceil((oldest + WINDOW_MS - Date.now()) / 60000));
    },
    record(ip, username) {
      const list = prune(ip);
      list.push({ at: Date.now(), username: username || null });
      attempts.set(ip, list);
    },
    clear(ip) { attempts.delete(ip); },
    // Remove só as tentativas de um usuário (usado pelo auditor de segurança
    // para limpar as tentativas de teste dele sem tocar nas de mais ninguém).
    clearByUsername(username) {
      for (const [ip, list] of attempts.entries()) {
        const kept = list.filter((a) => a.username !== username);
        if (kept.length) attempts.set(ip, kept); else attempts.delete(ip);
      }
    },
  };
}

module.exports = {
  SECURITY_HEADERS,
  PANEL_CSP,
  isSensitiveStaticPath,
  hashPassword,
  verifyPassword,
  verifyDummyPassword,
  validatePassword,
  validateUsername,
  randomToken,
  sha256hex,
  ApiLimiter,
  createLoginTracker,
};
