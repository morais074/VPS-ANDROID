'use strict';
// services/atomicjson.js — escrita de JSON que não perde dado se o aparelho
// desligar no meio: grava em arquivo temporário, fsync, renomeia por cima
// (rename é atômico) e mantém a versão anterior boa em <arquivo>.bak.
// Leitura: se o principal estiver corrompido, cai para o .bak em vez de
// devolver vazio (vazio silencioso = contas/configurações "sumindo").
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function writeJsonAtomic(file, obj, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  const data = JSON.stringify(obj, null, 2);
  const fd = fs.openSync(tmp, 'w', mode || 0o600);
  try {
    fs.writeSync(fd, data, null, 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  // Guarda a versão anterior (só se ela for JSON válido) antes de trocar.
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.copyFileSync(file, file + '.bak');
    try { fs.chmodSync(file + '.bak', mode || 0o600); } catch (e) {}
  } catch (e) { /* sem anterior válido: segue */ }
  fs.renameSync(tmp, file);
  if (mode) { try { fs.chmodSync(file, mode); } catch (e) {} }
}

function readJsonWithBak(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
  try { return JSON.parse(fs.readFileSync(file + '.bak', 'utf8')); } catch (e) {}
  return fallback;
}

module.exports = { writeJsonAtomic, readJsonWithBak };
