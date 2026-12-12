#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - instalador completo para Termux
# Uso: bash install.sh   (de dentro da pasta VPS-ANDROID)
set -e
cd "$(dirname "$0")"
echo "========================================"
echo " VPS-ANDROID - Instalando a VPS..."
echo "========================================"

# 1. Atualizar pacotes
pkg update -y
pkg upgrade -y

# 2. Pacotes base da VPS
pkg install -y \
  openssh termux-services termux-api \
  python nodejs git curl wget vim htop jq \
  nano unzip zip rsync tar
# Acesso remoto de qualquer lugar (Cloudflare Tunnel). Se o pacote falhar,
# o painel instala depois em Ajustes > Acesso remoto.
pkg install -y cloudflared || echo "Aviso: cloudflared não instalou agora — instale depois em Ajustes > Acesso remoto."

# 3. Node precisa ser >= 22.5 (banco usa o módulo built-in node:sqlite)
if ! node -e "require('node:sqlite')" 2>/dev/null; then
  echo "Node antigo detectado ($(node --version 2>/dev/null || echo 'sem node')). Atualizando..."
  pkg upgrade -y nodejs || true
fi
if ! node -e "require('node:sqlite')" 2>/dev/null; then
  echo ""
  echo "ERRO: o Node deste aparelho ainda não tem node:sqlite (precisa Node >= 22.5)."
  echo "Rode:  pkg update && pkg upgrade nodejs"
  echo "Confira com:  node --version   e depois rode bash install.sh de novo."
  exit 1
fi
echo "Node OK: $(node --version)"

# 4. Acesso ao armazenamento do Android
termux-setup-storage || true

# 5. Python e Node para projetos de qualquer linguagem
pip install --upgrade pip || true
npm install -g pm2 || true

# 6. Pastas da VPS (dentro desta pasta, onde o servidor roda)
mkdir -p projects logs data .vps

# 7. Nunca dormir: wake-lock + sshd
termux-wake-lock || true
# sshd precisa das chaves do host e da pasta de serviço; sem isso ele
# falha com erro de "service directory" em instalações novas.
ssh-keygen -A 2>/dev/null || true
mkdir -p "$PREFIX/var/run" 2>/dev/null || true
if command -v sv-enable >/dev/null 2>&1; then
  sv-enable sshd 2>/dev/null || sshd 2>/dev/null || true
else
  sshd 2>/dev/null || true
fi

# 8. Atalho 'vps' (funciona de qualquer pasta)
mkdir -p "$PREFIX/bin"
cp vps.sh "$PREFIX/bin/vps" 2>/dev/null || true
# O atalho precisa saber onde a VPS está instalada:
if [ -f "$PREFIX/bin/vps" ]; then
  sed -i "s|^VPS_HOME=.*|VPS_HOME=\"$PWD\"|" "$PREFIX/bin/vps" 2>/dev/null || true
fi
chmod +x "$PREFIX/bin/vps" vps.sh scripts/*.sh 2>/dev/null || true

echo ""
echo "========================================"
echo " Instalação concluída."
echo "========================================"
echo "Para ligar a VPS:   vps start     (ou: bash vps.sh start)"
echo "Painel no navegador do celular:  http://localhost:8080"
echo "Primeiro acesso: o painel pede para criar o administrador"
echo "(usuário + senha com no mínimo 8 caracteres, letra e número)."
echo "A VPS só desliga com:  vps stop"
echo "Acesso de qualquer lugar: painel > Ajustes > Acesso remoto > Ligar"
echo "(link HTTPS + QR Code; proteja com PIN extra e nunca compartilhe o link)."
