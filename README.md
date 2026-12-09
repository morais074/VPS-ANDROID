# VPS-ANDROID

VPS completa no Android, via Termux. Baixa o repositório, roda o instalador e pronto: o aparelho vira uma VPS profissional, que só desliga quando você quiser.

Painel web em `panel/index.html` servido pelo backend real `server.js` (Node, só módulos built-in, sem npm install): Início, Projetos, Editor, Terminal, IA, Banco, Registros e Ajustes — todos funcionam de verdade. Se o backend estiver desligado, o painel mostra os dados de exemplo e o aviso "Backend offline — rode node server.js".

## Aparelhos de exemplo no painel

- Tablet M10 — 1800 MB
- A05 — 3800 MB

Projetos de exemplo: `studio-backend`, `bot-vendas`, `9router`.

## Instalação no Android (Termux)

1. Instale o Termux (F-Droid, não a Play Store) e o Termux:API.
2. No Android: Configurações > Bateria > Termux > Sem restrições. Desative a otimização de bateria do Termux, senão o Android mata a VPS dormindo.
3. Clone e instale:

```bash
pkg update && pkg install -y git
git clone https://github.com/morais074/VPS-ANDROID.git
cd VPS-ANDROID
bash install.sh
```

4. Para ligar a VPS (isso já liga o servidor do painel junto):

```bash
bash vps.sh start
```

5. Abra no navegador do celular: `http://localhost:8080`

Se quiser rodar só o painel, sem o resto: `bash scripts/serve-panel.sh`

## Nunca dormir

- `termux-wake-lock` é ativado pelo instalador e pelo `vps.sh start`.
- Mantenha o Termux aberto em segundo plano e o carregador conectado quando for deixar 24h.
- A VPS só desliga com `bash vps.sh stop`.

## O que o instalador faz

- `pkg update`, instala: `openssh`, `termux-services`, `python`, `nodejs`, `git`, `curl`, `wget`, `vim`, `htop`, `jq`, `termux-api`
- Configura armazenamento (`termux-setup-storage`)
- Ativa `sshd` e `termux-wake-lock`
- Cria as pastas `projects/` (seus projetos, qualquer linguagem) e `panel/`
- Cria o comando `vps` (atalho para `vps.sh`)

## Projetos

Coloque cada projeto em `projects/<nome-do-projeto>/`. Pode ser bot, site, API, qualquer linguagem. Para subir um projeto novo pelo painel, use Projetos > Adicionar projeto, com o link do GitHub.

## O que cada aba do painel faz de verdade

- **Início** — projetos online, memória livre e uso por aparelho (dados reais de `/api/status` e `/api/projects`).
- **Projetos** — lista os projetos de `projects/`. O interruptor liga/para de verdade (roda `start.sh`, `npm start`, `node server-app.js` ou `python main.py`, com log em `logs/<projeto>.log`). O menu de aparelho grava a escolha em `.vps/projects.json`. "Adicionar projeto" cria a pasta e, se colar um link do GitHub, faz `git clone`.
- **Editor** — escolhe o projeto, lista os arquivos de verdade, abre, edita e salva (`POST /api/projects/:nome/file`). O botão "Conectar GitHub" por enquanto só mostra um aviso — o GitHub é conectado ao criar o projeto, com o link.
- **Terminal** — roda comandos de verdade no servidor (`POST /api/exec`, 10 s de limite). `pm2 list` mostra os projetos, `ajuda` mostra os comandos, `limpar` limpa a tela.
- **IA** — pergunta de verdade para a IA do provedor escolhido (OpenRouter, Google Gemini ou NVIDIA NIM), usando a chave guardada em Ajustes. Sem chave, avisa para adicionar uma.
- **Banco** — guarda valores em `data/vps-data.json` (chave_api, meta_do_mes, estado_bot e outras). Os valores nunca aparecem na tela, só "••••••••".
- **Registros** — mostra as últimas 200 linhas de `logs/*.log`, com filtro "Ver só erros".
- **Ajustes** — guarda as chaves de IA em `data/keys.json` (permissão 600, nunca voltam para a tela). Tema, cor e tamanho da letra ficam no navegador.

## API do backend (`server.js`)

Node com só módulos built-in (`http`, `fs`, `child_process`, `path`, `url`), porta 8080, sem dependências:

| Rota | O que faz |
|---|---|
| `GET /api/status` | uptime, memória livre/total, hostname, projetos online |
| `GET/POST /api/projects` | lista / cria projeto (com `git clone` se passar link) |
| `POST /api/projects/:nome/start` | inicia o projeto e grava o PID em `.vps/` |
| `POST /api/projects/:nome/stop` | mata o processo e apaga o PID |
| `POST /api/projects/:nome/move` | grava o aparelho em `.vps/projects.json` |
| `GET /api/projects/:nome/files` | lista arquivos (sem `node_modules` e `.git`) |
| `GET/POST /api/projects/:nome/file` | lê / salva um arquivo do projeto |
| `POST /api/exec` | roda um comando (10 s) |
| `GET /api/logs?errors_only=0\|1` | últimas 200 linhas dos logs |
| `GET/POST /api/db` | guarda valores (só os nomes das chaves voltam) |
| `GET/POST/DELETE /api/keys` | guarda chaves de IA (nunca voltam para a tela) |
| `POST /api/ai` | pergunta à IA (OpenRouter, Gemini ou NVIDIA NIM) |

## Limite da v2 (um aparelho só)

Mover um projeto para outro aparelho (ex: do Tablet M10 para o A05) por enquanto só **grava a escolha** — o projeto continua rodando neste aparelho. Para executar de verdade num segundo Android, os dois aparelhos precisam estar ligados na mesma rede e com o servidor rodando, e isso ainda não está feito.

## Próximos passos

- [ ] Executar projetos de verdade num segundo aparelho (multi-device)
- [ ] Sistema de atualização (OTA): botão que analisa um arquivo e injeta atualização automática, sem reinstalar
- [ ] Testar os projetos Fábrica de Vídeos e o outro projeto de teste nesta VPS
