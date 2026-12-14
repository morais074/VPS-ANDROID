# Entrar com conta existente em aparelho novo (sem código, sem conectar nada)

Aparelho novo abre direto em **"Entrar com conta existente"**: mesmo
usuário e senha do tablet, e as coisas vêm da nuvem sozinhas (snapshot
criptografado restaurado, servidor reinicia uma vez, entra de novo com
a mesma senha). Criar conta nova é só o botão secundário. Pareamento
por código virou opção secundária no login local.

Como funciona sem o usuário conectar nada:

- O app carrega só a configuração **pública** do Supabase (URL + chave
  anon/publishable, em `supabase-public.json`) — chave pública por
  desenho, protegida por RLS default-deny + RPCs. A `service_role`
  **nunca** vai no app; continua só no servidor do tablet.
- A senha é conferida **dentro do Postgres** (RPC
  `vps_account_login`, bcrypt, trava 5 erros → 15 min). Texto puro
  nunca é guardado; o hash nunca sai do banco.
- A chave que abre o snapshot criptografado viaja **embrulhada** com a
  senha (AES-256-GCM + scrypt): nem o Supabase lê o snapshot.
- Depois do login, o aparelho recebe um token de conta (30 dias) e
  sincroniza/restaura pelas RPCs `vps_snapshot_*`, sem service_role.

**Ativação única (uma vez só, no tablet/projeto):**

1. Rodar o `supabase/schema.sql` atualizado inteiro no SQL Editor
   (cria tabelas/RPCs da conta, sem apagar nada).
2. Preencher `supabase-public.json` com a URL do projeto + chave
   anon/publishable (Settings → API) e gerar o APK de novo — ou
   definir `VPS_SUPABASE_URL`/`VPS_SUPABASE_ANON_KEY` no servidor.
   Sem isso, o aparelho novo responde honestamente que a conta na
   nuvem ainda não foi ativada neste app.
3. No tablet atualizado, entrar uma vez com usuário e senha: a conta
   é registrada na nuvem sozinha nesse login (migração). Daí em
   diante, aparelho novo entra direto.

Limites honestos: trocar a senha no tablet atualiza a conta na nuvem
no ato; token de conta expira em 30 dias (entrar de novo renova);
sem internet no aparelho novo, o login da nuvem não acontece (conta
local continua funcionando onde já existe).

---

# Registro de aparelhos e pareamento (caminhos antigos/secundários)

## O que já funciona sem Supabase

Abrir o link do **nosso túnel** (Ajustes → Nosso túnel — link fixo) ou do
acesso remoto em qualquer aparelho e logar com usuário e senha. O
**pareamento por código/QR** (Ajustes → Entrar em outro aparelho) também
funciona só com o túnel: o código vale 10 minutos, só funciona uma vez, e
a senha do admin é conferida **localmente na VPS** (scrypt). O Supabase
não participa do login e **nunca recebe senha nem hash de senha**.

## Para que serve o Supabase aqui (grátis)

Guardar o **registro público dos aparelhos** (nome, link atual do túnel,
usuário admin, fingerprint da chave pública, último visto) para você
achar o link de qualquer lugar, e receber um ping a cada 12h para o
projeto gratuito não pausar por inatividade.

## Passo a passo (uma vez só)

1. Abra **supabase.com** e entre na sua conta.
2. Abra o projeto **"MORAIS AI"**. Se ele estiver pausado (pausou em
   2026-12-06), clique em **Resume project** e espere ele voltar
   (pode levar alguns minutos no plano gratuito).
3. No menu lateral, abra **SQL Editor** → **New query**.
4. Cole o conteúdo inteiro de `supabase/schema.sql` (neste repositório)
   e clique em **Run**. Deve terminar sem erro. Pode rodar de novo sem
   apagar nada.
5. No menu lateral, abra **Settings → API** (em versões novas:
   **Project Settings → API Keys**).
6. Copie a **Project URL** (formato `https://SEU-PROJETO.supabase.co`) e
   a chave **anon / public**.
7. Na VPS, abra **Ajustes → Entrar em outro aparelho**, cole URL + chave
   anon e toque em **Conectar Supabase**.
8. **Para o registro de aparelhos sincronizar de verdade**, cole também
   a chave **service_role** (mesma tela Settings → API) no campo
   opcional dela. Motivo: as tabelas têm RLS default-deny, então a chave
   anon sozinha não grava nada — o painel avisa isso em vez de fingir.
   A service_role fica **só no servidor da VPS** (arquivo
   `data/accountsync.json`, modo 600), nunca volta para a tela e nunca
   deve ir para app, site, navegador ou chat. Se preferir não colar,
   tudo o resto (login pelo túnel + pareamento) continua funcionando;
   só o registro na nuvem fica desligado.
9. Toque em **Sincronizar agora** e confira o status: deve mostrar
   "Sincronizado" com a data/hora. No Supabase, em **Table Editor →
   vps_devices**, aparece uma linha com o seu aparelho.

## Entrar de outro aparelho (pareamento)

1. Na VPS logada: **Ajustes → Entrar em outro aparelho → Gerar código de
   pareamento**. Aparece um QR e um código (ex.: `ABCDE-FGHJK`).
2. No outro aparelho, aponte a câmera para o QR (abre o painel já com o
   código preenchido) **ou** abra o link do túnel, toque em "Tenho um
   código de pareamento" e digite o código.
3. Digite o usuário e a **senha do admin** e entre. O código morre no
   primeiro uso (ou em 10 minutos, ou após 5 erros).
4. O aparelho aparece na lista em Ajustes; **Revogar** derruba a sessão
   dele na hora.

## Regras de segurança (não quebrar)

- Chave só no painel da VPS. Nunca no chat, nunca em app/site.
- `service_role` é a chave mestra do projeto: só no servidor da VPS.
  Vazou? Rotacione em Settings → API e cole a nova no painel.
- Não crie policy liberando `anon` nas tabelas `vps_*`: o link do túnel
  e o usuário admin ficariam públicos.
- Senha do admin não sai da VPS: nem para o Supabase, nem em hash.

## Estado salvo na nuvem (cloud sync) — trocar de aparelho sem perder nada

Além do registro de aparelhos, a VPS salva o **estado** no Supabase:
banco (contas), configurações, `.vps/` e os dados de cada projeto
(`server-data.json`, `data/`, `.data/`, `public/uploads/` — a mídia do
usuário: vídeos produzidos, fundos, carrosséis — e `local-servers/` —
Fábrica, Quadro, bots). Caches regeneráveis dos projetos
(`data/clips`, `tmp`, modelos `argos`/`tts`, renders Remotion/Manim,
`browser-profile*`, `sfx/cache`), os backups locais `.data/backups/` e
os screenshots do navegador interno (`public/uploads/browser/`) **não**
sobem; do histórico de quadros (`board-versions/`) sobe só a versão
mais recente de cada quadro. Assim,
se trocar de aparelho (emulador → tablet, outra casa/wifi), é só
conectar o mesmo Supabase no aparelho novo, importar o **código de
recuperação** e restaurar. O sync automático roda a cada 30 minutos
(configurável) e só envia quando algo mudou; ficam os últimos 5
snapshots na nuvem.

Como funciona a segurança:

- O snapshot sobe **criptografado** (AES-256-GCM) com uma chave que só
  existe no seu aparelho e no código de recuperação. O Supabase guarda
  só o blob ilegível — nem ele lê seus dados.
- **Guarde o código de recuperação fora do aparelho** (foto, papel ou
  gerenciador de senhas). Sem ele, o snapshot não abre em aparelho novo
  e ninguém recupera — nem a gente, nem o Supabase.
- Senha de usuário nunca sobe em texto puro (só o hash scrypt que já
  está no banco local, dentro do blob criptografado).
- **Segredos não sobem**: chaves de API, tokens de bot, `.env` e as
  chaves do próprio Supabase ficam fora do snapshot. No aparelho novo,
  reconecte essas chaves (e relogue no Google/plataformas no navegador
  interno — o perfil do navegador não sincroniza).
- **Tetos de tamanho**: estado `.json`/`.db`/`.sqlite` até 64 MB por
  arquivo (o `saas.json` do Quadro já passa de 12 MB) e mídia/outros
  até 25 MB; arquivo acima disso fica fora e o painel lista o que ficou
  de fora. O snapshot inteiro vai até 400 MB — acima disso o sync falha
  nomeando os maiores arquivos, sem enviar nada parcial.
- Precisa da chave **service_role** colada no painel (mesmo campo do
  registro de aparelhos): com só a anon, o RLS não deixa gravar/ler os
  snapshots e o painel avisa em vez de fingir.
- Restaurar por cima de alteração ainda não sincronizada neste aparelho
  é recusado (conflito) até você sincronizar ou confirmar sobrescrever.
  Antes de qualquer restore, o estado atual é copiado para
  `data/backups/pre-cloud-restore-<data>/` no próprio aparelho.
- Apagar um arquivo num aparelho não apaga no outro (restore sobrescreve
  o que está no snapshot e preserva o resto, inclusive segredos locais).

Para ativar num projeto Supabase que já tinha o schema antigo: rode de
novo o `supabase/schema.sql` inteiro no SQL Editor (ele cria as tabelas
`vps_state_snapshots`/`vps_state_chunks` sem apagar nada). RLS continua
default-deny: nenhuma policy para anon.

## App vendável: config pública embutida (slot)

Para vender o app, o cliente entra com conta existente sem conectar nada:
a configuração **pública** do projeto vai embutida no APK em
`supabase-public.json` (raiz do projeto, empacotado pelo `build-apk.sh`):

```json
{ "url": "https://SEU-PROJETO.supabase.co", "anonKey": "sb_publishable_..." }
```

Regras, sem exceção:

- Só **URL + chave publishable/anon**. É pública por desenho; quem protege
  é o RLS default-deny + RPCs do `supabase/schema.sql` (rode o schema uma
  vez no projeto antes de vender).
- **Nunca** `service_role`/`sb_secret_` no arquivo, no código ou no chat:
  o app recusa essa chave como config pública. Ela só existe no painel do
  aparelho principal do dono.
- Preencher o slot é o passo final antes de gerar o APK de venda. Para
  teste, pode usar um projeto descartável e **revogar/rotacionar** a chave
  depois — APK novo com a chave nova, o antigo para de logar na nuvem.
- Sem preencher (null), o login na nuvem responde o erro honesto de
  "não ativada" e o app segue local. Nada é inventado.
