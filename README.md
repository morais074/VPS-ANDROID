# VPS-ANDROID

VPS completa no Android, via Termux. Baixa o repositório, roda o instalador e pronto: o aparelho vira uma VPS profissional, que só desliga quando você quiser.

Painel web em `panel/index.html` servido pelo backend real `server.js` (Node, só módulos built-in, sem npm install): Início, Projetos, Editor (IDE), Terminal, Arquivos, Monitor, Portas, Pacotes, Agendamentos, Backups, SSH, Banco, Registros, IA, Segurança e Ajustes — todos funcionam de verdade. Se o backend estiver desligado, o painel mostra "Backend offline — rode node server.js" (sem dados falsos).

**Requisito: Node.js ≥ 22.5** (o banco usa o módulo built-in `node:sqlite`). Confira com `node -e "require('node:sqlite')"`; se der erro, atualize com `pkg upgrade nodejs` no Termux.

## Primeiro acesso

Na primeira vez que abrir o painel, ele pede para **criar o administrador**: escolha um usuário e uma senha com no mínimo 8 caracteres, com letra e número, e confirme a senha. Guarde bem — é com ela que você entra depois. Sem login, ninguém acessa nada da VPS.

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

> Se o repositório estiver **privado**, o `git clone` pede login do GitHub. Nesse caso, crie um token em `github.com/settings/tokens` (clássico, escopo `repo`) e cole o token quando ele pedir a senha. Depois de instalado, conecte o mesmo token em Ajustes > Conexões > GitHub para a atualização automática funcionar.

4. Para ligar a VPS (isso já liga o servidor do painel junto):

```bash
vps start
```

5. Abra no navegador do celular: `http://localhost:8080` e crie o administrador (primeiro acesso).

Para desligar: `vps stop`. Para ver se está tudo ligado: `vps status`.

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
- **Editor (IDE)** — árvore de arquivos, abas, destaque de sintaxe, minimapa, terminal integrado, painel Git (status/add/commit/push/pull/log) e faixa de IA, tudo sobre os arquivos reais do projeto.
- **Arquivos** — navegar, enviar (upload), baixar, criar pasta, renomear e excluir arquivos do projeto.
- **Monitor** — CPU, memória, rede e disco reais de `/proc`, com gráficos e lista de processos (encerrar processo com confirmação). Só admin.
- **Portas** — portas em escuta reais, com o processo dono. Só admin.
- **Pacotes** — pacotes instalados do Termux (`pkg`) e instalar/remover pelo painel. Só admin.
- **Agendamentos** — tarefas com expressão cron executadas pelo próprio servidor (funciona sem crontab), com log de cada execução. Só admin.
- **Backups** — criar, baixar, restaurar e excluir backup `.tar.gz` de `data/` + `projects/` + `.vps/`. Restaurar cria um snapshot antes. Só admin.
- **Portabilidade (mudar de provedor)** — na tela Backups: **Exportar tudo** gera UM pacote com todos os dados (banco com snapshot consistente, projetos, uploads, configurações; manifesto com SHA-256 de cada arquivo) para baixar; **Importar pacote** na VPS nova verifica tudo, faz backup automático do estado atual e troca sem perder nada. Segredos só entram criptografados com senha. Backup automático agendado (padrão: diário, mantém 7) em pasta configurável/sincronizável. CLI: `vps export|verify|import|backup-auto|backup-config`. Guia completo (AWS, Linux, Supabase): [MIGRACAO.md](MIGRACAO.md).
- **SSH** — estado do `sshd`, chaves autorizadas (adicionar/remover) e ligar/desligar. Só admin.
- **Banco** — visualizador das tabelas do SQLite do painel (somente leitura, respeita o RLS e mascara senhas/tokens) + os valores chave-valor.
- **Atualizações da própria VPS** — o servidor confere no boot (e em Ajustes > Verificar atualizações) se o repositório tem versão nova; se tiver, o painel pergunta "Há uma atualização disponível, deseja atualizar?" e, no sim, faz `git pull` e reinicia sozinho.
- **Central de Atualizações (OTA de todos os apps)** — tela **Atualizações** (Administração): a VPS escuta o GitHub dos apps registrados (Quadro, Fábrica, Otimizador, Bot da Loja, VPS; no boot e a cada 15 min, token opcional de Ajustes > Conexões) e serve um manifesto público assinado (Ed25519) em `GET /api/updates/manifest?app=<id>&current=<versão-ou-commit>&device=<id>`. Quando muda algo no GitHub, publica sozinho (desligável por app) e o app mostra "Nova Atualização Disponível — deseja atualizar? [Agora] [Depois]". No painel: versão atual × publicada, changelog dos commits, **Verificar agora**, **Publicar**, **forçar** (ignora rollout) e **rollout** (% de aparelhos, determinístico por `hash(device+app)`). Estado em `data/updates.json` (600, sem token), chave de assinatura em `data/updates-signing-key.json` (600); `manifestHash` = sha256 do JSON canônico dos campos (sem hash/assinatura/chave) e `signature` = Ed25519 base64 sobre o hash. O repo do Otimizador não estava confirmado: nasce vazio e editável na tela. Erros honestos por app (offline, 404/privado sem token, rate limit).
- **Terminal** — roda comandos de verdade no servidor (`POST /api/exec`, 10 s de limite). `pm2 list` mostra os projetos, `ajuda` mostra os comandos, `limpar` limpa a tela.
- **IA** — pergunta de verdade para a IA do provedor escolhido (OpenRouter, Google Gemini ou NVIDIA NIM), usando a chave guardada em Ajustes. Sem chave, avisa para adicionar uma.
- **Registros** — mostra as últimas 200 linhas de `logs/*.log`, com filtro "Ver só erros".
- **Ajustes** — guarda as chaves de IA em `data/keys.json` (permissão 600, nunca voltam para a tela). Tema, cor e tamanho da letra ficam no navegador.
- **Conexões** (em Ajustes) — GitHub e Stripe, que ficam conectados mesmo depois de reiniciar a VPS. Veja a seção abaixo.
- **Acesso remoto** (em Ajustes) — link HTTPS público (Cloudflare) + QR Code para abrir a VPS de qualquer lugar, PIN extra, alternativa privada Tailscale e links por projeto. Veja a seção abaixo.

## Conexões (GitHub e Stripe)

Em **Ajustes > Conexões** há um cartão para cada um. Cole o token/chave no campo (tipo senha) e toque em **Conectar**. O painel mostra um ponto verde com o login (GitHub) ou o nome da conta (Stripe) quando conectado, e um botão **Desconectar** para remover.

- **GitHub** — crie um token em `github.com/settings/tokens` (clássico, escopo `repo`). O token é validado na hora (`GET https://api.github.com/user`) e guardado em `data/github.json` (permissão 600). Ele nunca aparece na tela, nos logs ou nas respostas. Com ele conectado, a VPS consegue clonar até repositórios **privados** ao criar um projeto com o link do GitHub.
- **Stripe** — infraestrutura de pagamentos para vender seus produtos, bots e assinaturas a partir da VPS (a VPS em si não é vendida). Dashboard > Developers > API keys > Secret key. Use `sk_test_` para testes e `sk_live_` só para produção. A chave é validada na hora (`GET https://api.stripe.com/v1/account`) e guardada em `data/stripe.json` (permissão 600), junto com o signing secret do webhook. O painel mostra o estado honesto: **modo teste**, **MODO LIVE (pagamentos reais)** ou desconectado — e a chave nunca aparece na tela, nos logs ou nas respostas. Alternativa por ambiente: `STRIPE_SECRET_KEY` (ou `STRIPE_TEST_SECRET`) e `STRIPE_WEBHOOK_SECRET`; o painel tem prioridade.

### Billing Stripe (checkout, assinaturas, webhook)

- **Catálogo** — botão **Sincronizar produtos e preços** no cartão Stripe (ou `POST /api/stripe/sync`): produtos e preços da Stripe são espelhados no SQLite (`billing_products`/`billing_prices`); o que sumir da Stripe vira inativo aqui.
- **Checkout** — `POST /api/billing/checkout` (com sessão) cria sessão de Checkout de **assinatura** (`mode: "subscription"`, com `trial_days` opcional) ou **pagamento único** (`mode: "payment"`), por `price_id`, por `price_data` ou por preço **regional**: Brasil em R$ fixo, América Latina na moeda local no nível do preço em BRL, resto do mundo em libra convertida (`regional: {country, brl_amount, gbp_amount, fx_rate, product_name}`; o `fx_rate` é a cotação ao vivo buscada por quem chama — sem cotação, erro honesto, nada é inventado). `POST /api/billing/quote` só calcula o preço regional. Métodos: omita `payment_method_types` para os métodos automáticos do Dashboard, ou passe a lista (ex: `["pix","boleto","card"]` no Brasil). **Sem Stripe Tax** (`automatic_tax` sempre desligado). `success_url`/`cancel_url` reais são obrigatórias (https, ou http em localhost para teste).
- **Webhook** — `POST /api/stripe/webhook` é o único endpoint público: quem autentica é a assinatura HMAC da Stripe (janela anti-replay de 5 min), verificada com o signing secret (`whsec_...`) colado no painel. Processamento **idempotente** (evento repetido responde `duplicate: true` sem duplicar estado) e auditado. Eventos tratados: `checkout.session.completed` (+ async/expired), `customer.subscription.created/updated/deleted`, `customer.created/updated`, `invoice.paid`, `invoice.payment_failed`. O estado fica no SQLite (`billing_customers`, `billing_subscriptions`, `billing_payments`, `billing_events`) com **RLS**: usuário comum só vê os próprios clientes/assinaturas (dono = quem criou o checkout); catálogo é legível por qualquer usuário logado; eventos são só admin. **Atenção:** para a Stripe alcançar o webhook, a VPS precisa de uma URL pública em HTTPS (domínio ou túnel) — em `localhost` ela não chega.
- **Customer Portal** — `POST /api/billing/portal` `{customer_id, return_url}` cria a sessão do portal (o cliente gerencia/cancela a assinatura); usuário comum só abre portal de cliente dele.
- **Virar LIVE** — conecte a chave `sk_live_` no painel (ele avisa que são pagamentos reais), crie o endpoint de webhook no modo live do Dashboard e cole o novo `whsec_` (trocar test↔live limpa o secret antigo automaticamente, porque ele é por modo), sincronize o catálogo de novo e faça uma compra real pequena de conferência. Produtos/preços de teste e de produção são catálogos separados na Stripe.

## Acesso remoto — de qualquer lugar do mundo

Em **Ajustes > Acesso remoto** (só admin) você liga o acesso de fora de casa, sem abrir porta no roteador e sem IP fixo. Funciona atrás de NAT e nos dados móveis: o aparelho abre uma conexão de saída e o link HTTPS chega nele.

### Opção principal: Cloudflare Tunnel (grátis)

1. Toque em **Instalar cloudflared** se aparecer (no Termux é `pkg install cloudflared`; em Linux baixa o binário oficial para `.vps/bin/`).
2. Defina um **PIN extra** de 6 a 12 dígitos (recomendado): quem abrir o link digita o PIN antes da tela de login.
3. Toque em **Ligar acesso remoto**. O painel mostra o link público (`https://....trycloudflare.com`), o **QR Code** para abrir no celular, o tempo no ar e o botão **Copiar link**.
4. De qualquer lugar: abra o link (ou aponte a câmera para o QR), digite o PIN e depois seu usuário e senha da VPS.
5. **Desligar agora** corta o acesso na hora. Com **Religar sozinho** ligado, o túnel volta junto no `vps start`; se o `cloudflared` cair, ele reinicia sozinho com espera crescente. `vps status` e `vps remote` mostram o estado e o link; `vps stop` desliga o túnel junto.

Limites honestos do link rápido (quick tunnel): é grátis e não precisa de conta nem domínio, mas **o link muda toda vez que o túnel reinicia** (o painel sempre mostra o atual), não tem garantia de uptime, aceita no máximo 200 requisições simultâneas e não suporta Server-Sent Events. Quem tiver o link chega na tela de login — por isso o PIN extra e nunca compartilhar o link.

**Link fixo no seu domínio:** crie uma conta Cloudflare com um domínio seu, crie um túnel nomeado no painel deles apontando para `http://localhost:8080`, e em Ajustes > Acesso remoto escolha **Link fixo**, cole o hostname (ex.: `vps.seudominio.com`) e o token do túnel. O token fica em `data/remote.json` (permissão 600) e nunca volta para a tela.

### Alternativa privada: Tailscale

Sem link público: instale o app Tailscale neste aparelho e nos aparelhos de onde você acessa, entre na mesma conta nos dois e o painel abre pelo endereço privado deste aparelho (`100.x` ou nome `.ts.net`, mostrado no app Tailscale). Cole esse endereço em Ajustes > Acesso remoto para gerar o link privado + QR e testar se responde. Limites: precisa de conta e do app em cada aparelho; no Android o Tailscale usa a VPN do sistema, então não roda junto com outra VPN; o endereço é HTTP dentro da rede privada (o login da VPS continua obrigatório).

| | Cloudflare (principal) | Tailscale (privado) |
|---|---|---|
| Custo | grátis | grátis (plano pessoal) |
| Link | público HTTPS, abre em qualquer navegador | privado, só aparelhos da sua conta |
| Conta/app | link rápido: nenhum | conta + app em cada aparelho |
| Endereço | muda ao reiniciar (fixo com domínio seu) | fixo (`100.x` / `.ts.net`) |
| Risco | quem tiver o link vê a tela de login (use PIN) | ninguém de fora enxerga o painel |

### Compartilhar um projeto

Na mesma tela, **Compartilhar um projeto**: escolha o projeto e a porta onde ele roda (ex.: `3000`) e ligue. Cada projeto ganha o próprio link público + QR, separado do painel. Compartilhe só o que pode ser público — se o projeto tem dados sensíveis, ele precisa do próprio login. Máximo de 5 projetos compartilhados; a porta do painel nunca pode ser compartilhada por aqui.

### Segurança do acesso remoto

- O túnel expõe **só a porta do painel** em `127.0.0.1` (e, nos shares, só a porta daquele projeto). Nada de arquivos, banco ou chaves direto.
- Login da VPS continua obrigatório, com a mesma sessão forte; em HTTPS o cookie ganha `Secure`.
- PIN extra opcional antes do login, com bloqueio após 5 erros em 15 min por IP.
- Login tem limite de tentativas e tudo fica na auditoria com origem (local/remoto) e IP real.
- POST remoto vindo de outro site (Origin estranho) é barrado.
- Segredos (token do túnel, hash do PIN) ficam em `data/remote.json` modo 600 e nunca aparecem na tela, nos logs ou nas respostas.
- A auditoria de segurança confere o acesso remoto (rota sem login = 401, alvo só loopback, URL HTTPS, arquivo 600).

### Entrar em outro aparelho (pareamento + Supabase)

Em **Ajustes > Entrar em outro aparelho** (só admin): **Gerar código de pareamento** mostra um QR + código que vale 10 minutos e só funciona uma vez. No aparelho novo, aponte a câmera para o QR (abre o painel com o código preenchido) ou abra o link do túnel, toque em "Tenho um código de pareamento" e digite código + usuário e senha do admin — a senha é conferida localmente na VPS (scrypt) e a sessão é emitida na hora. Aparelho pareado aparece na lista do card; **Revogar** derruba a sessão dele. Isso funciona **sem Supabase**, só com o link do túnel.

O Supabase (grátis, opcional) guarda só o **registro público dos aparelhos** (nome, link atual do túnel, usuário admin, fingerprint da chave pública, último visto) e recebe ping a cada 12h para o projeto gratuito não pausar. Senha nunca vai para lá — nem hash. Passo a passo (retomar o projeto "MORAIS AI", colar `supabase/schema.sql` no SQL Editor, copiar URL + chave anon de Settings > API para o card): [SUPABASE.md](SUPABASE.md). As tabelas têm RLS default-deny: com a chave anon ninguém lê nem grava; para o registro sincronizar, a chave `service_role` entra no campo opcional do card e fica só no servidor da VPS (`data/accountsync.json`, modo 600, nunca volta para a tela, nunca em app).

## Animações e correções (v2.2)

O painel mantém o mesmo visual, mas agora é fluido: troca de aba com fade + leve subida, botões com elevação no hover e escala ao tocar, interruptor com deslize suave, toast que sobe e some com fade, cartões com entrada suave, dialog com zoom/fade, e respeito a `prefers-reduced-motion` (sem animações para quem desativa).

Bugs corrigidos nesta versão:
- Dados de exemplo não aparecem mais como se fossem reais quando o backend está offline.
- A lista de projetos não é mais reconstruída a cada 15 s — só quando algo muda (não rouba mais o foco nem fecha o select de aparelho).
- O interruptor liga/desliga atualiza na hora e não aceita duplo clique.
- "Adicionar projeto" valida o nome no painel, fecha ao clicar fora e limpa os campos.
- Terminal com botão Enviar (teclado de celular), sem travar com dois comandos ao mesmo tempo.
- IA sem chave mostra uma mensagem no chat com link direto para Ajustes; a ordem dos provedores agora é salva de verdade.
- Registros rolam para o fim ao atualizar.
- Tamanho da letra agora afeta o painel inteiro, incluindo a barra inferior.
- Memória do Início mostra a memória livre real (`MemAvailable`), e o aparelho local aparece como "Este aparelho" (não mais "localhost").
- Projetos filhos não recebem mais a porta 8080 do painel (usam 3000) e parar um projeto mata o grupo inteiro de processos (antes o `npm start` deixava o node órfão).
- `git clone` sem injeção de comando e com erro de verdade quando o link falha (antes criava pasta vazia como se tivesse dado certo).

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
| `GET /api/connections` | status combinado de GitHub e Stripe |
| `POST /api/github/connect` | valida e guarda o token do GitHub (nunca devolve o token) |
| `GET /api/github/status` | `{connected, login}` (cache de 60 s) |
| `POST /api/github/disconnect` | remove o token guardado |
| `POST /api/stripe/connect` | valida e guarda a chave da Stripe (avisa se for `sk_live_`; admin) |
| `GET /api/stripe/status` | `{connected, mode: test/live/null, name, webhook_configured}` (cache de 60 s, nunca devolve segredo) |
| `POST /api/stripe/disconnect` | remove chave + webhook secret guardados (admin) |
| `POST/DELETE /api/stripe/webhook-secret` | guarda/remove o signing secret `whsec_` (admin; nunca devolve o valor) |
| `POST /api/stripe/sync` | sincroniza produtos/preços da Stripe para o SQLite (admin) |
| `POST /api/stripe/webhook` | webhook público com assinatura HMAC verificada e idempotência |
| `POST /api/stripe/checkout` | compat: checkout avulso legado `{amount, currency, method, product, success_url, cancel_url}` |
| `GET /api/billing/products` · `GET /api/billing/prices` | catálogo sincronizado |
| `POST /api/billing/quote` | preço regional (BR fixo, LatAm nível BRL, resto £ convertido) |
| `POST /api/billing/checkout` | Checkout de assinatura ou pagamento único (price_id / price_data / regional) |
| `POST /api/billing/portal` | sessão do Customer Portal |
| `GET /api/billing/subscriptions` · `customers` · `payments` | estado por cliente (RLS por dono; admin vê tudo) |
| `GET /api/billing/events` | eventos de webhook processados (admin) |
| `GET /api/files?project=&path=` · `DELETE` | listar / apagar arquivos do projeto (IDE e Arquivos) |
| `GET/PUT /api/files/content` | ler / salvar arquivo no editor (máx. 2 MB) |
| `POST /api/files/upload` · `GET /api/files/download` | upload (máx. 100 MB) / download de arquivo |
| `POST /api/files/mkdir` · `POST /api/files/rename` | criar pasta / renomear-mover |
| `GET /api/git/status` · `GET /api/git/log` | estado e histórico git do projeto |
| `POST /api/git/init` · `add` · `commit` · `push` · `pull` | git do projeto (identidade local automática) |
| `GET /api/monitor` · `GET /api/processes` · `POST /api/processes/:pid/kill` | monitor real de `/proc`, processos, encerrar (protegido) |
| `GET /api/ports` | portas em escuta reais |
| `GET /api/packages` · `POST /api/packages/install` · `remove` | pacotes do Termux (`pkg`) |
| `GET/POST /api/cron` · `PUT/DELETE /api/cron/:id` · `POST /api/cron/:id/run` | agendamentos internos (sem crontab) |
| `GET/POST /api/backups` · `GET .../download` · `POST .../restore` · `DELETE` | backups `.tar.gz` com snapshot antes de restaurar |
| `GET /api/ssh` · `POST/DELETE /api/ssh/keys` · `POST /api/ssh/start` · `stop` | SSH: estado, chaves, ligar/desligar |
| `GET /api/db/tables` · `GET /api/db/tables/:nome` | visualizador SQLite somente leitura (RLS + segredos mascarados) |
| `GET /api/update/check` · `GET /api/update/status` · `POST /api/update/apply` | atualização da própria VPS via git + reinício automático |
| `GET /api/updates/manifest?app=&current=&device=` | manifesto OTA público assinado (Ed25519), sem segredos |
| `GET/POST /api/updates/apps` · `POST /api/updates/check` · `POST /api/updates/publish` · `GET /api/updates/history` | central de atualizações (só admin): registrar, verificar GitHub, publicar/forçar/rollout, histórico |
| `GET /api/portability` · `POST /api/portability/export` · `GET .../exports/:nome/download` · `DELETE .../exports/:nome` | exportar pacote portátil com todos os dados (admin) |
| `POST /api/portability/import` | importar pacote (upload em streaming, verificação por checksum, backup prévio, reinício) |
| `POST /api/portability/auto-backup/config` · `POST .../auto-backup/run` | backup automático agendado com rotação |

## Segurança (v4-secure)

Backend com proteções de verdade (nível AWS/Supabase), sem nenhuma dependência nova — só módulos built-in do Node (`node:sqlite`, `crypto`, `http`).

- **Banco real (SQLite)** — `data/vps.db` (permissão `600`), schema versionado (`meta.schema_version`), tabelas `users`, `sessions`, `projects`, `files_meta`, `keys_meta`, `db_data`, `audit_log`, `policies`. Na primeira inicialização ele importa os dados que já existiam (projetos de `projects/` + `.vps/projects.json` e chaves de `data/vps-data.json`, com dono = primeiro admin) e **nunca apaga os arquivos antigos**. `keys_meta` guarda só "tem chave?" por provedor — os valores continuam em `data/keys.json` etc. (`600`).
- **Autenticação real** — primeiro acesso: `POST /api/auth/setup` cria o primeiro admin (só funciona sem nenhum usuário; senha mín. 8 caracteres, com letra + número). `POST /api/auth/login` verifica a senha com `scrypt` + `timingSafeEqual` e devolve um token aleatório de 32 bytes (guardado com hash SHA-256 no banco, expiração 24 h), via `Authorization: Bearer` ou cookie `HttpOnly SameSite=Lax` (`vps_session`). Falha de login devolve sempre `401 "usuário ou senha inválidos"`, sem dizer o que errou. `POST /api/auth/logout` invalida a sessão; `GET /api/auth/me` devolve o usuário da sessão.
- **Toda a API exige sessão** — sem token, qualquer `/api/*` devolve `401 {error:'auth_required'}` (o painel mostra a tela de login). Exceções: `/api/auth/status`, `/api/auth/setup`, `/api/auth/login`. Papéis: `admin` (tudo) e `user`. `/api/exec` (shell), gerenciamento de usuários/políticas e auditoria são só admin.
- **RLS de verdade** — tabela `policies` com default-deny; padrão: admin pode tudo em todas as tabelas; user só `SELECT/INSERT/UPDATE` nas próprias linhas (`owner_id = user.id`) em `projects` e `db_data`, e não vê `audit_log`, `policies` nem outros usuários. `GET /api/projects` filtra por dono; abrir/iniciar/parar/editar projeto de outro usuário devolve `403 {error:'acesso negado pela política'}`.
- **Anti-XSS / anti-injeção / headers** — toda resposta JSON tem CSP (`default-src 'self'`, `script-src 'self'` etc.), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` e `Permissions-Policy` sem câmera/microfone/geolocalização. Os arquivos estáticos do painel usam o mesmo conjunto, exceto que o CSP deles permite `script-src 'unsafe-inline'`, porque o painel usa `<script>` inline e `onclick` — o CSP estrito bloquearia o painel. Corpo máx. 1 MB; limites por campo (nome de projeto 64, prompt de IA 8000, comando 2000); valores só entram no SQL por prepared statements — nunca por concatenação. Path-traversal reforçado (rejeita NUL e `..` após decode). Nenhuma rota GET devolve valor de chave/token e nenhum valor de segredo vai para log.
- **Rate limiting** — login: 5 falhas por IP em 15 min → `429`; API geral: 120 req/min por IP → `429` com `Retry-After`. Em memória, sem dependência.
- **Log de auditoria** — toda ação relevante (login/logout/setup, criar/apagar usuário, mudar política, start/stop de projeto, escrita de arquivo, exec, salvar chave, conectar/desconectar GitHub/Stripe, acesso negado) grava em `audit_log` (quem, o quê, quando, alvo, resultado). Visível em `GET /api/audit-log` (admin, últimas 200) e na tela Registros do painel.
- **Auditor de segurança** — `GET /api/security/audit` (admin) executa 9 verificações **ao vivo** no próprio servidor (401 sem token; RLS com usuário de teste criado e removido na hora; XSS com payload real; injeção com `' OR '1'='1`; headers reais; 6 logins falhos → 429; sessão inválida/expirada → 401; segredos ausentes das respostas; modo 600 dos arquivos) e devolve `{generatedAt, score, summary: {pass, fail, not_verified}, checks: [{id, name, status, evidence}]}`. O score é a fração de checks com `pass` e nunca chega a 100 se algum check ficar `not_verified`. O que não pôde ser verificado é reportado como `not_verified`, nunca inventado.
- **Compatibilidade** — todas as rotas e formatos de resposta anteriores foram mantidos; `/api/status` ganhou `{auth_required: true, version: 'v4-secure'}`. O painel v3 passa a pedir login (esperado).

| Rota nova | O que faz |
|---|---|
| `GET /api/auth/status` | `{setup_required, authenticated, user?}` |
| `POST /api/auth/setup` | cria o primeiro admin (só sem usuários) |
| `POST /api/auth/login` | login com scrypt, devolve token + cookie |
| `POST /api/auth/logout` | invalida a sessão |
| `GET /api/auth/me` | usuário da sessão ou 401 |
| `GET/POST /api/users` · `DELETE /api/users/:id` | gerenciar usuários (admin; sem apagar a si mesmo nem o último admin) |
| `GET/POST /api/security/policies` · `DELETE /api/security/policies/:id` | listar/criar/remover políticas RLS (admin) |
| `GET /api/audit-log` | últimas 200 entradas de auditoria (admin) |
| `GET /api/security/audit` | auditor de segurança ao vivo, com score e evidências (admin) |

## Limite da v2 (um aparelho só)

Mover um projeto para outro aparelho (ex: do Tablet M10 para o A05) por enquanto só **grava a escolha** — o projeto continua rodando neste aparelho. Para executar de verdade num segundo Android, os dois aparelhos precisam estar ligados na mesma rede e com o servidor rodando, e isso ainda não está feito.

## Problemas comuns

- **"Node antigo / node:sqlite não encontrado"** — o banco precisa de Node ≥ 22.5. Rode `pkg update && pkg upgrade nodejs`, confira com `node --version` e ligue de novo com `vps start`.
- **sshd não liga / erro de pasta de serviço** — rode `ssh-keygen -A` e depois `sshd`. Se continuar, `pkg reinstall openssh termux-services` e `sv-enable sshd`. O instalador e o `vps start` já tentam isso sozinhos.
- **Painel não abre em localhost:8080** — veja se o servidor está de pé com `vps status`. Se estiver parado, `vps start` e olhe o erro com `tail logs/server.log`.
- **A VPS "dorme" / para sozinha** — desative a otimização de bateria do Termux (Configurações > Bateria > Termux > Sem restrições), deixe o carregador conectado e não feche o Termux deslizando nos recentes.
- **Esqueci a senha do painel** — pare a VPS (`vps stop`), apague o banco com `rm data/vps.db` e ligue de novo: o painel volta a pedir a criação do administrador. Os projetos e arquivos não são apagados, só usuários/sessões.
- **Atualização não aparece** — Ajustes > Verificar atualizações. Se o repositório for privado, conecte o token do GitHub em Ajustes > Conexões antes.

## Limites honestos / próximos passos

- [ ] OTA dentro dos apps do usuário final: injetar um verificador de atualização num arquivo/app para o usuário baixar uma vez e atualizar sozinho (a atualização da própria VPS já está pronta)
- [ ] Testar os projetos Fábrica de Vídeos e o outro projeto de teste nesta VPS


## Infraestrutura nossa: link fixo, dispositivos juntos e anúncios

Pesquisa completa em `RESEARCH-LINK-FIXO.md`. Resumo honesto: aparelho atrás de
NAT/CGNAT não recebe conexão de fora; o link fixo exige um **relay** nosso num
endereço público (VM gratuita Oracle Always Free ou aparelho com IP público).
O software é nosso (`services/owntunnel.js`, zero dependências), sem mensalidade.
Único custo opcional: domínio próprio (~R$40/ano) para nome bonito com HTTPS.

- **Ajustes > Nosso túnel — link fixo**: configure relay + token, ligue, e o
  cliente de qualquer país entra pelo mesmo link e cai no login do aplicativo
  (rotas: `/painel`, `/quadro`, `/`). No relay: `bash scripts/setup-relay.sh`.
- **Link fixo só no Master**: plano lido das assinaturas Stripe (billing).
  Abaixo do Master o link é temporário e expira (Free 2h, Essencial 24h,
  Pro 72h; cooldown de regeneração 24h/12h/6h — tudo configurável no painel,
  com contagem regressiva). Expirado = página de upgrade, sem acesso.
- **Anúncio = +20 minutos**: na página de link expirado, assistir anúncio soma
  +20 min no link, empilhável, com teto diário.
- **Ajustes > Anúncios — controle central**: um painel manda em Quadro, Fábrica,
  Otimizador, Bots e link da VPS: liga/desliga por app, minutos por anúncio,
  teto diário, só países tier-1 (anúncio caro GBP/EUR/USD), rede/Ad Manager,
  estatísticas. Apps leem `GET /api/ads/config/<app>` com token próprio
  (Quadro já lê via `VPS_ADS_URL`+`VPS_ADS_TOKEN`). Sem rede aprovada roda em
  **modo teste rotulado, receita zero**; no live, crédito só via SSV assinado
  (`/api/ads/ssv`, replay bloqueado) e receita é só o valor reportado pela rede.
- **Ajustes > Dispositivos trabalhando juntos**: outros aparelhos entram com
  código/QR e executam tarefas da fila (render, bot, backup, hash) com a
  própria CPU/RAM/disco: `node scripts/worker-node.js --central http://IP:8080
  --code CODIGO`. Honesto: divide **tarefas**, não soma RAM como se fosse um
  aparelho só.
