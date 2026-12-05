-- Renovação automática do token do Instagram (1x por dia).
-- Antes de rodar: Database → Extensions → ative "pg_cron" e "pg_net".
-- Troque SEU_PROJECT_REF e O_MESMO_CRON_SECRET (o valor que você cadastrou no segredo CRON_SECRET).
select cron.schedule('captur-refresh-tokens', '17 6 * * *', $$
  select net.http_post(
    url := 'https://SEU_PROJECT_REF.supabase.co/functions/v1/refresh-tokens',
    headers := jsonb_build_object('x-cron-secret', 'O_MESMO_CRON_SECRET')
  );
$$);
