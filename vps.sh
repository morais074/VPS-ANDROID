#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - controle da VPS
# Uso: vps start | stop | status | restart | export | import | verify | backup-auto | backup-config | remote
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
  if [ -f data/remote-state.json ]; then
    url="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' data/remote-state.json | head -1)"
    [ -n "$url" ] && echo "Acesso remoto: $url" || echo "Acesso remoto: ligue em Ajustes > Acesso remoto (se já estava ligado, ele religa sozinho e o link novo aparece no painel)."
  fi
  start_autostart_projects
}

# Projetos com marcador .autostart (ex: bot da loja) sobem junto com a VPS
# e ficam de pe com o wake-lock. O supervisor deles cuida de auto-update.
start_autostart_projects() {
  for proj in projects/*/; do
    [ -f "$proj/.autostart" ] && [ -f "$proj/start.sh" ] || continue
    name="$(basename "$proj")"
    if pgrep -f "$name/supervisor.py" >/dev/null 2>&1 || pgrep -f "projects/$name/start.sh" >/dev/null 2>&1; then
      echo "Projeto $name ja esta rodando."
    else
      mkdir -p "$proj/logs"
      (cd "$proj" && nohup bash start.sh >> logs/supervisor.log 2>&1 &)
      echo "Projeto $name ligado (autostart)."
    fi
  done
}

stop() {
  echo "Desligando a VPS..."
  termux-wake-unlock 2>/dev/null || true
  pkill -f "node server.js" 2>/dev/null || true
  pkill -f "serve-panel" 2>/dev/null || true
  # Acesso remoto desliga junto (só os túneis desta VPS, pela porta do painel/projetos).
  pkill -f "cloudflared tunnel --no-autoupdate" 2>/dev/null || true
  rm -f data/remote-state.json 2>/dev/null || true
  # Projetos autostart (bot da loja) desligam junto.
  for proj in projects/*/; do
    [ -f "$proj/.autostart" ] || continue
    name="$(basename "$proj")"
    pkill -f "$name/supervisor.py" 2>/dev/null || true
    pkill -f "projects/$name/bot.py" 2>/dev/null || true
  done
  echo "VPS desligada."
}

status() {
  echo "=== VPS-ANDROID ==="
  echo "Pasta: $PWD"
  echo -n "Painel (node server.js): "
  pgrep -f "node server.js" >/dev/null 2>&1 && echo "online — http://localhost:8080" || echo "parado (ligue com: vps start)"
  echo -n "sshd: "
  pgrep sshd >/dev/null 2>&1 && echo "online" || echo "parado"
  echo -n "Acesso remoto (cloudflared): "
  if pgrep -f "cloudflared tunnel" >/dev/null 2>&1; then
    url=""
    [ -f data/remote-state.json ] && url="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' data/remote-state.json | head -1)"
    echo "online${url:+ — $url}"
  elif command -v cloudflared >/dev/null 2>&1 || [ -x .vps/bin/cloudflared ]; then
    echo "instalado, desligado (ligue em Ajustes > Acesso remoto)"
  else
    echo "não instalado (instale em Ajustes > Acesso remoto)"
  fi
  echo "Projetos em projects/:"
  ls -1 projects/ 2>/dev/null || echo "(nenhum projeto ainda)"
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 1; start ;;
  status) status ;;
  export|verify|backup-auto|backup-config)
    check_node || exit 1
    shift
    node scripts/portability.js "$CMD" "$@"
    ;;
  import)
    # Importar troca data/projects/.vps: para a VPS, importa, liga de novo.
    check_node || exit 1
    shift
    stop
    if node scripts/portability.js import "$@"; then
      start
    else
      echo "Importação não concluída. A VPS ficou parada; ligue com: vps start"
      exit 1
    fi
    ;;
  remote)
    # Atalho: mostra o estado e o link atual do acesso remoto.
    status
    echo "Para ligar/desligar e ver o QR Code: painel > Ajustes > Acesso remoto."
    ;;
  *) echo "Uso: vps start | stop | status | restart | remote | export | import <pacote> --yes | verify <pacote> | backup-auto | backup-config" ;;
esac
