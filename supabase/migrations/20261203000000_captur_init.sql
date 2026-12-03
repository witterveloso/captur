-- CAPTUR — automação de Direct no Instagram a partir de comentários.
-- Tabelas: contas conectadas, campanhas (gatilhos), eventos de comentário,
-- leads capturados e log de automação.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Contas do Instagram conectadas (Instagram API com Instagram Login)
-- ---------------------------------------------------------------------------
create table public.ig_accounts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  -- ID da conta profissional (é o mesmo que chega em entry.id no webhook)
  ig_user_id text not null unique,
  username text,
  access_token text not null,
  token_expires_at timestamptz,
  webhook_subscribed boolean not null default false,
  status text not null default 'connected' check (status in ('connected', 'expired', 'error')),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ig_accounts_owner_idx on public.ig_accounts(owner_id);

-- O token nunca deve ir para o navegador: o front lê esta view.
create view public.ig_accounts_public
with (security_invoker = true) as
  select id, owner_id, ig_user_id, username, token_expires_at,
         webhook_subscribed, status, last_error, created_at, updated_at
  from public.ig_accounts;

-- ---------------------------------------------------------------------------
-- Campanhas: "quem comentar X no post Y recebe a DM Z"
-- ---------------------------------------------------------------------------
create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  name text not null,
  active boolean not null default true,
  -- 'contains': o comentário contém alguma palavra-chave
  -- 'exact'   : o comentário é exatamente a palavra-chave
  -- 'any'     : qualquer comentário dispara
  match_mode text not null default 'contains' check (match_mode in ('contains', 'exact', 'any')),
  keywords text[] not null default '{}',
  -- vazio = vale para todos os posts/reels da conta
  media_ids text[] not null default '{}',
  -- Mensagem do Direct. Variáveis: {{username}}, {{link}}
  dm_message text not null,
  link_url text,
  -- Resposta pública no comentário (sorteia uma da lista). Vazio = não responde.
  public_replies text[] not null default '{}',
  -- true = cada pessoa recebe a DM desta campanha só uma vez
  once_per_user boolean not null default true,
  priority int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index campaigns_account_idx on public.campaigns(account_id) where active;

-- ---------------------------------------------------------------------------
-- Cada comentário recebido (chave única = não processa duas vezes)
-- ---------------------------------------------------------------------------
create table public.comment_events (
  comment_id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  campaign_id uuid references public.campaigns(id) on delete set null,
  media_id text,
  from_id text,
  from_username text,
  text text,
  matched_keyword text,
  -- received | no_match | skipped_duplicate_user | dm_sent | dm_failed
  status text not null default 'received',
  dm_error text,
  public_reply_status text, -- sent | failed | null (não configurado)
  public_reply_error text,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index comment_events_owner_idx on public.comment_events(owner_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Leads: uma linha por pessoa por campanha
-- ---------------------------------------------------------------------------
create table public.leads (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  ig_scoped_id text not null,
  username text,
  last_comment text,
  last_comment_id text,
  dm_sent_at timestamptz,
  status text not null default 'new' check (status in ('new', 'dm_sent', 'dm_failed', 'contacted', 'converted', 'lost')),
  interactions int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, ig_scoped_id)
);
create index leads_owner_idx on public.leads(owner_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Log técnico (respostas da API da Meta, erros etc.)
-- ---------------------------------------------------------------------------
create table public.automation_logs (
  id bigint generated always as identity primary key,
  owner_id uuid references auth.users(id) on delete cascade,
  account_id uuid references public.ig_accounts(id) on delete cascade,
  event text not null,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  details jsonb,
  created_at timestamptz not null default now()
);
create index automation_logs_owner_idx on public.automation_logs(owner_id, created_at desc);

-- ---------------------------------------------------------------------------
-- State do OAuth (anti-CSRF), consumido pela edge function
-- ---------------------------------------------------------------------------
create table public.oauth_states (
  state text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- updated_at automático
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger ig_accounts_touch before update on public.ig_accounts
  for each row execute function public.touch_updated_at();
create trigger campaigns_touch before update on public.campaigns
  for each row execute function public.touch_updated_at();
create trigger leads_touch before update on public.leads
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- RLS: cada usuário só enxerga o que é dele. As edge functions usam a
-- service role e ignoram RLS.
-- ---------------------------------------------------------------------------
alter table public.ig_accounts enable row level security;
alter table public.campaigns enable row level security;
alter table public.comment_events enable row level security;
alter table public.leads enable row level security;
alter table public.automation_logs enable row level security;
alter table public.oauth_states enable row level security;

-- ig_accounts: o dono lê (via view, sem token) e pode desconectar.
-- Inserção/atualização só pela edge function de OAuth.
create policy "owner reads accounts" on public.ig_accounts
  for select using (owner_id = auth.uid());
create policy "owner deletes accounts" on public.ig_accounts
  for delete using (owner_id = auth.uid());
-- O token não pode ser lido pelo navegador: tira o SELECT da tabela inteira
-- e devolve só as colunas sem segredo (um REVOKE de coluna não basta quando
-- existe GRANT na tabela).
revoke all on public.ig_accounts from anon, authenticated;
grant select (id, owner_id, ig_user_id, username, token_expires_at, webhook_subscribed,
              status, last_error, created_at, updated_at)
  on public.ig_accounts to authenticated;
grant delete on public.ig_accounts to authenticated;
grant select on public.ig_accounts_public to authenticated;

create policy "owner manages campaigns" on public.campaigns
  for all using (owner_id = auth.uid())
  with check (
    owner_id = auth.uid()
    and exists (select 1 from public.ig_accounts a where a.id = account_id and a.owner_id = auth.uid())
  );

create policy "owner reads comment events" on public.comment_events
  for select using (owner_id = auth.uid());

create policy "owner reads leads" on public.leads
  for select using (owner_id = auth.uid());
create policy "owner updates leads" on public.leads
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());
create policy "owner deletes leads" on public.leads
  for delete using (owner_id = auth.uid());

create policy "owner reads logs" on public.automation_logs
  for select using (owner_id = auth.uid());
