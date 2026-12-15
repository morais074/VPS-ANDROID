#!/usr/bin/env node
// scripts/relay-server.js — NOSSO relay (endereço público fixo).
// Roda em qualquer lugar com IP público: VM gratuita (Oracle Always Free),
// um PC/aparelho com IP público, etc. Node puro, zero dependência.
//
// Uso:
//   MORAIS_RELAY_TOKEN=<token longo> node scripts/relay-server.js
// Opções (variáveis de ambiente):
//   MORAIS_RELAY_PUBLIC_PORT=443      porta dos visitantes (HTTPS se houver TLS)
//   MORAIS_RELAY_CONTROL_PORT=7443    porta onde o aparelho central conecta
//   MORAIS_RELAY_TLS_CERT=/caminho/fullchain.pem
//   MORAIS_RELAY_TLS_KEY=/caminho/privkey.pem
// Sem TLS o link funciona em HTTP; para HTTPS de verdade use domínio próprio
// + certificado gratuito Let's Encrypt (certbot) apontando para estes arquivos.
const crypto = require('crypto');
const { createRelay } = require('../services/owntunnel');

let token = process.env.MORAIS_RELAY_TOKEN || '';
if (!token) {
  token = crypto.randomBytes(32).toString('hex');
  require('fs').writeFileSync('relay-token.txt', token, { mode: 0o600 });
  console.log('Token gerado e salvo em relay-token.txt (cole no painel da VPS; não vai pro log).');
  console.log('Para o token ser sempre o mesmo, rode com MORAIS_RELAY_TOKEN=<esse token>.');
}
const relay = createRelay({
  token,
  publicPort: Number(process.env.MORAIS_RELAY_PUBLIC_PORT || 443),
  controlPort: Number(process.env.MORAIS_RELAY_CONTROL_PORT || 7443),
  tlsCert: process.env.MORAIS_RELAY_TLS_CERT || null,
  tlsKey: process.env.MORAIS_RELAY_TLS_KEY || null,
});
relay.listen().then(() => {
  console.log('Relay nosso no ar. O link público é o endereço desta máquina e nunca muda.');
  console.log('Abra as portas ' + (process.env.MORAIS_RELAY_PUBLIC_PORT || 443) + ' e ' +
    (process.env.MORAIS_RELAY_CONTROL_PORT || 7443) + ' no firewall/security list da VM.');
}).catch((e) => { console.error('Falha ao subir relay:', e.message); process.exit(1); });
process.on('SIGTERM', () => relay.close().then(() => process.exit(0)));
process.on('SIGINT', () => relay.close().then(() => process.exit(0)));
