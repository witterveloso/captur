// Conexão da conta do Instagram (Instagram API com Instagram Login).
//
//   POST {action:"start"}                    (logado) → { url } para abrir o login do Instagram
//   GET  ?code=...&state=...                 callback do Instagram → grava token e assina o webhook
//   POST {action:"media", account_id}        (logado) → últimos posts/reels (para escolher na campanha)
//   POST {action:"resubscribe", account_id}  (logado) → assina o webhook de novo

import { buildAuthorizeUrl, exchangeCode, exchangeLongLived, getMe, listMedia, subscribeWebhooks } from "../_shared/instagram.ts";
import { admin, corsHeaders, env, json, log, userFromRequest } from "../_shared/supabase.ts";

const STATE_TTL_MS = 15 * 60 * 1000;

function redirectToApp(params: Record<string, string>): Response {
  const target = new URL(env("APP_URL"));
  for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
  return Response.redirect(target.toString(), 302);
}

function randomState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleCallback(url: URL): Promise<Response> {
  const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (error) return redirectToApp({ ig: "error", msg: error });

  const code = (url.searchParams.get("code") ?? "").replace(/#_$/, "");
  const state = url.searchParams.get("state") ?? "";
  if (!code || !state) return redirectToApp({ ig: "error", msg: "Retorno do Instagram sem code/state" });

  const db = admin();
  const { data: st } = await db.from("oauth_states").delete().eq("state", state).select("owner_id, created_at").maybeSingle();
  if (!st || Date.now() - new Date(st.created_at).getTime() > STATE_TTL_MS) {
    return redirectToApp({ ig: "error", msg: "Sessão de conexão expirada. Tente de novo." });
  }
  const ownerId: string = st.owner_id;

  const appId = env("INSTAGRAM_APP_ID");
  const appSecret = env("INSTAGRAM_APP_SECRET");

  const short = await exchangeCode({ appId, appSecret, redirectUri: env("INSTAGRAM_REDIRECT_URI"), code });
  if (!short.ok) {
    await log({ ownerId, event: "oauth_code_exchange_failed", level: "error", details: short.body });
    return redirectToApp({ ig: "error", msg: short.body?.error_message ?? short.body?.error?.message ?? "Falha ao trocar o código" });
  }

  const long = await exchangeLongLived({ appSecret, shortToken: short.body.access_token });
  if (!long.ok) {
    await log({ ownerId, event: "oauth_long_lived_failed", level: "error", details: long.body });
    return redirectToApp({ ig: "error", msg: "Falha ao gerar token de longa duração" });
  }
  const token = long.body.access_token;
  const expiresAt = new Date(Date.now() + (long.body.expires_in ?? 60 * 24 * 3600) * 1000).toISOString();

  const me = await getMe(token);
  if (!me.ok || !me.body.user_id) {
    await log({ ownerId, event: "oauth_me_failed", level: "error", details: me.body });
    return redirectToApp({ ig: "error", msg: "Não foi possível ler a conta do Instagram" });
  }
  const igUserId = String(me.body.user_id);

  // Se a conta já estava ligada a outro usuário do CAPTUR, não rouba.
  const { data: existing } = await db.from("ig_accounts").select("id, owner_id").eq("ig_user_id", igUserId).maybeSingle();
  if (existing && existing.owner_id !== ownerId) {
    return redirectToApp({ ig: "error", msg: "Esta conta do Instagram já está conectada a outro usuário" });
  }

  const sub = await subscribeWebhooks(token);

  const { data: account, error: upErr } = await db
    .from("ig_accounts")
    .upsert(
      {
        owner_id: ownerId,
        ig_user_id: igUserId,
        username: me.body.username,
        access_token: token,
        token_expires_at: expiresAt,
        webhook_subscribed: sub.ok,
        status: "connected",
        last_error: sub.ok ? null : `Falha ao assinar webhook: ${sub.body?.error?.message ?? "erro"}`,
      },
      { onConflict: "ig_user_id" },
    )
    .select("id")
    .single();
  if (upErr) return redirectToApp({ ig: "error", msg: upErr.message });

  await log({
    ownerId,
    accountId: account.id,
    event: "account_connected",
    details: { username: me.body.username, ig_user_id: igUserId, webhook_subscribed: sub.ok, subscribe_response: sub.body, permissions: short.body.permissions },
  });

  return redirectToApp({ ig: "connected", username: me.body.username ?? "" });
}

async function loadOwnedAccount(ownerId: string, accountId: string) {
  const { data } = await admin()
    .from("ig_accounts")
    .select("id, owner_id, ig_user_id, access_token")
    .eq("id", accountId)
    .eq("owner_id", ownerId)
    .maybeSingle();
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const url = new URL(req.url);

  try {
    if (req.method === "GET") return await handleCallback(url);
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

    const user = await userFromRequest(req);
    if (!user) return json({ error: "Não autenticado" }, 401);
    const body = await req.json().catch(() => ({}));

    switch (body.action) {
      case "start": {
        const state = randomState();
        const { error } = await admin().from("oauth_states").insert({ state, owner_id: user.id });
        if (error) return json({ error: error.message }, 500);
        return json({
          url: buildAuthorizeUrl({ appId: env("INSTAGRAM_APP_ID"), redirectUri: env("INSTAGRAM_REDIRECT_URI"), state }),
        });
      }
      case "media": {
        const acc = await loadOwnedAccount(user.id, String(body.account_id ?? ""));
        if (!acc) return json({ error: "Conta não encontrada" }, 404);
        const res = await listMedia(acc.access_token, 30);
        if (!res.ok) return json({ error: res.body?.error?.message ?? "Falha ao listar posts" }, 502);
        return json({ media: res.body.data ?? [] });
      }
      case "resubscribe": {
        const acc = await loadOwnedAccount(user.id, String(body.account_id ?? ""));
        if (!acc) return json({ error: "Conta não encontrada" }, 404);
        const sub = await subscribeWebhooks(acc.access_token);
        await admin()
          .from("ig_accounts")
          .update({ webhook_subscribed: sub.ok, last_error: sub.ok ? null : sub.body?.error?.message ?? "erro" })
          .eq("id", acc.id);
        return json({ ok: sub.ok, response: sub.body });
      }
      default:
        return json({ error: "Ação desconhecida" }, 400);
    }
  } catch (e) {
    console.error("instagram-oauth error", e);
    return json({ error: String(e) }, 500);
  }
});
