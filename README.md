# CAPTUR — Direct automático no Instagram

Quando alguém comenta uma palavra-chave num post ou reel do seu perfil, o CAPTUR:

1. **manda uma mensagem no Direct** para a pessoa (por exemplo, com o link do material);
2. **responde o comentário publicamente** (por exemplo, "Te mandei no Direct! 📩"), sorteando entre as frases que você cadastrar;
3. **guarda a pessoa como lead**, com o status da conversa, e permite exportar a lista em CSV.

Usa só a API oficial da Meta (*Instagram API com Instagram Login*), sem senha e sem robô no navegador, então não há risco de bloqueio por automação não autorizada.

```
Comentário no post ──► Webhook da Meta ──► Edge Function `instagram-webhook`
                                              │  confere a assinatura
                                              │  acha a campanha (palavra-chave + post)
                                              ├─► DM (private reply)      POST /{ig-id}/messages
                                              ├─► resposta pública        POST /{comment-id}/replies
                                              └─► grava lead + histórico  (Supabase)
```

## Estrutura

| Pasta | O que é |
|---|---|
| `supabase/migrations/` | Tabelas: contas, campanhas, comentários, leads, logs (com RLS) |
| `supabase/functions/instagram-webhook` | Recebe os comentários e dispara DM + resposta |
| `supabase/functions/instagram-oauth` | Conecta a conta do Instagram, lista posts, reassina o webhook |
| `supabase/functions/refresh-tokens` | Renova os tokens (valem 60 dias) automaticamente |
| `supabase/functions/_shared/logic.ts` | Regras: palavra-chave, modelo de mensagem, assinatura |
| `web/` | Painel (HTML + JS puro): login, campanhas, leads, atividade |
| `tests/` | Testes da lógica |

## O que mudou em relação ao CAPTUR AI antigo (Lovable)

- **Conta certa no webhook:** grava o `user_id` do `/me` (o mesmo ID que a Meta manda no webhook). A versão antiga gravava outro ID e precisava "adivinhar" a conta por alias.
- **Endpoint atual de DM:** `POST /{ig-id}/messages` com `recipient.comment_id`, da API com Instagram Login. A versão antiga usava `/private_replies`, que é da API com Facebook Login.
- **Resposta pública no comentário**, com várias frases sorteadas.
- **Assinatura `X-Hub-Signature-256` conferida**: ninguém consegue forjar comentários.
- **Sem loop:** ignora comentários da própria conta, inclusive a resposta pública do CAPTUR.
- **Sem duplicidade:** cada comentário é processado uma vez só, mesmo quando a Meta reenvia, e há a opção "enviar só uma vez por pessoa".
- **Responde rápido à Meta** e envia a DM em segundo plano.
- **Token não vaza para o navegador**, e é renovado sozinho antes de vencer.
- **Palavra-chave inteligente:** ignora acento, maiúscula, emoji e pontuação, e casa a palavra inteira ("quero" casa "QUERO!! 🔥", mas não "querosene").

---

## Passo a passo para colocar no ar

### 1. Supabase

```bash
npm i -g supabase          # ou: brew install supabase/tap/supabase
cd captur
supabase login
supabase link --project-ref SEU_PROJECT_REF   # pode ser um projeto novo
supabase db push                              # cria as tabelas
```

### 2. App na Meta

1. Acesse <https://developers.facebook.com/apps>, clique em **Criar app** e escolha o caso de uso **"Gerenciar mensagens e conteúdo no Instagram"**.
2. Em **Instagram → Configuração da API com login do Instagram**:
   - anote o **ID do app do Instagram** e a **Chave secreta do app do Instagram**;
   - em **Configurar login comercial do Instagram → URL de redirecionamento**, coloque:
     `https://SEU_PROJECT_REF.supabase.co/functions/v1/instagram-oauth`
   - em **Configurar webhooks**:
     - URL de retorno: `https://SEU_PROJECT_REF.supabase.co/functions/v1/instagram-webhook`
     - Token de verificação: invente uma senha (vai no `META_VERIFY_TOKEN`)
     - Depois de verificar, assine os campos **`comments`** e **`messages`**.
3. Permissões usadas: `instagram_business_basic`, `instagram_business_manage_comments` e `instagram_business_manage_messages`.

> **Modo de desenvolvimento:** enquanto o app não passa pela análise da Meta, só funcionam as contas adicionadas como
> **testadoras** (Funções do app → Testadores do Instagram), e o comentário precisa vir de uma conta com acesso ao app.
> Para atender qualquer pessoa, peça **Acesso avançado** nas três permissões e envie o app para análise, com um vídeo
> mostrando o fluxo. As páginas de privacidade e de exclusão de dados do CAPTUR AI antigo podem ser reaproveitadas na análise.

### 3. Segredos das funções

```bash
supabase secrets set \
  INSTAGRAM_APP_ID=... \
  INSTAGRAM_APP_SECRET=... \
  INSTAGRAM_REDIRECT_URI=https://SEU_PROJECT_REF.supabase.co/functions/v1/instagram-oauth \
  META_VERIFY_TOKEN=a-senha-que-voce-inventou \
  APP_URL=https://endereco-do-painel/ \
  CRON_SECRET=$(openssl rand -hex 24)
# opcional: IG_GRAPH_VERSION=v23.0
```

### 4. Publicar as funções

```bash
supabase functions deploy instagram-webhook instagram-oauth refresh-tokens
```

(`config.toml` já desliga a exigência de JWT nessas três, porque a Meta as chama diretamente.)

### 5. Renovação automática do token (1x por dia)

No SQL Editor do Supabase (ative as extensões `pg_cron` e `pg_net`):

```sql
select cron.schedule('captur-refresh-tokens', '17 6 * * *', $$
  select net.http_post(
    url := 'https://SEU_PROJECT_REF.supabase.co/functions/v1/refresh-tokens',
    headers := jsonb_build_object('x-cron-secret', 'O_MESMO_CRON_SECRET')
  );
$$);
```

### 6. Painel

```bash
cp web/config.example.js web/config.js   # preencha SUPABASE_URL e SUPABASE_ANON_KEY
```

A pasta `web/` é estática: publique no Netlify, no Cloudflare Pages ou no GitHub Pages, ou teste localmente com
`npx serve web`. Coloque o endereço final em `APP_URL` e libere esse endereço em
**Supabase → Authentication → URL Configuration**.

### 7. Usar

1. Crie sua conta no painel e entre.
2. Na aba **Instagram**, clique em **Conectar Instagram**. A conta precisa ser profissional, e no app do Instagram é preciso ativar
   *Configurações → Mensagens → Ferramentas conectadas → Permitir acesso às mensagens*.
3. Na aba **Campanhas**, clique em **+ Nova campanha**, preencha a palavra-chave, a mensagem e o link, escolha os posts (opcional) e defina a resposta pública.
4. Comente a palavra-chave num post usando **outro perfil**. A DM chega, o comentário é respondido e tudo aparece em **Atividade** e **Leads**.

## CAPTUR Vendas: o comentário vira venda

Ligue um **produto** a uma campanha e a DM deixa de só mandar link:

1. A pessoa comenta a palavra-chave e recebe na DM o produto, o preço e o pedido do e-mail.
2. Ela responde com o e-mail e o CAPTUR gera na hora um **PIX copia-e-cola** (Mercado Pago, na conta do próprio vendedor), mandado em duas mensagens: as instruções e o código sozinho, fácil de copiar no celular.
3. Quando o PIX cai, o CAPTUR **confere o pagamento direto na API do Mercado Pago** (não confia só no aviso), manda o acesso na DM e, se o produto tiver "endereço de aviso", faz um POST assinado para o seu sistema liberar o acesso (sua plataforma de cursos ou área de membros).
4. A **IA (Claude)** dá a cada lead uma intenção de compra (🔥 quente, morno ou frio) com o motivo, para você saber com quem conversar primeiro. Sem `ANTHROPIC_API_KEY`, uma regra simples faz essa classificação.

Se a pessoa pedir "pix" de novo, o código é reenviado. Se o PIX expirar (60 min) ou ela mandar outro e-mail, um novo é gerado.

**O que diferencia o CAPTUR** das ferramentas de "comentário → DM" (ManyChat, automação da Meta): elas param no link. Aqui a cobrança, a confirmação e a entrega acontecem dentro do Direct, sem checkout externo.

### Colocar a parte de vendas no ar

1. No SQL Editor do Supabase, rode `deploy/vendas.sql` (depois de `deploy/banco.sql`).
2. Crie mais duas Edge Functions, `payment-webhook` e `seller-settings`, colando `deploy/payment-webhook.ts` e `deploy/seller-settings.ts`. Desligue o "Enforce JWT verification" nas duas.
3. Recrie `instagram-webhook` com o novo `deploy/instagram-webhook.ts`.
4. No app da Meta, assine também o campo **messages** do webhook. É por ele que chega a resposta com o e-mail.
5. Opcional: no secret `ANTHROPIC_API_KEY`, coloque uma chave da API do Claude (criada em platform.claude.com) para a intenção de compra por IA. O modelo usado é o `claude-opus-5-6`, que exige retenção de dados de 30 dias na organização.
6. No painel, aba **Pagamentos**: cole o Access Token de produção do Mercado Pago. Depois, aba **Produtos**: cadastre o produto. Por fim, edite a campanha e escolha "Vender: …".

### Aviso de venda (para liberar acesso em outro sistema)

`POST` para o endereço do produto, com o corpo:

```json
{ "event": "order.paid", "order_id": "…", "email": "…", "instagram_username": "…",
  "product_id": "…", "product_name": "…", "amount_cents": 9700, "paid_at": "…" }
```

Cabeçalho `X-Captur-Signature: sha256=<HMAC-SHA256 do corpo com o segredo da aba Pagamentos>`. Confira a assinatura antes de liberar o acesso. Um mesmo pedido gera no máximo um aviso.

## Regras da Meta que valem saber

- A DM por comentário (*private reply*) só pode ser enviada **uma vez por comentário** e em até **7 dias** depois dele.
- Depois que a pessoa **responde** a DM, abre-se a janela normal de 24 horas de conversa.
- Comentários em **anúncios** e em **lives** chegam de forma diferente: o foco aqui são posts e reels orgânicos.
- Mensagem do Direct com no máximo 1000 caracteres.

## Testes

```bash
node --experimental-strip-types --test tests/*.test.ts
```
