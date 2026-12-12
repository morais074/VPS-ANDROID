# Entrar na VPS de outro aparelho — Supabase + pareamento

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
