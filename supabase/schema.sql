-- MORAIS VPS — registro de aparelhos no Supabase (plano gratuito)
-- Cole este arquivo inteiro no SQL Editor do projeto "MORAIS AI" e rode.
-- Pode rodar de novo sem apagar nada (create if not exists).
--
-- O que guarda: SÓ identidade pública do aparelho (id, nome, link do
-- túnel, usuário admin, fingerprint da chave pública, último visto).
-- Senha NÃO entra aqui — nem texto puro, nem hash. O login continua
-- sendo conferido localmente na VPS (scrypt), pelo túnel.
--
-- Segurança (RLS default-deny):
--   * RLS ligado nas 3 tabelas e NENHUMA policy para anon/authenticated.
--     Com a chave anon/public, ninguém lê nem grava nada nestas tabelas.
--   * Quem grava é o servidor da VPS com a chave service_role, que
--     ignora RLS por design. Por isso a service_role só pode ficar no
--     servidor da VPS (arquivo modo 600, nunca volta para a tela) —
--     NUNCA em app, site, navegador ou chat.
--   * Sem a service_role no painel, o sync de aparelhos fica desligado
--     (o painel avisa) e o pareamento pelo túnel continua funcionando.
--   * Não crie policy "allow all" para anon: o link do túnel + usuário
--     admin virariam públicos para quem tiver a chave anon.

create table if not exists public.vps_devices (
  device_id              text primary key,
  label                  text,
  tunnel_url             text,
  admin_username         text,
  public_key_fingerprint text,
  last_seen              timestamptz not null default now(),
  revoked_at             timestamptz,
  created_at             timestamptz not null default now()
);

create table if not exists public.vps_pairing (
  pairing_id     text primary key,
  device_id      text references public.vps_devices (device_id) on delete cascade,
  admin_username text,
  expires_at     timestamptz not null,
  used_at        timestamptz,
  created_at     timestamptz not null default now()
);
-- Repare: NÃO existe coluna de código nem de hash do código. O código de
-- pareamento só existe na VPS (hash) e na tela por 10 minutos; na nuvem
-- ficam só os metadados (quando foi criado, quando expira, se foi usado).

-- Ping para o projeto gratuito não pausar por inatividade (a VPS chama
-- a cada 12h quando o Supabase está conectado).
create table if not exists public.vps_keepalive (
  id        int primary key,
  last_ping timestamptz not null default now()
);

alter table public.vps_devices   enable row level security;
alter table public.vps_pairing   enable row level security;
alter table public.vps_keepalive enable row level security;

-- Sem policies de propósito: anon e authenticated ficam no default-deny.
-- Se um dia quiser leitura autenticada (Supabase Auth), crie policy
-- restrita ao seu usuário, por exemplo:
--   create policy "dono le aparelhos" on public.vps_devices
--     for select to authenticated
--     using ((auth.jwt() ->> 'email') = 'SEU-EMAIL-AQUI');
-- Não libere insert/update/delete para anon em hipótese nenhuma.

comment on table public.vps_devices is
  'Registro público dos aparelhos da VPS MORAIS. Sem senha/hash. RLS default-deny; escrita só via service_role no servidor da VPS.';
comment on table public.vps_pairing is
  'Metadados de pareamento (sem código e sem hash do código). RLS default-deny.';
comment on table public.vps_keepalive is
  'Ping anti-pausa do plano gratuito. RLS default-deny.';

-- ---------------------------------------------------------------------------
-- Cloud sync do estado da VPS (services/cloudsync.js)
--
-- O estado (banco, configurações, dados da Fábrica/Quadro/bots) sobe como
-- UM snapshot tar.gz CRIPTOGRAFADO (AES-256-GCM) com uma chave que só existe
-- no aparelho do dono e no código de recuperação dele. Aqui ficam só os
-- pedaços do blob criptografado (base64) e metadados (aparelho, data,
-- tamanho, checksum do blob). Sem a chave, nem o Supabase lê o conteúdo.
-- Senha de usuário nunca vai em texto puro: dentro do blob vão só os hashes
-- scrypt que já estão no banco local. Arquivos de segredo (chaves de API,
-- tokens de bot, .env) NÃO entram no snapshot.
-- A VPS mantém os últimos 5 snapshots e apaga os antigos sozinha.
-- Mesma regra das tabelas acima: RLS ligado, NENHUMA policy para anon;
-- quem lê/grava é o servidor da VPS com a service_role.
create table if not exists public.vps_state_snapshots (
  id           text primary key,
  device_id    text not null,
  device_label text,
  created_at   timestamptz not null default now(),
  size_bytes   bigint not null,
  files        int not null,
  sha256       text not null,
  chunk_count  int not null
);

create table if not exists public.vps_state_chunks (
  snapshot_id text not null,
  idx         int not null,
  data        text not null,
  primary key (snapshot_id, idx)
);
-- Sem foreign key de propósito: a VPS grava os pedaços ANTES da linha do
-- snapshot (a linha é o ponto de commit — snapshot que aparece na lista
-- está completo), em requisições separadas. Com FK, o Postgres recusaria
-- os pedaços. Pedaço órfão de upload interrompido é limpo pela VPS e, no
-- pior caso, é só lixo criptografado sem linha apontando para ele.

alter table public.vps_state_snapshots enable row level security;
alter table public.vps_state_chunks    enable row level security;

comment on table public.vps_state_snapshots is
  'Metadados dos snapshots criptografados do estado da VPS. RLS default-deny; acesso só via service_role no servidor da VPS.';
comment on table public.vps_state_chunks is
  'Pedaços base64 do snapshot AES-256-GCM (ilegível sem o código de recuperação do dono). RLS default-deny.';
