// services/qrcode.js — gerador de QR Code (byte mode, correção M, versões 1-10)
// Sem dependências: o painel precisa mostrar o QR do link remoto offline e
// sem mandar a URL para nenhum serviço externo.
'use strict';

// version: [totalCodewords, ecPerBlock, blocksGrupo1, blocksGrupo2, remainderBits]
const VERSIONS = [
  null,
  [26, 10, 1, 0, 0],
  [44, 16, 1, 0, 7],
  [70, 26, 1, 0, 7],
  [100, 18, 2, 0, 7],
  [134, 24, 2, 0, 7],
  [172, 16, 4, 0, 7],
  [196, 18, 4, 0, 0],
  [242, 22, 2, 2, 0],
  [292, 22, 3, 2, 0],
  [346, 26, 4, 1, 0],
];
const ALIGN = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];
const VERSION_INFO = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };

// GF(256), polinômio primitivo 0x11d, gerador 2.
const EXP = new Array(512);
const LOG = new Array(256);
(function initGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
function gfMul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly; // coeficientes do maior para o menor grau
}
function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const result = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    for (let i = 0; i < degree; i++) result[i] ^= gfMul(gen[degree - 1 - i], factor);
  }
  return result;
}

function dataCapacity(version) {
  const [total, ec, g1, g2] = VERSIONS[version];
  return total - ec * (g1 + g2);
}
function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    if (4 + countBits + byteLen * 8 <= dataCapacity(v) * 8) return v;
  }
  return null;
}
function encodeData(bytes, version) {
  const cap = dataCapacity(version);
  const bits = [];
  const push = (value, len) => { for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  push(0b0100, 4); // byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const terminator = Math.min(4, cap * 8 - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  const pads = [0xec, 0x11];
  for (let i = 0; out.length < cap; i++) out.push(pads[i % 2]);
  return out;
}
function interleave(data, version) {
  const [total, ecLen, g1, g2] = VERSIONS[version];
  const blocks = g1 + g2;
  const shortLen = Math.floor(data.length / blocks);
  const longCount = data.length % blocks;
  const dataBlocks = [];
  let offset = 0;
  for (let i = 0; i < blocks; i++) {
    const len = shortLen + (i >= blocks - longCount ? 1 : 0);
    dataBlocks.push(data.slice(offset, offset + len));
    offset += len;
  }
  const ecBlocks = dataBlocks.map((b) => rsRemainder(b, ecLen));
  const out = [];
  const maxData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxData; i++) for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of ecBlocks) out.push(b[i]);
  if (out.length !== total) throw new Error('QR: tamanho interno inválido');
  return out;
}

function makeMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (x, y, v) => { if (x >= 0 && x < size && y >= 0 && y < size) modules[y][x] = v; };
  // Finders + separadores
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, d !== 2 && d !== 4 ? 1 : 0);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  // Timing
  for (let i = 0; i < size; i++) {
    if (modules[6][i] === null) modules[6][i] = i % 2 === 0 ? 1 : 0;
    if (modules[i][6] === null) modules[i][6] = i % 2 === 0 ? 1 : 0;
  }
  // Alignment patterns
  const centers = ALIGN[version];
  for (const cy of centers) for (const cx of centers) {
    const nearFinder = (cx <= 8 && cy <= 8) || (cx >= size - 9 && cy <= 8) || (cx <= 8 && cy >= size - 9);
    if (nearFinder) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1 ? 1 : 0);
    }
  }
  // Dark module + reserva de formato
  modules[size - 8][8] = 1;
  for (let i = 0; i < 9; i++) {
    if (modules[8][i] === null) modules[8][i] = 0;
    if (modules[i][8] === null) modules[i][8] = 0;
  }
  for (let i = 0; i < 8; i++) {
    if (modules[8][size - 1 - i] === null) modules[8][size - 1 - i] = 0;
    if (modules[size - 1 - i][8] === null) modules[size - 1 - i][8] = 0;
  }
  // Informação de versão (7+)
  if (version >= 7) {
    const bits = VERSION_INFO[version];
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1;
      modules[Math.floor(i / 3)][size - 11 + (i % 3)] = bit;
      modules[size - 11 + (i % 3)][Math.floor(i / 3)] = bit;
    }
  }
  return modules;
}
const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) === 0,
  (x, y) => (((x * y) % 2 + (x * y) % 3) % 2) === 0,
  (x, y) => (((x + y) % 2 + (x * y) % 3) % 2) === 0,
];
function placeData(base, codewords, remainderBits, mask) {
  const size = base.length;
  const m = base.map((row) => row.slice());
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  for (let i = 0; i < remainderBits; i++) bits.push(0);
  let bitIndex = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (const x of [right, right - 1]) {
        if (m[y][x] === null) {
          let bit = bitIndex < bits.length ? bits[bitIndex++] : 0;
          if (MASKS[mask](x, y)) bit ^= 1;
          m[y][x] = bit;
        }
      }
    }
    upward = !upward;
  }
  return m;
}
function formatBits(mask) {
  const data = (0b00 << 3) | mask; // EC nível M = 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}
function placeFormat(m, mask) {
  const size = m.length;
  const bits = formatBits(mask);
  const bit = (i) => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
  m[size - 8][8] = 1;
  return m;
}
function penalty(m) {
  const size = m.length;
  let score = 0;
  const lines = [];
  for (let y = 0; y < size; y++) lines.push(m[y]);
  for (let x = 0; x < size; x++) lines.push(m.map((row) => row[x]));
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else { if (run >= 5) score += 3 + (run - 5); run = 1; }
    }
    const s = line.join('');
    for (let i = 0; i + 11 <= size; i++) {
      const w = s.slice(i, i + 11);
      if (w === '10111010000' || w === '00001011101') score += 40;
    }
  }
  for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) {
    if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  }
  let dark = 0;
  for (const row of m) for (const v of row) dark += v;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

function qrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text), 'utf8'));
  const version = chooseVersion(bytes.length);
  if (!version) throw new Error('texto longo demais para o QR (máx. ~213 bytes)');
  const codewords = interleave(encodeData(bytes, version), version);
  const base = makeMatrix(version);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m = placeFormat(placeData(base, codewords, VERSIONS[version][4], mask), mask);
    const score = penalty(m);
    if (!best || score < best.score) best = { matrix: m, mask, score, version };
  }
  return best;
}
function qrSvg(text, opts = {}) {
  const { matrix } = qrMatrix(text);
  const quiet = opts.quiet == null ? 4 : opts.quiet;
  const size = matrix.length + quiet * 2;
  let d = '';
  for (let y = 0; y < matrix.length; y++) {
    let x = 0;
    while (x < matrix.length) {
      if (!matrix[y][x]) { x++; continue; }
      let end = x;
      while (end < matrix.length && matrix[y][end]) end++;
      d += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h' + (end - x) + 'v1H' + (x + quiet) + 'z';
      x = end;
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size +
    '" role="img" aria-label="QR Code"><rect width="' + size + '" height="' + size +
    '" fill="#fff"/><path d="' + d + '" fill="#111"/></svg>';
}

module.exports = { qrMatrix, qrSvg, chooseVersion, dataCapacity };
