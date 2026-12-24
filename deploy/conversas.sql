-- CAPTUR Conversas: fluxo estilo ManyChat no Direct + caixa de entrada do influencer.
--
-- Comentário → DM de abertura → seguidor responde → mensagem com o link + botões
-- (perguntas frequentes e "Falar com @influencer") → IA responde dúvidas ou passa
-- para o influencer, que conversa pela caixa de entrada do painel.

alter table public.campaigns
  -- enviada quando o seguidor responde a DM de abertura (já com a conversa aberta)
  add column reply_message text,
  -- botões de resposta rápida: [{ "q": "Qual o preço?", "a": "Sai por R$ 97 no site 😉" }]
  add column faq jsonb not null default '[]'::jsonb,
  -- pedir e-mail depois da mensagem com o link
  add column ask_email boolean not null default false,
  -- a palavra-chave também funciona se a pessoa mandar no Direct
  add column dm_trigger boolean not null default false,
  -- disparar quando alguém responde a um story ou marca o perfil num story
  add column story_trigger boolean not null default false,
  -- IA responde perguntas livres usando só as informações abaixo
  add column ai_enabled boolean not null default false,
  add column ai_context text;

-- ---------------------------------------------------------------------------
-- Conversas (uma por seguidor por conta)
-- ---------------------------------------------------------------------------
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  igsid text not null,
  username text,
  campaign_id uuid references public.campaigns(id) on delete set null,
  lead_id uuid references public.leads(id) on delete set null,
  -- awaiting_reply: mandamos a abertura, esperando a pessoa responder
  -- bot: o robô (botões/IA) está cuidando
  -- awaiting_email / awaiting_email_retry: pedindo e-mail
  -- human: o influencer assume; o robô fica quieto
  -- closed: encerrada (volta para human se a pessoa escrever)
  state text not null default 'awaiting_reply'
    check (state in ('awaiting_reply', 'bot', 'awaiting_email', 'awaiting_email_retry', 'human', 'closed')),
  email text,
  last_user_message_at timestamptz,
  last_message_at timestamptz not null default now(),
  last_message_preview text,
  unread int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, igsid)
);
create index conversations_inbox_idx on public.conversations(owner_id, last_message_at desc);
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_updated_at();
alter table public.conversations enable row level security;
create policy "owner reads conversations" on public.conversations for select using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Mensagens (histórico da caixa de entrada)
-- ---------------------------------------------------------------------------
create table public.messages (
  id uuid primary key default gen_random_uuid(),
  -- id da mensagem no Instagram: a Meta reenvia eventos e manda eco do que enviamos
  mid text unique,
  owner_id uuid not null references auth.users(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  direction text not null check (direction in ('in', 'out')),
  -- follower | bot | influencer
  sender text not null check (sender in ('follower', 'bot', 'influencer')),
  text text,
  created_at timestamptz not null default now()
);
create index messages_conv_idx on public.messages(conversation_id, created_at);
alter table public.messages enable row level security;
create policy "owner reads messages" on public.messages for select using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Leads: e-mail e interesse no produto (IA)
-- ---------------------------------------------------------------------------
alter table public.leads
  add column email text,
  add column intent text check (intent in ('hot', 'warm', 'cold')),
  add column intent_reason text;
alter table public.leads drop constraint leads_status_check;
alter table public.leads add constraint leads_status_check
  check (status in ('new', 'dm_sent', 'dm_failed', 'replied', 'contacted', 'converted', 'lost'));

-- Atualizações em tempo real da caixa de entrada no painel
alter publication supabase_realtime add table public.conversations, public.messages;
