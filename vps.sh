#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - controle da VPS
# Uso: vps start | stop | status | restart   (ou bash vps.sh ...)
set -e
CMD="${1:-status}"
# O instalador grava aqui a pasta da VPS no atalho $PREFIX/bin/vps.
# Rodando direto da pasta, VPS_HOME fica vazio e usamos a pasta do script.
VPS_HOME=""
if [ -n "$VPS_HOME" ] && [ -f "$VPS_HOME/server.js" ]; then
  cd "$VPS_HOME"
else
  cd "$(dirname "$0")"
fi

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "Node não encontrado. Rode: bash install.sh"
    return 1
  fi
  if ! node -e "require('node:sqlite')" 2>/dev/null; then
    echo "Node $(node --version) é antigo demais (precisa >= 22.5, por causa do banco)."
    echo "Atualize com:  pkg update && pkg upgrade nodejs"
    return 1
  fi
  return 0
}

start() {
  echo "Ligando a VPS..."
  check_node || exit 1
  termux-wake-lock 2>/dev/null || echo "termux-wake-lock não disponível (rode no Termux)"
  ssh-keygen -A 2>/dev/null || true
  mkdir -p "$PREFIX/var/run" logs projects data .vps 2>/dev/null || mkdir -p logs projects data .vps
  sv-enable sshd 2>/dev/null || sshd 2>/dev/null || true
  if pgrep -f "node server.js" >/dev/null 2>&1; then
    echo "Servidor do painel já está rodando."
  else
    nohup node server.js >> logs/server.log 2>&1 &
    sleep 2
    if pgrep -f "node server.js" >/dev/null 2>&1; then
      echo "Servidor do painel ligado."
    else
      echo "O servidor não subiu. Veja o erro em: tail logs/server.log"
    fi
  fi
  echo "VPS online. Ela só desliga com: vps stop"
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
  echo "Pasta: $PWD"
  echo -n "Painel (node server.js): "
  pgrep -f "node server.js" >/dev/null 2>&1 && echo "online — http://localhost:8080" || echo "parado (ligue com: vps start)"
  echo -n "sshd: "
  pgrep sshd >/dev/null 2>&1 && echo "online" || echo "parado"
  echo "Projetos em projects/:"
  ls -1 projects/ 2>/dev/null || echo "(nenhum projeto ainda)"
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 1; start ;;
  status) status ;;
  *) echo "Uso: vps start | stop | status | restart" ;;
esac
