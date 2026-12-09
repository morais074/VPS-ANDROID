#!/data/data/com.termux/files/usr/bin/bash
# Serve o painel da VPS em http://localhost:8080
# Uso: bash scripts/serve-panel.sh
set -e
cd "$(dirname "$0")/.."
echo "Painel da VPS em: http://localhost:8080"
echo "Abra no navegador do celular. Ctrl+C para parar."
python3 -m http.server 8080 --directory panel
