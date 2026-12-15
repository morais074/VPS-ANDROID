#!/usr/bin/env bash
# Build manual do APK VPS MORAIS — sem Gradle.
# Requer: JDK 17 + Android SDK com platforms;android-34 e build-tools;34.0.0
# Uso: ARCH=aarch64|arm|x86_64|i686|all ./build-apk.sh
# Sem as variaveis, procura em ../../.toolchains (layout usado na VM do Morais).
set -euo pipefail
cd "$(dirname "$0")"
APP_DIR="$PWD"

if [ "${ARCH:-}" = "all" ]; then
  ARCH=aarch64 "$0"
  ARCH=arm "$0"
  ARCH=x86_64 "$0"
  ARCH=i686 "$0"
  exit 0
fi

# Codigo do servidor SEMPRE do fonte atual: antes o vps-server.tar.gz era
# gerado a mao e o APK saia com codigo velho sem ninguem perceber.
echo "==> vps-server.tar.gz (do fonte atual)"
# Carimbo do commit do codigo: sem ele o painel nao sabe em que versao
# esta, o banner de atualizacao fica eterno e o check sempre diz
# "desatualizado". CODE_COMMIT explicito vence; senao, ultimo head do
# registro de sync do GitHub ao lado da pasta do projeto.
CODE_COMMIT="${CODE_COMMIT:-}"
if [ -z "$CODE_COMMIT" ] && [ -f "$APP_DIR/../../vps-android.muse-github-snapshot-sync.json" ]; then
  CODE_COMMIT="$(python3 -c "
import json,sys
try:
    data=json.load(open(sys.argv[1]))
    print(data[-1].get('commit_sha','') if data else '')
except Exception:
    print('')
" "$APP_DIR/../../vps-android.muse-github-snapshot-sync.json")"
fi
STAMP_DIR="$(mktemp -d)"
if echo "$CODE_COMMIT" | grep -Eq '^[0-9a-f]{40}$'; then
  echo "$CODE_COMMIT" > "$STAMP_DIR/.code-commit"
  echo "    .code-commit: $CODE_COMMIT"
else
  echo "    AVISO: sem CODE_COMMIT valido, APK sai sem carimbo de versao"
fi
if [ -f "$STAMP_DIR/.code-commit" ]; then
  tar -czf assets/vps-server.tar.gz -C "$APP_DIR/.." \
    server.js services panel scripts supabase tests install.sh vps.sh supabase-public.json \
    CUSTOS-LIMITES.md MIGRACAO.md README.md RESEARCH-LINK-FIXO.md \
    RESTAURACAO.md SUPABASE.md TESTE.md \
    -C "$STAMP_DIR" .code-commit
else
  tar -czf assets/vps-server.tar.gz -C "$APP_DIR/.." \
    server.js services panel scripts supabase tests install.sh vps.sh supabase-public.json \
    CUSTOS-LIMITES.md MIGRACAO.md README.md RESEARCH-LINK-FIXO.md \
    RESTAURACAO.md SUPABASE.md TESTE.md
fi
rm -rf "$STAMP_DIR"
case "$(tar -tzf assets/vps-server.tar.gz)" in
  *'services/termuxpkg.js'*) ;;
  *) echo "vps-server.tar.gz sem services/termuxpkg.js"; exit 1 ;;
esac
case "$(tar -tzf assets/vps-server.tar.gz)" in
  *'services/cloudaccount.js'*'supabase-public.json'*) ;;
  *) echo "vps-server.tar.gz sem cloudaccount/supabase-public.json"; exit 1 ;;
esac

if [ -z "${JAVA_HOME:-}" ] && [ -x "$APP_DIR/../../.toolchains/jdk17/bin/java" ]; then
  JAVA_HOME="$(cd "$APP_DIR/../../.toolchains/jdk17" && pwd)"
fi
if [ -z "${ANDROID_HOME:-}" ] && [ -d "$APP_DIR/../../.toolchains/android-sdk" ]; then
  ANDROID_HOME="$(cd "$APP_DIR/../../.toolchains/android-sdk" && pwd)"
fi
: "${JAVA_HOME:?Defina JAVA_HOME (JDK 17)}"
: "${ANDROID_HOME:?Defina ANDROID_HOME (Android SDK)}"
export JAVA_HOME ANDROID_HOME
export PATH="$JAVA_HOME/bin:$PATH"

BT="$ANDROID_HOME/build-tools/34.0.0"
ANDROID_JAR="$ANDROID_HOME/platforms/android-34/android.jar"
[ -x "$BT/aapt2" ] || { echo "Falta build-tools 34.0.0 em $BT"; exit 1; }
[ -f "$ANDROID_JAR" ] || { echo "Falta platform android-34: $ANDROID_JAR"; exit 1; }

BUILD="$APP_DIR/build"
DIST="$APP_DIR/dist"
rm -rf "$BUILD"
mkdir -p "$BUILD/compiled" "$BUILD/classes" "$BUILD/dex" "$DIST"

echo "==> aapt2 compile"
"$BT/aapt2" compile --dir res -o "$BUILD/compiled/res.zip"

echo "==> aapt2 link"
# APK por arquitetura, nome sem confusao:
#   aarch64 -> morais-vps-arm64.apk   (celular/tablet 64-bit)
#   arm     -> morais-vps-arm32.apk   (Redmi A2 e Android Go 32-bit)
#   x86_64  -> morais-vps-x86_64.apk  (emulador 64-bit)
#   i686    -> morais-vps-x86.apk     (emulador/PC Android 32-bit)
# So o bootstrap da arquitetura entra, pra nao dobrar o tamanho.
ARCH="${ARCH:-aarch64}"
case "$ARCH" in
  aarch64) ABI=arm64-v8a; OUT=arm64;;
  arm) ABI=armeabi-v7a; OUT=arm32;;
  x86_64) ABI=x86_64; OUT=x86_64;;
  i686) ABI=x86; OUT=x86;;
  *) echo "ARCH invalida: $ARCH"; exit 1;;
esac
[ -f "assets/bootstrap-$ARCH.tar.gz" ] || { echo "Falta assets/bootstrap-$ARCH.tar.gz (node tools/build-bootstrap.js $ARCH)"; exit 1; }
mkdir -p "$BUILD/assets"
cp "assets/bootstrap-$ARCH.tar.gz" assets/vps-server.tar.gz assets/LICENSES.txt "$BUILD/assets/"
"$BT/aapt2" link \
  -o "$BUILD/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest AndroidManifest.xml \
  --java "$BUILD/gen" \
  -A "$BUILD/assets" \
  -0 gz \
  --min-sdk-version 24 --target-sdk-version 28 \
  "$BUILD/compiled/res.zip"

echo "==> javac"
find src "$BUILD/gen" -name '*.java' > "$BUILD/sources.txt"
# -classpath (nao -bootclasspath): lambdas precisam do LambdaMetafactory do JDK;
# o d8 --min-api 24 faz o desugar final para o Android.
javac -encoding UTF-8 -source 8 -target 8 -classpath "$ANDROID_JAR" \
  -d "$BUILD/classes" @"$BUILD/sources.txt"

echo "==> d8"
"$BT/d8" --release --lib "$ANDROID_JAR" --min-api 24 \
  --output "$BUILD/dex" $(find "$BUILD/classes" -name '*.class')

echo "==> empacota classes.dex"
cp "$BUILD/unsigned.apk" "$BUILD/with-dex.apk"
(cd "$BUILD/dex" && zip -q "$BUILD/with-dex.apk" classes.dex)

echo "==> zipalign"
"$BT/zipalign" -f -p 4 "$BUILD/with-dex.apk" "$BUILD/aligned.apk"

# Chave de assinatura: FORA do repositorio, nunca versionada.
# Padrao debug (android/android) so para teste local. Para distribuir,
# gere uma chave propria e aponte KEYSTORE/KEYSTORE_PASS/KEY_ALIAS.
KEYSTORE="${KEYSTORE:-$HOME/.morais-vps-signing/debug.keystore}"
KEYSTORE_PASS="${KEYSTORE_PASS:-android}"
KEY_ALIAS="${KEY_ALIAS:-androiddebugkey}"
if [ ! -f "$KEYSTORE" ]; then
  echo "==> gerando keystore debug em $KEYSTORE (fora do repo)"
  mkdir -p "$(dirname "$KEYSTORE")"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$KEYSTORE_PASS" \
    -keypass "$KEYSTORE_PASS" -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 \
    -validity 10000 -dname "CN=VPS MORAIS Debug,O=MORAIS,C=BR" >/dev/null 2>&1
fi

echo "==> apksigner sign"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYSTORE_PASS" \
  --ks-key-alias "$KEY_ALIAS" --key-pass "pass:$KEYSTORE_PASS" \
  --out "$DIST/morais-vps-$OUT.apk" "$BUILD/aligned.apk"

echo "==> apksigner verify"
"$BT/apksigner" verify --verbose --print-certs "$DIST/morais-vps-$OUT.apk"
echo "==> aapt dump badging"
"$BT/aapt" dump badging "$DIST/morais-vps-$OUT.apk" | head -8
ls -lh "$DIST/morais-vps-$OUT.apk"
echo "OK: $DIST/morais-vps-$OUT.apk"
