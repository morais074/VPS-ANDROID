#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - controle da VPS
# Uso: bash vps.sh start | stop | status | restart
set -e
CMD="${1:-status}"

start() {
  echo "Ligando a VPS..."
  termux-wake-lock 2>/dev/null || echo "termux-wake-lock não disponível (rode no Termux)"
  sv-enable sshd 2>/dev/null || sshd 2>/dev/null || true
  mkdir -p logs projects data .vps
  if [ -f server.js ] && command -v node >/dev/null 2>&1; then
    if pgrep -f "node server.js" >/dev/null 2>&1; then
      echo "Servidor do painel já está rodando."
    else
      nohup node server.js >> logs/server.log 2>&1 &
      echo "Servidor do painel ligado em http://localhost:8080 (log em logs/server.log)"
    fi
  else
    echo "server.js ou node não encontrado — rode bash install.sh"
  fi
  echo "VPS online. Ela só desliga com: bash vps.sh stop"
  echo "Painel: http://localhost:8080"
}

stop() {
  echo "Desligando a VPS..."
  termux-wake-unlock 2>/dev/null || true
  pkill -f "node server.js" 2>/dev/null || true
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
