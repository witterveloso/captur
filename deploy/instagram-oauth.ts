// CAPTUR — instagram-oauth (arquivo único, gerado de supabase/functions/ por deploy/bundle.mjs).
// Cole inteiro no editor de Edge Functions do Supabase, com o nome "instagram-oauth".
// IMPORTANTE: desligue "Enforce JWT verification" nas configurações da função.

// ---- _shared/supabase.ts
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function env(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Variável de ambiente ${name} não configurada`);
  return v;
}

let _admin: SupabaseClient | null = null;
/** Cliente com service role: ignora RLS. Só usar dentro das edge functions. */
export function admin(): SupabaseClient {
  if (!_admin) {
    _admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return _admin;
}

/** Descobre o usuário logado pelo JWT do header Authorization. */
export async function userFromRequest(req: Request): Promise<{ id: string } | null> {
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const { data, error } = await admin().auth.getUser(auth.slice(7));
  if (error || !data.user) return null;
  return { id: data.user.id };
}

export async function log(entry: {
  ownerId?: string | null;
  accountId?: string | null;
  event: string;
  level?: "info" | "warn" | "error";
  details?: unknown;
}) {
  const { error } = await admin().from("automation_logs").insert({
    owner_id: entry.ownerId ?? null,
    account_id: entry.accountId ?? null,
    event: entry.event,
    level: entry.level ?? "info",
    details: entry.details ?? null,
  });
  if (error) console.error("automation_logs insert failed", error.message);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ---- _shared/instagram.ts
// Cliente mínimo da Instagram API com Instagram Login (graph.instagram.com).
// Docs: https://developers.facebook.com/docs/instagram-platform

export const GRAPH_VERSION = Deno.env.get("IG_GRAPH_VERSION") ?? "v23.0";
const GRAPH = `https://graph.instagram.com/${GRAPH_VERSION}`;

export const IG_SCOPES = [
  "instagram_business_basic",
  "instagram_business_manage_comments",
  "instagram_business_manage_messages",
];

export type GraphResult<T = any> = { ok: boolean; status: number; body: T & { error?: any } };

async function call<T>(url: string, init: RequestInit = {}): Promise<GraphResult<T>> {
  const res = await fetch(url, init);
  let body: any;
  try {
    body = await res.json();
  } catch {
    body = { error: { message: `Resposta não-JSON (HTTP ${res.status})` } };
  }
  return { ok: res.ok && !body?.error, status: res.status, body };
}

function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

export function buildAuthorizeUrl(opts: { appId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    client_id: opts.appId,
    redirect_uri: opts.redirectUri,
    response_type: "code",
    scope: IG_SCOPES.join(","),
    state: opts.state,
    enable_fb_login: "0",
    force_reauth: "true",
  });
  return `https://www.instagram.com/oauth/authorize?${params}`;
}

/** code → token de curta duração (1h) */
export function exchangeCode(opts: { appId: string; appSecret: string; redirectUri: string; code: string }) {
  const form = new URLSearchParams({
    client_id: opts.appId,
    client_secret: opts.appSecret,
    grant_type: "authorization_code",
    redirect_uri: opts.redirectUri,
    code: opts.code,
  });
  return call<{ access_token: string; user_id: string | number; permissions?: string[]; error_message?: string }>(
    "https://api.instagram.com/oauth/access_token",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form },
  );
}

/** token curto → token longo (60 dias) */
export function exchangeLongLived(opts: { appSecret: string; shortToken: string }) {
  const params = new URLSearchParams({
    grant_type: "ig_exchange_token",
    client_secret: opts.appSecret,
    access_token: opts.shortToken,
  });
  return call<{ access_token: string; expires_in: number }>(`https://graph.instagram.com/access_token?${params}`);
}

/** renova um token longo (precisa ter > 24h e ainda estar válido) */
export function refreshLongLived(token: string) {
  const params = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token });
  return call<{ access_token: string; expires_in: number }>(`https://graph.instagram.com/refresh_access_token?${params}`);
}

/** user_id aqui é o ID da conta profissional, o mesmo de entry.id nos webhooks */
export function getMe(token: string) {
  return call<{ user_id: string; username: string; id: string }>(
    `${GRAPH}/me?fields=user_id,username`,
    { headers: bearer(token) },
  );
}

export function subscribeWebhooks(token: string, fields = ["comments", "messages"]) {
  const params = new URLSearchParams({ subscribed_fields: fields.join(",") });
  return call<{ success: boolean }>(`${GRAPH}/me/subscribed_apps?${params}`, {
    method: "POST",
    headers: bearer(token),
  });
}

export function listMedia(token: string, limit = 25) {
  return call<{ data: Array<{ id: string; caption?: string; media_type: string; permalink: string; timestamp: string; thumbnail_url?: string; media_url?: string }> }>(
    `${GRAPH}/me/media?fields=id,caption,media_type,permalink,timestamp,thumbnail_url,media_url&limit=${limit}`,
    { headers: bearer(token) },
  );
}

/**
 * Private reply: manda a DM para quem comentou, usando o comment_id.
 * Regras da Meta: 1 resposta privada por comentário, até 7 dias depois do comentário.
 */
export function sendPrivateReply(opts: { token: string; igUserId: string; commentId: string; text: string }) {
  return call<{ recipient_id: string; message_id: string }>(`${GRAPH}/${opts.igUserId}/messages`, {
    method: "POST",
    headers: bearer(opts.token),
    body: JSON.stringify({ recipient: { comment_id: opts.commentId }, message: { text: opts.text } }),
  });
}

/** Resposta pública embaixo do comentário */
export function replyToComment(opts: { token: string; commentId: string; text: string }) {
  return call<{ id: string }>(`${GRAPH}/${opts.commentId}/replies`, {
    method: "POST",
    headers: bearer(opts.token),
    body: JSON.stringify({ message: opts.text }),
  });
}

// ---- _shared/logic.ts
// Lógica pura do CAPTUR (sem I/O): roda igual no Deno (edge functions)
// e no Node (testes).

export type CommentEvent = {
  /** ID da conta profissional que recebeu o comentário (entry.id) */
  accountIgId: string;
  commentId: string;
  parentId: string | null;
  mediaId: string | null;
  mediaProductType: string | null;
  fromId: string | null;
  fromUsername: string | null;
  text: string;
};

/**
 * Extrai todos os comentários de um payload de webhook do Instagram.
 * A Meta pode agrupar vários `entry` e vários `changes` num único POST.
 */
export function extractComments(payload: unknown): CommentEvent[] {
  const out: CommentEvent[] = [];
  const p = payload as { object?: string; entry?: unknown[] } | null;
  if (!p || !Array.isArray(p.entry)) return out;

  for (const rawEntry of p.entry) {
    const entry = rawEntry as { id?: unknown; changes?: unknown[] };
    const accountIgId = entry?.id != null ? String(entry.id) : "";
    if (!accountIgId || !Array.isArray(entry.changes)) continue;

    for (const rawChange of entry.changes) {
      const change = rawChange as { field?: string; value?: Record<string, any> };
      if (change?.field !== "comments" && change?.field !== "live_comments") continue;
      const v = change.value ?? {};
      if (!v.id) continue;
      out.push({
        accountIgId,
        commentId: String(v.id),
        parentId: v.parent_id ? String(v.parent_id) : null,
        mediaId: v.media?.id ? String(v.media.id) : null,
        mediaProductType: v.media?.media_product_type ?? null,
        fromId: v.from?.id ? String(v.from.id) : null,
        fromUsername: v.from?.username ?? null,
        text: typeof v.text === "string" ? v.text : "",
      });
    }
  }
  return out;
}

/** Minúsculas, sem acento, sem pontuação/emoji nas pontas, espaços colapsados. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type CampaignLike = {
  id: string;
  active: boolean;
  match_mode: "contains" | "exact" | "any";
  keywords: string[];
  media_ids: string[];
  priority: number;
  created_at?: string;
};

function wordContains(haystack: string, needle: string): boolean {
  if (!needle) return false;
  // casa a palavra/frase inteira: "eu quero" casa "quero", "querosene" não.
  return ` ${haystack} `.includes(` ${needle} `);
}

/**
 * Escolhe a campanha que deve responder a um comentário.
 * Ordem: maior prioridade; depois campanha específica do post antes da geral;
 * depois a mais antiga.
 */
export function matchCampaign<C extends CampaignLike>(
  campaigns: C[],
  comment: Pick<CommentEvent, "text" | "mediaId">,
): { campaign: C; keyword: string | null } | null {
  const text = normalizeText(comment.text);
  const candidates = campaigns
    .filter((c) => c.active)
    .filter((c) => c.media_ids.length === 0 || (comment.mediaId != null && c.media_ids.includes(comment.mediaId)))
    .sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      const aSpecific = a.media_ids.length > 0 ? 1 : 0;
      const bSpecific = b.media_ids.length > 0 ? 1 : 0;
      if (bSpecific !== aSpecific) return bSpecific - aSpecific;
      return (a.created_at ?? "").localeCompare(b.created_at ?? "");
    });

  for (const c of candidates) {
    if (c.match_mode === "any") return { campaign: c, keyword: null };
    for (const kw of c.keywords) {
      const k = normalizeText(kw);
      if (!k) continue;
      if (c.match_mode === "exact" ? text === k : wordContains(text, k)) {
        return { campaign: c, keyword: kw };
      }
    }
  }
  return null;
}

/** Preenche {{username}} e {{link}}. Se houver link e o texto não usar {{link}}, ele vai no fim. */
export function renderMessage(template: string, vars: { username?: string | null; link?: string | null }): string {
  const username = vars.username ? vars.username : "";
  const link = vars.link?.trim() ?? "";
  const usesLink = /\{\{\s*link\s*\}\}/i.test(template);
  let out = template
    .replace(/\{\{\s*username\s*\}\}/gi, username)
    .replace(/\{\{\s*link\s*\}\}/gi, link);
  if (link && !usesLink) out = `${out.trimEnd()}\n\n${link}`;
  // "Oi @, ..." quando não há username: limpa o @ solto
  out = out.replace(/@(?=[\s,.!?]|$)/g, "").replace(/[ \t]+([,.!?])/g, "$1").replace(/[ \t]+\n/g, "\n");
  return out.trim();
}

export function pickPublicReply(replies: string[], random: () => number = Math.random): string | null {
  const list = replies.map((r) => r.trim()).filter(Boolean);
  if (list.length === 0) return null;
  return list[Math.floor(random() * list.length) % list.length];
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Confere o header X-Hub-Signature-256 ("sha256=<hex>") com o segredo do app. */
export async function verifyMetaSignature(rawBody: string, header: string | null, appSecret: string): Promise<boolean> {
  if (!header || !appSecret) return false;
  const [algo, sig] = header.split("=", 2);
  if (algo !== "sha256" || !sig) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  return timingSafeEqual(toHex(mac), sig.toLowerCase());
}

// ---- instagram-oauth/index.ts
// Conexão da conta do Instagram (Instagram API com Instagram Login).
//
//   POST {action:"start"}                    (logado) → { url } para abrir o login do Instagram
//   GET  ?code=...&state=...                 callback do Instagram → grava token e assina o webhook
//   POST {action:"media", account_id}        (logado) → últimos posts/reels (para escolher na campanha)
//   POST {action:"resubscribe", account_id}  (logado) → assina o webhook de novo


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
