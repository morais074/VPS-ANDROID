# VPS MORAIS — APK v2 (servidor DENTRO do app, sem Termux)

Ordem do Wenderson 2026-12-12: "por logo um termux no ambiente do nosso app".
Feito: o APK embute um prefixo estilo Termux (pacotes binarios do repositorio
Termux, licencas em `assets/LICENSES.txt`) e roda o servidor dentro do app.

- **Abre o app -> servidor sobe sozinho** (foreground service + wake lock,
  reinicia se cair, botoes Reiniciar/Parar na notificacao e no Config).
  Painel abre quando `localhost:8080` responde. Sem Termux, sem `vps start`.
- **Primeira vez:** extrai o ambiente (~1 min): Node 26, git, python 3.14,
  bash, coreutils, curl, ssh, npm. Dados em `filesDir/vps` (data/projects
  preservados entre atualizacoes do APK).
- **Matriz de APKs (2.0.9), nome sem confusao:**
  | Arquivo | Para quem |
  |---|---|
  | `dist/morais-vps-arm64.apk` | celular/tablet ARM 64-bit (maioria, tablet M10) |
  | `dist/morais-vps-arm32.apk` | ARM 32-bit / Android Go (Redmi A2) |
  | `dist/morais-vps-x86_64.apk` | emulador PC 64-bit (MSI/BlueStacks) |
  | `dist/morais-vps-x86.apk` | emulador/PC Android 32-bit |
  Instalar o da arquitetura certa: o Java instala em qualquer um, mas o
  ambiente interno (Node/git/python) so roda na arquitetura dele.
- **targetSdk 28 de proposito:** Android 10+ proibe executar binario em
  pasta gravavel do app com targetSdk >= 29 (W^X). Com 28 o prefixo
  extraido executa igual ao Termux. Preco: sideload/emulador, fora da
  Play Store. Atualizacao pelo GitHub continua (banner Agora/Depois).
- **Termux completo (2.0.7):** terminal do painel roda qualquer comando
  (bash, coreutils, git, node, npm, python3, curl, ssh/scp/sftp, tar,
  zip/unzip, nano...). `pkg install <pacote>` / `apt install` /
  `dpkg -i arquivo.deb` funcionam de verdade: gerenciador proprio
  (`services/termuxpkg.js`) baixa do repo oficial do Termux, resolve
  dependencias, confere SHA256 e instala RELOCANDO para o nosso prefixo
  (shebang/config/RUNPATH) — o apt/dpkg originais nao servem aqui porque
  os pacotes trazem `/data/data/com.termux` gravado e nosso prefixo e
  outro. No primeiro boot instala sozinho, em background: wget,
  python-pip (pip/pip3) e ffmpeg+ffprobe (closure grande, ~dezenas de
  MB de download; desligar com arquivo `~/.morais-no-auto-pkg`).
  `pip install`, `npm install -g` e `wget <url>` tambem funcionam
  (wget via curl ate o real chegar). Aparelho reiniciou: volta sozinho
  (BOOT_COMPLETED). Config > Liberar bateria evita o Android matar.
  Matriz ao vivo: `GET /api/termux/status` (admin).
- **Limites honestos:** ffmpeg nao vem no APK (closure >100 MB
  instalado), chega no primeiro boot pela internet; sem compilador C
  pre-instalado (`pkg install clang` traz, node-gyp pode precisar);
  alguns pacotes procuram config/locale no caminho antigo do Termux
  (fallback inofensivo; env cobre TLS/git/python); Android pode matar
  em background agressivo de fabricante (notificacao fixa + wake lock
  + liberar bateria mitigam). Instalacao provada so no
  aparelho/emulador dele — na VM nao ha Android.
- **Caminhos avaliados:** nodejs-mobile = Node 18.20.4, sem `node:sqlite`
  que o servidor usa, descartado. proot+Alpine = camada extra, licenca
  GPLv2 do proot e download na primeira vez. Fork do Termux = GPLv3 no
  app inteiro. Prefixo proprio com pacotes Termux = Node atual, git e
  python de verdade, sem copiar codigo GPL nosso.

Build: `ARCH=all ./build-apk.sh` (ou `aarch64`/`arm`/`x86_64`/`i686`;
bootstrap novo: `node tools/build-bootstrap.js <arch>`). O script
regenera `assets/vps-server.tar.gz` do fonte atual antes de empacotar.

---

# VPS MORAIS — APK (app companion)

APK nativo (Java puro, sem Gradle) que abre o painel da VPS numa WebView.
**Ele não roda o servidor Node dentro do APK** — o servidor continua no
Termux (neste aparelho) ou em outro aparelho/servidor. O porquê está na
seção "Servidor dentro do APK" abaixo.

## O que o app faz

- **Primeira tela:** pergunta onde está o painel. Padrão
  `http://localhost:8080` (Termux no mesmo aparelho); aceita IP da rede
  (`http://192.168.0.10:8080`) ou o link fixo HTTPS da VPS. Fica salvo.
- **Login:** é o login do próprio painel, dentro da WebView. Cookies
  persistem (flush ao pausar/fechar), então a sessão de 3 dias do painel
  continua valendo. Em **Config** dá para limpar a sessão (sair da conta).
- **Config:** trocar endereço, checar atualização, ligar/desligar a
  notificação fixa, sair da conta.
- **Atualização:** ao abrir, consulta a API do GitHub
  (`morais074/VPS-ANDROID`): primeiro `releases/latest` (se a tag for maior
  que a versão instalada, oferece o `.apk` da release), depois
  `commits/main` (se o commit mudou desde a última checagem, avisa).
  Mostra **"Nova Atualização Disponível — Deseja atualizar? Agora / Depois"**.
  "Agora" abre o download; "Depois" silencia aquela versão/commit.
  > Hoje o repo ainda não tem release publicada (API responde 404), então
  > vale o aviso por commit e o "Agora" abre a página de releases. Para
  > atualização em 1 toque: publicar uma release com tag maior (ex. `v1.0.1`)
  > e o `morais-vps.apk` anexado.
- **Painel fora do ar:** tela própria em pt-BR mandando rodar `vps start`
  no Termux e tocar em Recarregar (nada de erro cru do navegador).
- **Upload/download** do painel funcionam (seletor de arquivos nativo;
  download abre no app padrão).
- **Notificação fixa (opcional, desligada por padrão):** serviço em
  primeiro plano só para o Android não matar o app tão fácil. Não roda
  servidor nenhum.
- **Permissões mínimas:** internet, estado da rede, notificações e
  foreground-service. Sem acesso amplo a arquivos.

## Instalar

1. Copie `dist/morais-vps.apk` para o celular e toque nele
   (permita "instalar de fontes desconhecidas" para o app de arquivos).
2. Abra **VPS MORAIS**, confirme o endereço do painel e faça login.
3. Servidor no mesmo aparelho: o Termux precisa estar com `vps start`
   rodando. O APK substitui o navegador, não o Termux — por enquanto.

## Build (reprodutível, sem Gradle)

Requer JDK 17 + Android SDK (`platforms;android-34`, `build-tools;34.0.0`):

```bash
JAVA_HOME=/caminho/jdk17 ANDROID_HOME=/caminho/android-sdk ./build-apk.sh
```

O script faz: `aapt2 compile/link` → `javac` → `d8` → `zipalign` →
`apksigner sign/verify` → `aapt dump badging`. Saída: `dist/morais-vps.apk`.

Assinatura: por padrão usa uma chave **debug** gerada em
`~/.morais-vps-signing/debug.keystore` (fora do repositório, no
`.gitignore`). Serve para instalar/testar. Para distribuir para clientes,
gere uma chave própria e nunca a perca — sem ela não dá para atualizar o
app instalado:

```bash
KEYSTORE=/caminho/release.keystore KEYSTORE_PASS=... KEY_ALIAS=morais ./build-apk.sh
```

> Atenção: trocar a chave depois obriga desinstalar e reinstalar.
> Decida a chave definitiva antes de mandar para muita gente.

## Servidor dentro do APK — viabilidade (honesto)

Meta final: um APK só, sem Termux, com o `server.js` rodando dentro.
É possível, mas não é "empacotar e pronto". Opções reais:

| Caminho | Como funciona | Problema |
|---|---|---|
| **nodejs-mobile** (fork do Node p/ Android/iOS) | `libnode.so` arm64 dentro do APK, servidor roda em processo separado do app | Projeto com manutenção lenta; precisa compilar/integrar nativo (NDK/CMake), APK cresce ~30–50 MB; módulos nativos do npm precisam rebuild arm64 |
| **Capacitor + plugin NodeJS** (ex. capacitor-nodejs) | Mesma ideia via plugin | Depende do nodejs-mobile por baixo; mesma manutenção |
| **Node oficial arm64 solto no APK** | Baixar o binário `node` linux-arm64 e executar | **Bloqueado no Android 10+**: app não pode executar binário baixado/extraído em pasta gravável (regra W^X). Só executa o que está na pasta de libs nativas do APK — ou seja, precisa vir como `.so` empacotado, que é exatamente o truque do nodejs-mobile/Termux |
| **Ponte com o Termux** (app chama o Termux via intent/`RUN_COMMAND`) | APK manda o Termux subir o servidor | Continua precisando do Termux instalado; é automação, não substituição |

E mesmo com o Node dentro, a VPS faz mais que rodar `server.js`:

- **Projetos dos usuários** executam código (bots, apps) — spawn de
  processos filhos a partir do app esbarra no mesmo W^X e nas restrições
  de background do Android 12+ (processos filhos são mortos).
- **Git, ffmpeg, unzip, build tools** dos projetos são binários que
  teriam de vir empacotados como libs nativas por arquitetura
  (arm64/armv7/x86_64) — o Termux já resolve isso com o repositório dele.
- **Rodar 24h** exige foreground service + isenção de bateria; fabricantes
  (Xiaomi/Samsung) matam mesmo assim. No Termux o problema é o mesmo,
  mas lá já está mapeado/documentado no TESTE.md.
- **Atualizar o servidor** sem atualizar o APK: baixar JS novo do GitHub
  e rodar é permitido (JS é dado, não binário) — essa parte é fácil e o
  sistema de update da VPS já faz.

### Caminho recomendado até lá

1. **Agora (este APK):** companion — some o navegador, fica login
   persistente, update pelo GitHub e cara de app. Servidor no Termux.
2. **Passo 2:** ponte Termux — o APK detecta se o painel responde; se não,
   dispara o Termux (`RUN_COMMAND`, precisa `allow-external-apps=true` no
   `termux.properties`) para rodar `vps start` sozinho. Um toque só.
3. **Passo 3 (embedded de verdade):** protótipo com nodejs-mobile rodando
   só o painel (sem executar projetos) e medir: tamanho, bateria,
   estabilidade com a tela apagada. Se passar, migrar o resto e decidir o
   que continua exigindo Termux (execução de projetos/git/ffmpeg).

Não prometer "sem Termux" antes do passo 3 passar em aparelho real.
