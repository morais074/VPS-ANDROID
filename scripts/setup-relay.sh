#!/usr/bin/env bash
# setup-relay.sh — sobe NOSSO relay nesta máquina (VM gratuita ou IP público).
# Um comando:  bash scripts/setup-relay.sh
# Ele gera/guarda o token, cria serviço systemd (se houver) e mostra os passos.
set -e
cd "$(dirname "$0")/.."
mkdir -p data logs
TOKEN_FILE="data/relay-token.txt"
if [ ! -f "$TOKEN_FILE" ]; then
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi
TOKEN="$(cat "$TOKEN_FILE")"
PUBLIC_PORT="${MORAIS_RELAY_PUBLIC_PORT:-443}"
CONTROL_PORT="${MORAIS_RELAY_CONTROL_PORT:-7443}"

if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
  cat > /etc/systemd/system/morais-relay.service <<EOF
[Unit]
Description=Morais Relay (link fixo da VPS)
After=network-online.target
[Service]
WorkingDirectory=$(pwd)
Environment=MORAIS_RELAY_TOKEN=$TOKEN
Environment=MORAIS_RELAY_PUBLIC_PORT=$PUBLIC_PORT
Environment=MORAIS_RELAY_CONTROL_PORT=$CONTROL_PORT
ExecStart=$(command -v node) scripts/relay-server.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now morais-relay
  echo "Relay instalado como serviço (systemctl status morais-relay)."
else
  echo "Sem systemd/root: rodando em primeiro plano (Ctrl+C para parar)."
  MORAIS_RELAY_TOKEN="$TOKEN" MORAIS_RELAY_PUBLIC_PORT="$PUBLIC_PORT" MORAIS_RELAY_CONTROL_PORT="$CONTROL_PORT" \
    node scripts/relay-server.js &
  echo "PID $!"
fi

IP="$(curl -s --max-time 5 https://api.ipify.org || hostname -I | awk '{print $1}')"
echo
echo "============================================================"
echo "NOSSO RELAY NO AR"
echo "Endereço público fixo desta máquina: $IP"
echo "Token (cole no painel da VPS > Ajustes > Nosso túnel):"
echo "$TOKEN"
echo
echo "Falta abrir as portas $PUBLIC_PORT e $CONTROL_PORT:"
echo "- Oracle Cloud: VCN > Security List > Ingress: TCP $PUBLIC_PORT e $CONTROL_PORT de 0.0.0.0/0"
echo "- Firewall da máquina: sudo ufw allow $PUBLIC_PORT/tcp && sudo ufw allow $CONTROL_PORT/tcp"
echo "Sem domínio, o link fixo fica http://$IP (ou https com certificado)."
echo "Com domínio próprio apontando pra cá + Let's Encrypt, vira https://app.seudominio.com.br"
echo "============================================================"
