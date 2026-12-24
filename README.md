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

## Conversas no Direct (estilo ManyChat)

O CAPTUR coloca o influencer em contato com o seguidor interessado num produto, sem perder ninguém nos comentários.

1. **Comentou → DM de abertura.** A pessoa comenta a palavra-chave e recebe uma DM convidando a responder ("Me responde SIM que eu te mando o link 👇").
2. **Respondeu → link + botões.** Com a conversa aberta, o CAPTUR manda o link e botões de resposta rápida: as **perguntas frequentes** que você cadastrar (cada botão traz a resposta) e sempre um **"Falar com @você"**. Opcionalmente, pede o e-mail.
3. **Pergunta livre → IA ou você.** Se a pessoa escrever uma dúvida, a **IA (Claude)** responde usando *só* as informações que você cadastrou na campanha. Se não souber, ou se a pessoa pedir você, a conversa vai para a sua **caixa de entrada** e o robô para de responder.
4. **Caixa de entrada (aba Conversas).** Todas as conversas, em tempo real, com o histórico (robô, seguidor e você). "Esperando você" mostra quem precisa de resposta. Você responde por ali, devolve ao robô ou encerra. Se responder pelo app do Instagram, o CAPTUR percebe e também sai da conversa.

Outros gatilhos: a palavra-chave mandada direto no Direct, e resposta ou menção em **story**.

Cada lead ganha um **nível de interesse** (🔥 quente, morno, frio) com o motivo, pela IA, para você priorizar quem quer o produto. Sem `ANTHROPIC_API_KEY`, uma regra simples classifica o interesse, a IA não responde dúvidas e as perguntas livres vão direto para você.

Se desmarcar "Mandar o link só depois que a pessoa responder", a primeira DM já leva o link (modo de uma etapa).

### Colocar no ar

1. No SQL Editor do Supabase, rode `deploy/conversas.sql` (depois de `deploy/banco.sql`).
2. Crie a Edge Function `inbox` colando `deploy/inbox.ts` e desligue o "Enforce JWT verification". Recrie a `instagram-webhook` com o novo `deploy/instagram-webhook.ts`.
3. No app da Meta, assine também o campo **messages** do webhook (é por ele que chegam as respostas).
4. Opcional, para a IA: no secret `ANTHROPIC_API_KEY`, coloque uma chave da API do Claude (criada em platform.claude.com). O modelo é o `claude-opus-5-6`, que exige que a organização guarde os dados por 30 dias.

**Regra da Meta:** dá para responder no Direct até 24h depois da última mensagem da pessoa. Depois disso, o painel avisa e bloqueia o envio até ela escrever de novo.

## Regras da Meta que valem saber

- A DM por comentário (*private reply*) só pode ser enviada **uma vez por comentário** e em até **7 dias** depois dele.
- Depois que a pessoa **responde** a DM, abre-se a janela normal de 24 horas de conversa.
- Comentários em **anúncios** e em **lives** chegam de forma diferente: o foco aqui são posts e reels orgânicos.
- Mensagem do Direct com no máximo 1000 caracteres.

## Testes

```bash
node --experimental-strip-types --test tests/*.test.ts
```
