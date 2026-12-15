-- MORAIS VPS — registro de aparelhos no Supabase (plano gratuito)
-- Cole este arquivo inteiro no SQL Editor do projeto "MORAIS AI" e rode.
-- Pode rodar de novo sem apagar nada (create if not exists).
--
-- O que guarda: identidade pública do aparelho (id, nome, link do
-- túnel, usuário admin, fingerprint da chave pública, último visto),
-- snapshots criptografados e, na parte final, a conta do dono para
-- entrar em aparelho novo com o mesmo usuário e senha: lá a senha
-- existe SÓ como hash bcrypt (password_hash), conferida dentro do
-- Postgres pela RPC de login — texto puro nunca é guardado e o hash
-- nunca sai do banco. Login local na VPS (scrypt) continua valendo.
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

-- ---------------------------------------------------------------------------
-- Conta na nuvem: entrar num aparelho novo só com usuário+senha
-- (services/cloudaccount.js)
--
-- Isto MUDA a regra antiga deste arquivo ("senha não entra aqui"): a partir
-- daqui o Postgres guarda o HASH bcrypt da senha (nunca a senha em texto
-- puro) para conferir o login dentro do banco. O hash nunca sai do banco:
-- nenhuma RPC devolve password_hash, e as tabelas têm RLS ligado sem
-- nenhuma policy. É o preço de o aparelho novo logar sem código de
-- pareamento e sem conectar nada — declarado, não escondido.
--
-- Segurança, honestamente:
--   * A chave anon/publishable é PÚBLICA por design (vai empacotada no
--     app). Ela sozinha não lê nem grava tabela nenhuma (RLS default-deny,
--     zero policies). O que ela pode é CHAMAR as RPCs liberadas abaixo.
--   * Login (vps_account_login) é liberado para anon de propósito: é a
--     porta de entrada do aparelho novo. A senha é conferida DENTRO do
--     Postgres com bcrypt custo 12; usuário inexistente roda o mesmo
--     bcrypt contra um hash dummy (mesmo tempo de resposta, sem vazar se
--     a conta existe) e a resposta de erro é genérica.
--   * Trava de força bruta: 5 senhas erradas bloqueiam a conta por
--     15 minutos. Não há limite por IP dentro do Postgres — senha fraca
--     continua sendo senha fraca; use uma senha forte.
--   * Registrar/atualizar conta (vps_account_register) NÃO é liberado para
--     anon/authenticated: só a service_role chama, e ela só existe no
--     aparelho principal (colada pelo dono no painel, arquivo modo 600).
--     service_role NUNCA vai empacotada no app, em site ou em chat.
--   * O token de conta devolvido no login vale 30 dias; no banco fica só
--     o SHA-256 dele. Quem tem o token pode ler/gravar os snapshots
--     criptografados pelas RPCs vps_snapshot_* — trate o aparelho logado
--     como confiável. O conteúdo do snapshot continua ilegível sem a
--     chave de sync, que viaja EMBRULHADA com a senha (scrypt+AES-GCM
--     no aparelho): ler o banco não abre o embrulho sem a senha.
--   * Pode rodar este arquivo de novo sem apagar nada (idempotente).

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.vps_accounts (
  username         text primary key,
  password_hash    text not null,
  role             text not null default 'user',
  wrapped_sync_key text,
  wrap_salt        text,
  failed_attempts  int not null default 0,
  locked_until     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists public.vps_account_sessions (
  token_hash text primary key,
  username   text not null references public.vps_accounts (username) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists vps_account_sessions_username_idx
  on public.vps_account_sessions (username);
create index if not exists vps_account_sessions_expires_idx
  on public.vps_account_sessions (expires_at);

alter table public.vps_accounts         enable row level security;
alter table public.vps_account_sessions enable row level security;

-- Sem policies de propósito (igual às tabelas acima). E nem privilégio de
-- tabela para anon/authenticated: o único caminho é pelas RPCs definer.
revoke all on table public.vps_accounts         from public, anon, authenticated;
revoke all on table public.vps_account_sessions from public, anon, authenticated;

comment on table public.vps_accounts is
  'Conta da VPS na nuvem: hash bcrypt da senha (conferido dentro do Postgres, nunca devolvido) + chave de sync embrulhada com a senha. RLS default-deny, sem policies.';
comment on table public.vps_account_sessions is
  'Tokens de conta (só o SHA-256, validade 30 dias). RLS default-deny, sem policies.';

-- Registrar/atualizar a conta. SÓ service_role (aparelho principal):
-- o execute é revogado de public/anon/authenticated logo abaixo.
create or replace function public.vps_account_register(
  p_username text,
  p_password text,
  p_role text,
  p_wrapped_sync_key text,
  p_wrap_salt text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_username text := lower(trim(coalesce(p_username, '')));
begin
  if v_username = '' or length(v_username) > 64 then
    return jsonb_build_object('ok', false, 'error', 'usuário inválido');
  end if;
  if coalesce(p_password, '') = '' then
    return jsonb_build_object('ok', false, 'error', 'senha vazia');
  end if;
  insert into public.vps_accounts as a (
    username, password_hash, role, wrapped_sync_key, wrap_salt,
    failed_attempts, locked_until, updated_at
  ) values (
    v_username,
    crypt(p_password, gen_salt('bf', 12)),
    coalesce(nullif(trim(coalesce(p_role, '')), ''), 'user'),
    p_wrapped_sync_key,
    p_wrap_salt,
    0,
    null,
    now()
  )
  on conflict (username) do update set
    password_hash    = excluded.password_hash,
    role             = excluded.role,
    wrapped_sync_key = excluded.wrapped_sync_key,
    wrap_salt        = excluded.wrap_salt,
    failed_attempts  = 0,
    locked_until     = null,
    updated_at       = now();
  return jsonb_build_object('ok', true, 'username', v_username);
end;
$$;

revoke execute on function public.vps_account_register(text, text, text, text, text)
  from public, anon, authenticated;

-- Login do aparelho novo. Liberado para anon (é a porta de entrada), mas a
-- senha só é conferida aqui dentro e o hash nunca sai.
create or replace function public.vps_account_login(
  p_username text,
  p_password text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_username text := lower(trim(coalesce(p_username, '')));
  v_password text := coalesce(p_password, '');
  -- Hash bcrypt (custo 12) de uma senha descartável qualquer: usuário
  -- inexistente paga o mesmo custo de bcrypt que usuário real, para o
  -- tempo de resposta não entregar se a conta existe.
  v_dummy_hash constant text := '$2a$12$abcdefghijklmnopqrstu.kH3cwz65UDvnMLWejnp9198O3Ss6BI.';
  r public.vps_accounts%rowtype;
  v_token text;
  v_failed int;
begin
  select * into r
    from public.vps_accounts
   where username = v_username
     for update;

  if not found then
    perform crypt(v_password, v_dummy_hash);
    return jsonb_build_object('ok', false);
  end if;

  if r.locked_until is not null and r.locked_until > now() then
    return jsonb_build_object('ok', false, 'locked', true, 'locked_until', r.locked_until);
  end if;

  if crypt(v_password, r.password_hash) = r.password_hash then
    update public.vps_accounts
       set failed_attempts = 0, locked_until = null, updated_at = now()
     where username = r.username;
    delete from public.vps_account_sessions where expires_at <= now();
    v_token := encode(gen_random_bytes(32), 'hex');
    insert into public.vps_account_sessions (token_hash, username, expires_at)
    values (encode(digest(v_token, 'sha256'), 'hex'), r.username, now() + interval '30 days');
    return jsonb_build_object(
      'ok', true,
      'token', v_token,
      'username', r.username,
      'role', r.role,
      'wrapped_sync_key', r.wrapped_sync_key,
      'wrap_salt', r.wrap_salt
    );
  end if;

  v_failed := r.failed_attempts + 1;
  if v_failed >= 5 then
    update public.vps_accounts
       set failed_attempts = 0,
           locked_until = now() + interval '15 minutes',
           updated_at = now()
     where username = r.username;
    return jsonb_build_object(
      'ok', false, 'locked', true,
      'locked_until', now() + interval '15 minutes'
    );
  end if;
  update public.vps_accounts
     set failed_attempts = v_failed, updated_at = now()
   where username = r.username;
  return jsonb_build_object('ok', false);
end;
$$;

revoke execute on function public.vps_account_login(text, text) from public;
grant execute on function public.vps_account_login(text, text) to anon, authenticated;

-- Confere o token de conta e devolve o usuário (ou null). Uso interno das
-- RPCs de snapshot: execute revogado de todo mundo; quem chama é função
-- security definer (dono postgres), que não depende desse grant.
create or replace function public.vps_account_token_ok(p_token text)
returns text
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_username text;
begin
  if coalesce(p_token, '') = '' then
    return null;
  end if;
  select username into v_username
    from public.vps_account_sessions
   where token_hash = encode(digest(p_token, 'sha256'), 'hex')
     and expires_at > now();
  return v_username;
end;
$$;

revoke execute on function public.vps_account_token_ok(text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Snapshots criptografados via token de conta (aparelho novo restaura sem
-- service_role). Token inválido/expirado: raise exception 'unauthorized'
-- (errcode 28000) em TODAS elas — o cliente Node trata qualquer erro de
-- RPC como falha, sem tentar interpretar metade do caminho.
-- O conteúdo continua sendo o blob AES-256-GCM do cloudsync: estas RPCs
-- movem pedaços criptografados e metadados, nunca texto puro.

create or replace function public.vps_snapshot_list(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
begin
  if public.vps_account_token_ok(p_token) is null then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  select coalesce(jsonb_agg(to_jsonb(s) order by s.created_at desc), '[]'::jsonb)
    into v_result
    from (
      select id, device_id, device_label, created_at, size_bytes, files,
             sha256, chunk_count
        from public.vps_state_snapshots
       order by created_at desc
       limit 20
    ) s;
  return v_result;
end;
$$;

revoke execute on function public.vps_snapshot_list(text) from public;
grant execute on function public.vps_snapshot_list(text) to anon, authenticated;

-- Pedaços de um snapshot, paginado: devolve [{idx, data}] ordenado por idx.
-- p_limit é preso entre 1 e 16 (cada pedaço tem ~0,5 MB em base64).
create or replace function public.vps_snapshot_chunks(
  p_token text,
  p_snapshot_id text,
  p_offset int,
  p_limit int
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_result jsonb;
begin
  if public.vps_account_token_ok(p_token) is null then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('idx', c.idx, 'data', c.data)
                             order by c.idx), '[]'::jsonb)
    into v_result
    from (
      select idx, data
        from public.vps_state_chunks
       where snapshot_id = p_snapshot_id
       order by idx
       offset greatest(coalesce(p_offset, 0), 0)
       limit least(greatest(coalesce(p_limit, 8), 1), 16)
    ) c;
  return v_result;
end;
$$;

revoke execute on function public.vps_snapshot_chunks(text, text, int, int) from public;
grant execute on function public.vps_snapshot_chunks(text, text, int, int) to anon, authenticated;

-- Grava pedaços ANTES da linha do snapshot (a linha é o commit, igual ao
-- cloudsync atual). p_chunks: [{snapshot_id, idx, data}], no máximo 8 por
-- chamada, cada data até 2.000.000 de caracteres, idx entre 0 e 9999.
-- Upsert: reenviar o mesmo pedaço sobrescreve (retry seguro).
create or replace function public.vps_snapshot_put_chunks(
  p_token text,
  p_chunks jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_count int;
begin
  if public.vps_account_token_ok(p_token) is null then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  if p_chunks is null or jsonb_typeof(p_chunks) <> 'array'
     or jsonb_array_length(p_chunks) = 0
     or jsonb_array_length(p_chunks) > 8 then
    raise exception 'invalid chunks' using errcode = '22023';
  end if;
  if exists (
    select 1
      from jsonb_array_elements(p_chunks) as e
     where coalesce(length(e ->> 'snapshot_id'), 0) = 0
        or length(e ->> 'snapshot_id') > 128
        or (e ->> 'idx') is null
        or (e ->> 'idx') !~ '^[0-9]{1,10}$'
        or case when (e ->> 'idx') ~ '^[0-9]{1,10}$'
                then (e ->> 'idx')::bigint > 9999 else false end
        or coalesce(length(e ->> 'data'), 0) = 0
        or length(e ->> 'data') > 2000000
  ) then
    raise exception 'invalid chunks' using errcode = '22023';
  end if;
  insert into public.vps_state_chunks (snapshot_id, idx, data)
  select e ->> 'snapshot_id', (e ->> 'idx')::int, e ->> 'data'
    from jsonb_array_elements(p_chunks) as e
  on conflict (snapshot_id, idx) do update set data = excluded.data;
  get diagnostics v_count = row_count;
  return jsonb_build_object('ok', true, 'count', v_count);
end;
$$;

revoke execute on function public.vps_snapshot_put_chunks(text, jsonb) from public;
grant execute on function public.vps_snapshot_put_chunks(text, jsonb) to anon, authenticated;

-- Commit do snapshot (metadados). Tetos: 400 MB de blob, 10.000 pedaços.
-- Upsert por id: repetir o commit do mesmo snapshot não quebra (retry).
create or replace function public.vps_snapshot_commit(
  p_token text,
  p_id text,
  p_device_id text,
  p_device_label text,
  p_created_at timestamptz,
  p_size_bytes bigint,
  p_files int,
  p_sha256 text,
  p_chunk_count int
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
begin
  if public.vps_account_token_ok(p_token) is null then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  if coalesce(length(p_id), 0) = 0 or length(p_id) > 128
     or coalesce(length(p_device_id), 0) = 0 or length(p_device_id) > 128
     or coalesce(p_size_bytes, -1) < 0 or p_size_bytes > 419430400
     or coalesce(p_files, -1) < 0 or p_files > 1000000
     or coalesce(p_chunk_count, -1) < 0 or p_chunk_count > 10000
     or coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid snapshot metadata' using errcode = '22023';
  end if;
  insert into public.vps_state_snapshots (
    id, device_id, device_label, created_at, size_bytes, files, sha256,
    chunk_count
  ) values (
    p_id, p_device_id, p_device_label,
    coalesce(p_created_at, now()),
    p_size_bytes, p_files, p_sha256, p_chunk_count
  )
  on conflict (id) do update set
    device_id    = excluded.device_id,
    device_label = excluded.device_label,
    created_at   = excluded.created_at,
    size_bytes   = excluded.size_bytes,
    files        = excluded.files,
    sha256       = excluded.sha256,
    chunk_count  = excluded.chunk_count;
  return jsonb_build_object('ok', true, 'id', p_id);
end;
$$;

revoke execute on function public.vps_snapshot_commit(text, text, text, text, timestamptz, bigint, int, text, int) from public;
grant execute on function public.vps_snapshot_commit(text, text, text, text, timestamptz, bigint, int, text, int) to anon, authenticated;

-- Apaga snapshot + pedaços (limpeza dos antigos e de upload interrompido).
create or replace function public.vps_snapshot_delete(
  p_token text,
  p_snapshot_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_deleted int;
begin
  if public.vps_account_token_ok(p_token) is null then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
  delete from public.vps_state_chunks where snapshot_id = p_snapshot_id;
  delete from public.vps_state_snapshots where id = p_snapshot_id;
  get diagnostics v_deleted = row_count;
  return jsonb_build_object('ok', true, 'deleted', v_deleted > 0);
end;
$$;

revoke execute on function public.vps_snapshot_delete(text, text) from public;
grant execute on function public.vps_snapshot_delete(text, text) to anon, authenticated;

-- Relatórios de bug (dados de uso opt-in): o app do cliente só INSERE
-- erro técnico sanitizado com a chave publishable/anon. Ninguém lê com
-- anon (sem policy de select) — o dono lê no dashboard/service_role.
create table if not exists public.vps_bug_reports (
  id           bigint generated always as identity primary key,
  report_id    text,
  kind         text,
  message      text,
  stack        text,
  context      jsonb,
  device       jsonb,
  occurrences  int not null default 1,
  first_at     timestamptz,
  last_at      timestamptz,
  created_at   timestamptz not null default now()
);
alter table public.vps_bug_reports enable row level security;
drop policy if exists vps_bug_reports_insert on public.vps_bug_reports;
create policy vps_bug_reports_insert on public.vps_bug_reports
  for insert to anon, authenticated
  with check (
    char_length(coalesce(message, '')) <= 600
    and char_length(coalesce(stack, '')) <= 3000
  );
-- Sem policy de select/update/delete de propósito: anon só entrega.
