# Mudar de provedor sem perder nada (portabilidade)

A ideia é simples: **um pacote com todos os dados**. Você baixa o pacote da VPS
atual, sobe a VPS no provedor novo e importa o pacote. Usuários, projetos,
banco, uploads e configurações vão junto — conferidos por checksum, arquivo
por arquivo. Se o pacote estiver corrompido, a importação é recusada e nada
é alterado.

## O que vai no pacote

- `data/` — banco do painel (snapshot consistente do SQLite, mesmo com a VPS
  ligada), configurações, agendamentos e uploads guardados ali.
- `projects/` — todos os projetos/apps (Quadro, bot da loja, otimizador…),
  incluindo os bancos e uploads que cada app guarda dentro da própria pasta.
- `.vps/` — estado dos projetos (aparelho, autostart etc.).
- `manifest.json` — versão, data, contagens (arquivos, projetos, usuários) e
  o SHA-256 de cada arquivo.

O que **não** vai: `node_modules` (reinstala), histórico `.git` (recupera do
GitHub), backups/exports antigos e **segredos** (chaves de IA/GitHub/Stripe,
`.env` dos projetos). Segredos só entram se você marcar a opção e definir uma
senha — aí vão criptografados (AES-256-GCM) e só abrem com a senha. Sem
segredos no pacote, os segredos que já existem no destino são preservados;
senão, é só reconectar as chaves no painel novo.

## Pelo painel (jeito fácil)

1. VPS atual: **Sistema → Backups → Mudar de provedor → Exportar tudo e
   baixar**. Guarde o arquivo `.tar.gz` num lugar seguro.
2. VPS nova instalada e ligada: crie o administrador, entre e vá em
   **Sistema → Backups → Mudar de provedor**, escolha o arquivo e toque em
   **Importar pacote**.
3. A VPS verifica o pacote inteiro, faz um backup automático do estado atual
   (`data/backups/pre-import-*.tar.gz`), troca tudo e reinicia sozinha.
   Recarregue a página e entre com o usuário/senha de sempre.

## Pelo terminal (CLI)

```bash
vps export                      # gera o pacote em data/exports/
vps export ~/morais-vps.tar.gz  # ou no caminho que você quiser
vps verify ~/morais-vps.tar.gz  # confere checksums sem importar nada

# no provedor novo, com a VPS já instalada:
vps import ~/morais-vps.tar.gz --yes   # para, importa, liga de novo
```

Com segredos criptografados (export e import usam a mesma senha, que nunca
vai como argumento — só por variável de ambiente):

```bash
VPS_PACKAGE_PASSPHRASE='sua-senha-forte' vps export --include-secrets
VPS_PACKAGE_PASSPHRASE='sua-senha-forte' vps import pacote.tar.gz --yes
```

## Backup automático

Ligado por padrão: a cada 24h a VPS gera o pacote sozinha em
`data/backups/auto/` e mantém os 7 mais recentes (apaga os antigos). Em
**Sistema → Backups** você muda intervalo, quantidade e pasta. Aponte a pasta
para um lugar sincronizado (Google Drive, Nextcloud, pasta do Termux
compartilhada…) para ter cópia fora do aparelho. Backup automático nunca
inclui segredos. Pelo terminal: `vps backup-auto` e `vps backup-config`.

## Guias por provedor

### Outro aparelho Android (Termux)
Instale a VPS no aparelho novo (README), ligue, crie o administrador e importe
o pacote pelo painel ou CLI. É o caminho mais simples — tudo igual.

### AWS (EC2) ou qualquer VPS Linux
A VPS-ANDROID é Node puro (≥ 22.5) + `tar`, então roda em qualquer Linux:

1. Crie a instância (ex.: EC2 Ubuntu, t3.small já sobra) e abra a porta 8080
   no security group **só para o seu IP** (o painel tem login, mas não exponha
   à toa). Para uso sério, ponha um proxy HTTPS na frente (Caddy/Nginx).
2. Instale Node ≥ 22.5 e git, clone o repositório e ligue:
   ```bash
   git clone https://github.com/morais074/VPS-ANDROID.git
   cd VPS-ANDROID
   node server.js        # ou bash vps.sh start
   ```
   (`install.sh`/`vps.sh` têm partes de Termux — wake-lock, pkg, sshd — que
   falham com aviso no Linux comum; o servidor do painel roda igual.)
3. Envie o pacote (`scp morais-vps.tar.gz usuario@IP:~/`) e importe:
   `bash vps.sh import ~/morais-vps.tar.gz --yes` — ou pelo painel.
4. Projetos em Python (bot) precisam de `python3` + dependências no novo
   servidor; projetos Node, de `npm install` dentro de cada projeto.

### Supabase
Supabase **não é uma VPS**: ele não roda seus projetos/bots, só oferece banco
Postgres, auth e storage gerenciados. Dois caminhos honestos:

- **Mover a VPS inteira**: não cabe no Supabase — use EC2/VPS Linux acima.
- **Mover só os dados de um app** (ex.: contas e quadros do Quadro) para o
  Postgres do Supabase: exporte o pacote (os bancos SQLite dos apps vão
  dentro), converta as tabelas SQLite → Postgres (ferramentas como `pgloader`
  fazem isso) e aponte o app para a connection string do Supabase. Isso é
  trabalho de adaptação do app, não um clique — o pacote garante que nenhum
  dado se perde no caminho, mas a conversão é um passo separado.

## Limites honestos

- Pacote até 4 GB pelo painel; maior que isso, use o CLI (`vps import`).
- Histórico git dos projetos não viaja (código sim). Se um projeto só existe
  no aparelho e nunca foi pro GitHub, o código atual vai no pacote — só o
  histórico de commits fica.
- Segredos sem a opção criptografada precisam ser reconectados no destino
  (chaves de IA/GitHub/Stripe e `.env` dos projetos).
- Importar substitui os dados do destino — por isso o backup automático
  pré-importação. Guarde o pacote exportado até confirmar que está tudo certo
  no provedor novo.
