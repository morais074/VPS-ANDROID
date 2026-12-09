#!/data/data/com.termux/files/usr/bin/bash
# VPS-ANDROID - instalador completo para Termux
# Uso: bash install.sh
set -e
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
  nano unzip zip rsync

# 3. Acesso ao armazenamento do Android
termux-setup-storage || true

# 4. Python e Node para projetos de qualquer linguagem
pip install --upgrade pip || true
npm install -g pm2 || true

# 5. Pastas da VPS
mkdir -p ~/VPS-ANDROID/projects ~/VPS-ANDROID/logs
cd "$(dirname "$0")" || cd ~/VPS-ANDROID

# 6. Nunca dormir: wake-lock + sshd
termux-wake-lock || true
sshd || true

# 7. Atalho 'vps'
mkdir -p "$PREFIX/bin"
cp vps.sh "$PREFIX/bin/vps" 2>/dev/null || cp ./vps.sh "$PREFIX/bin/vps"
chmod +x "$PREFIX/bin/vps" vps.sh scripts/*.sh 2>/dev/null || true

echo ""
echo "Instalação concluída."
echo "Para ligar a VPS:  bash vps.sh start"
echo "Para o painel:     bash scripts/serve-panel.sh"
echo "A VPS só desliga com: bash vps.sh stop"
