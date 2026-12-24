-- CAPTUR Vendas: comentário → e-mail na DM → PIX na DM → entrega automática.

-- ---------------------------------------------------------------------------
-- Configuração de pagamento do vendedor (token do Mercado Pago nunca vai ao navegador)
-- ---------------------------------------------------------------------------
create table public.seller_settings (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  mp_access_token text,
  mp_user_id text,
  mp_nickname text,
  -- assina (HMAC-SHA256) os avisos de venda mandados para o sistema de entrega (ex.: Andromeda Play)
  webhook_secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  updated_at timestamptz not null default now()
);
alter table public.seller_settings enable row level security;
create policy "owner reads settings" on public.seller_settings for select using (owner_id = auth.uid());
revoke all on public.seller_settings from anon, authenticated;
grant select (owner_id, mp_user_id, mp_nickname, webhook_secret, updated_at) on public.seller_settings to authenticated;

-- ---------------------------------------------------------------------------
-- Produtos
-- ---------------------------------------------------------------------------
create table public.products (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  description text,
  price_cents int not null check (price_cents >= 100),
  -- mensagem enviada na DM quando o PIX cai. Variáveis: {{username}}, {{produto}}, {{link}}
  delivery_message text not null default 'Pagamento confirmado! 🎉 Obrigado pela compra de {{produto}}. Seu acesso: {{link}}',
  delivery_url text,
  -- opcional: o CAPTUR avisa este endereço a cada venda (para liberar acesso em outro sistema)
  delivery_webhook_url text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger products_touch before update on public.products
  for each row execute function public.touch_updated_at();
alter table public.products enable row level security;
create policy "owner manages products" on public.products
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- Campanha com produto = modo venda
alter table public.campaigns add column product_id uuid references public.products(id) on delete set null;

-- ---------------------------------------------------------------------------
-- Conversas no Direct (estado do funil de cada pessoa)
-- ---------------------------------------------------------------------------
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  igsid text not null,
  username text,
  campaign_id uuid references public.campaigns(id) on delete set null,
  product_id uuid references public.products(id) on delete set null,
  lead_id uuid references public.leads(id) on delete set null,
  -- awaiting_email | awaiting_payment | paid | closed
  state text not null default 'awaiting_email',
  email text,
  last_user_message_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (account_id, igsid)
);
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_updated_at();
alter table public.conversations enable row level security;
create policy "owner reads conversations" on public.conversations for select using (owner_id = auth.uid());

-- Mensagens já processadas (a Meta pode reenviar)
create table public.inbound_messages (
  mid text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete cascade,
  text text,
  created_at timestamptz not null default now()
);
alter table public.inbound_messages enable row level security;
create policy "owner reads inbound" on public.inbound_messages for select using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Pedidos (PIX)
-- ---------------------------------------------------------------------------
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.ig_accounts(id) on delete cascade,
  conversation_id uuid references public.conversations(id) on delete set null,
  campaign_id uuid references public.campaigns(id) on delete set null,
  product_id uuid references public.products(id) on delete set null,
  lead_id uuid references public.leads(id) on delete set null,
  igsid text not null,
  username text,
  email text not null,
  product_name text not null,
  amount_cents int not null,
  -- pending | approved | expired | cancelled | refunded | error
  status text not null default 'pending',
  provider text not null default 'mercadopago',
  provider_payment_id text unique,
  pix_copy_paste text,
  pix_ticket_url text,
  expires_at timestamptz,
  paid_at timestamptz,
  delivered_at timestamptz,
  delivery_error text,
  webhook_status text, -- sent | failed | null
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index orders_owner_idx on public.orders(owner_id, created_at desc);
create trigger orders_touch before update on public.orders
  for each row execute function public.touch_updated_at();
alter table public.orders enable row level security;
create policy "owner reads orders" on public.orders for select using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- Leads: e-mail, intenção de compra (IA) e receita
-- ---------------------------------------------------------------------------
alter table public.leads
  add column email text,
  add column intent text check (intent in ('hot', 'warm', 'cold')),
  add column intent_reason text,
  add column revenue_cents int not null default 0;
alter table public.leads drop constraint leads_status_check;
alter table public.leads add constraint leads_status_check
  check (status in ('new', 'dm_sent', 'dm_failed', 'awaiting_payment', 'contacted', 'converted', 'lost'));
