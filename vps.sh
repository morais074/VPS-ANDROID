#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - controle da VPS
# Uso: bash vps.sh start | stop | status | restart
set -e
CMD="${1:-status}"

start() {
  echo "Ligando a VPS..."
  termux-wake-lock 2>/dev/null || echo "termux-wake-lock não disponível (rode no Termux)"
  sv-enable sshd 2>/dev/null || sshd 2>/dev/null || true
  mkdir -p logs projects
  echo "VPS online. Ela só desliga com: bash vps.sh stop"
  echo "Painel: bash scripts/serve-panel.sh  -> http://localhost:8080"
}

stop() {
  echo "Desligando a VPS..."
  termux-wake-unlock 2>/dev/null || true
  pkill -f "serve-panel" 2>/dev/null || true
  echo "VPS desligada."
}

status() {
  echo "=== VPS-ANDROID ==="
  if termux-wake-lock 2>&1 | grep -q .; then echo "wake-lock: checar no Termux"; fi
  echo "Projetos em projects/:"
  ls -1 projects/ 2>/dev/null || echo "(nenhum projeto ainda)"
  echo "sshd:"
  pgrep sshd >/dev/null && echo "online" || echo "parado"
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *) echo "Uso: bash vps.sh start | stop | status | restart" ;;
esac
