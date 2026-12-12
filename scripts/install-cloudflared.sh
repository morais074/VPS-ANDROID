#!/usr/bin/env bash
# Instala o cloudflared (Cloudflare Tunnel) para o acesso remoto da VPS.
# Termux/Android: pacote oficial do repositório Termux (pkg install cloudflared).
# Linux: binário oficial da Cloudflare em .vps/bin/cloudflared.
set -e
cd "$(dirname "$0")/.."

if command -v cloudflared >/dev/null 2>&1; then
  echo "cloudflared já instalado: $(cloudflared --version 2>/dev/null | head -1)"
  exit 0
fi
if [ -x ".vps/bin/cloudflared" ]; then
  echo "cloudflared já instalado em .vps/bin: $(.vps/bin/cloudflared --version 2>/dev/null | head -1)"
  exit 0
fi

# Termux (Android): o pacote do repositório é compilado para Android.
if [ -n "$PREFIX" ] && case "$PREFIX" in *com.termux*) true;; *) false;; esac; then
  echo "Instalando cloudflared pelo repositório do Termux..."
  pkg install -y cloudflared
  cloudflared --version
  exit 0
fi

# Linux genérico: release oficial do GitHub da Cloudflare.
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ASSET="cloudflared-linux-amd64" ;;
  aarch64|arm64) ASSET="cloudflared-linux-arm64" ;;
  armv7l|armhf) ASSET="cloudflared-linux-arm" ;;
  *) echo "Arquitetura não suportada automaticamente: $ARCH"; echo "Instale manualmente: https://developers.cloudflare.com/tunnel/downloads/"; exit 1 ;;
esac
mkdir -p .vps/bin
URL="https://github.com/cloudflare/cloudflared/releases/latest/download/$ASSET"
echo "Baixando $URL"
if command -v curl >/dev/null 2>&1; then
  curl -fL --retry 3 -o .vps/bin/cloudflared.tmp "$URL"
elif command -v wget >/dev/null 2>&1; then
  wget -O .vps/bin/cloudflared.tmp "$URL"
else
  echo "Precisa de curl ou wget para baixar o cloudflared."
  exit 1
fi
chmod +x .vps/bin/cloudflared.tmp
mv .vps/bin/cloudflared.tmp .vps/bin/cloudflared
.vps/bin/cloudflared --version
echo "cloudflared instalado em .vps/bin/cloudflared"
