#!/usr/bin/env bash
# Ponte de atualização (uma vez só) para o APK 2.0.2 instalado:
# aquela versão só sabia atualizar via git e a pasta do servidor no app
# não é um clone — então o banner nunca conseguia aplicar. Este script
# roda no Terminal DENTRO do app, baixa o código novo do GitHub com o
# token já conectado, troca só o código (data/projects/logs/.vps ficam)
# e registra o commit. Depois disso o banner "Nova Atualização
# Disponível — Agora" atualiza sozinho, sem reinstalar nada.
set -euo pipefail
ROOT="${VPS_ROOT:-$PWD}"
REPO="${VPS_UPDATE_REPO:-morais074/VPS-ANDROID}"
cd "$ROOT"
[ -f server.js ] || { echo "ERRO: rode dentro da pasta do servidor da VPS (Terminal do painel)."; exit 1; }
TOKEN="$(node -pe "try{require('./data/github.json').token||''}catch(e){''}")"
if [ -z "$TOKEN" ] && [ -z "${BRIDGE_REPO_URL:-}" ]; then
  echo "ERRO: GitHub não conectado. Ajustes > Conexões > conectar GitHub primeiro."
  exit 1
fi
CLONE_URL="${BRIDGE_REPO_URL:-https://${TOKEN}@github.com/${REPO}.git}"
TMP="$ROOT/data/.bridge-clone"
rm -rf "$TMP"
echo "Baixando código novo do GitHub..."
git clone --depth 1 --quiet "$CLONE_URL" "$TMP"
COMMIT="$(git -C "$TMP" rev-parse HEAD)"
# Valida antes de tocar no código atual.
node --check "$TMP/server.js"
for f in "$TMP"/services/*.js; do node --check "$f"; done
# Backup do código atual (mesmo lugar do atualizador novo).
STAMP="$(date +%Y%m%d%H%M%S)-bridge"
BACKUP="$ROOT/data/code-backups/$STAMP"
mkdir -p "$BACKUP"
for e in server.js services panel scripts supabase tests install.sh vps.sh; do
  [ -e "$ROOT/$e" ] && cp -a "$ROOT/$e" "$BACKUP/$e"
done
for f in "$ROOT"/*.md; do [ -f "$f" ] && cp -a "$f" "$BACKUP/"; done
printf '{"createdAt":"%s","commit":null}\n' "$(date -u +%FT%TZ)" > "$BACKUP/.backup.json"
# Troca só o código. data/, projects/, logs/, .vps/ NÃO são tocados.
for e in server.js services panel scripts supabase tests install.sh vps.sh; do
  if [ -e "$TMP/$e" ]; then rm -rf "$ROOT/$e"; cp -a "$TMP/$e" "$ROOT/$e"; fi
done
for f in "$TMP"/*.md; do [ -f "$f" ] && cp -a "$f" "$ROOT/"; done
rm -f "$ROOT/panel/index.min.html" # fonte vence; min velho nunca servido
printf '%s\n' "$COMMIT" > "$ROOT/.code-commit"
printf 'panel:%s\n' "$(printf '%s' "$COMMIT" | cut -c1-12)" > "$ROOT/.code-version"
node -e "const fs=require('fs');fs.mkdirSync('data',{recursive:true});fs.writeFileSync('data/selfupdate.json',JSON.stringify({commit:'$COMMIT',previousCommit:null,backupDir:'data/code-backups/$STAMP',updatedAt:new Date().toISOString(),pendingHealth:true,via:'bridge'},null,2),{mode:0o600})"
rm -rf "$TMP"
echo "PRONTO: código atualizado para $(printf '%s' "$COMMIT" | cut -c1-12). Dados, projetos e conexões preservados."
echo "Agora toque em CONFIG (topo do app) > Reiniciar servidor."
echo "Da próxima vez é só tocar Agora no aviso Nova Atualização Disponível."
