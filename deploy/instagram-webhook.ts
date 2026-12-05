// CAPTUR — instagram-webhook (arquivo único, gerado de supabase/functions/ por deploy/bundle.mjs).
// Cole inteiro no editor de Edge Functions do Supabase, com o nome "instagram-webhook".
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

// ---- instagram-webhook/index.ts
// Webhook do Instagram (comentários → DM automática + resposta pública).
//
//   GET  → handshake de verificação da Meta (hub.challenge)
//   POST → eventos; valida X-Hub-Signature-256, responde 200 na hora
//          e processa em segundo plano.


type Campaign = {
  id: string;
  name: string;
  active: boolean;
  match_mode: "contains" | "exact" | "any";
  keywords: string[];
  media_ids: string[];
  dm_message: string;
  link_url: string | null;
  public_replies: string[];
  once_per_user: boolean;
  priority: number;
  created_at: string;
};

type Account = { id: string; owner_id: string; ig_user_id: string; access_token: string; status: string };

function errMsg(body: any): string {
  return body?.error?.message ?? JSON.stringify(body?.error ?? body).slice(0, 500);
}

async function processComment(c: CommentEvent): Promise<void> {
  const db = admin();

  const { data: account } = await db
    .from("ig_accounts")
    .select("id, owner_id, ig_user_id, access_token, status")
    .eq("ig_user_id", c.accountIgId)
    .maybeSingle<Account>();

  if (!account) {
    await log({ event: "webhook_unknown_account", level: "warn", details: { ig_user_id: c.accountIgId, comment_id: c.commentId } });
    return;
  }

  // Comentário feito pela própria conta (inclusive a nossa resposta pública): ignora, senão vira loop.
  if (c.fromId && c.fromId === account.ig_user_id) return;

  // Idempotência: a Meta reenvia eventos. A PK em comment_id garante 1 processamento.
  const { data: inserted, error: insErr } = await db
    .from("comment_events")
    .upsert(
      {
        comment_id: c.commentId,
        owner_id: account.owner_id,
        account_id: account.id,
        media_id: c.mediaId,
        from_id: c.fromId,
        from_username: c.fromUsername,
        text: c.text,
      },
      { onConflict: "comment_id", ignoreDuplicates: true },
    )
    .select("comment_id");
  if (insErr) {
    await log({ ownerId: account.owner_id, accountId: account.id, event: "comment_store_failed", level: "error", details: { comment_id: c.commentId, error: insErr.message } });
    return;
  }
  if (!inserted || inserted.length === 0) return; // já processado

  const finish = (patch: Record<string, unknown>) =>
    db.from("comment_events").update({ ...patch, processed_at: new Date().toISOString() }).eq("comment_id", c.commentId);

  const { data: campaigns } = await db
    .from("campaigns")
    .select("*")
    .eq("account_id", account.id)
    .eq("active", true)
    .returns<Campaign[]>();

  const match = matchCampaign(campaigns ?? [], c);
  if (!match) {
    await finish({ status: "no_match" });
    return;
  }
  const { campaign, keyword } = match;
  const personId = c.fromId ?? `username:${c.fromUsername ?? "desconhecido"}`;

  // Lead (1 por pessoa por campanha)
  const { data: existing } = await db
    .from("leads")
    .select("id, dm_sent_at, interactions")
    .eq("campaign_id", campaign.id)
    .eq("ig_scoped_id", personId)
    .maybeSingle();

  let leadId: string;
  if (existing) {
    leadId = existing.id;
    await db
      .from("leads")
      .update({
        username: c.fromUsername,
        last_comment: c.text,
        last_comment_id: c.commentId,
        interactions: (existing.interactions ?? 1) + 1,
      })
      .eq("id", leadId);
  } else {
    const { data: lead, error } = await db
      .from("leads")
      .insert({
        owner_id: account.owner_id,
        account_id: account.id,
        campaign_id: campaign.id,
        ig_scoped_id: personId,
        username: c.fromUsername,
        last_comment: c.text,
        last_comment_id: c.commentId,
      })
      .select("id")
      .single();
    if (error || !lead) {
      await finish({ campaign_id: campaign.id, matched_keyword: keyword, status: "dm_failed", dm_error: `lead: ${error?.message}` });
      return;
    }
    leadId = lead.id;
  }

  if (campaign.once_per_user && existing?.dm_sent_at) {
    await finish({ campaign_id: campaign.id, matched_keyword: keyword, status: "skipped_duplicate_user" });
    return;
  }

  if (account.status !== "connected") {
    await finish({ campaign_id: campaign.id, matched_keyword: keyword, status: "dm_failed", dm_error: `conta com status ${account.status}` });
    return;
  }

  // 1) DM (private reply)
  const text = renderMessage(campaign.dm_message, { username: c.fromUsername, link: campaign.link_url });
  const dm = await sendPrivateReply({ token: account.access_token, igUserId: account.ig_user_id, commentId: c.commentId, text });

  const patch: Record<string, unknown> = { campaign_id: campaign.id, matched_keyword: keyword };
  if (dm.ok) {
    patch.status = "dm_sent";
    await db.from("leads").update({ status: "dm_sent", dm_sent_at: new Date().toISOString() }).eq("id", leadId);
  } else {
    patch.status = "dm_failed";
    patch.dm_error = errMsg(dm.body);
    await db.from("leads").update({ status: "dm_failed" }).eq("id", leadId);
    await log({
      ownerId: account.owner_id,
      accountId: account.id,
      event: "dm_failed",
      level: "error",
      details: { comment_id: c.commentId, campaign: campaign.name, http_status: dm.status, response: dm.body },
    });
    // Token inválido/expirado (OAuthException 190): marca a conta para reconectar.
    if (dm.body?.error?.code === 190) {
      await db.from("ig_accounts").update({ status: "expired", last_error: errMsg(dm.body) }).eq("id", account.id);
    }
  }

  // 2) Resposta pública no comentário (opcional)
  const publicText = pickPublicReply(campaign.public_replies);
  if (publicText) {
    const rendered = renderMessage(publicText, { username: c.fromUsername });
    const pr = await replyToComment({ token: account.access_token, commentId: c.commentId, text: rendered });
    patch.public_reply_status = pr.ok ? "sent" : "failed";
    if (!pr.ok) patch.public_reply_error = errMsg(pr.body);
  }

  await finish(patch);
}

async function processPayload(payload: unknown) {
  const comments = extractComments(payload);
  for (const c of comments) {
    try {
      await processComment(c);
    } catch (e) {
      console.error("processComment failed", e);
      await log({ event: "webhook_processing_error", level: "error", details: { comment_id: c.commentId, error: String(e) } });
    }
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const url = new URL(req.url);

  if (req.method === "GET") {
    const ok =
      url.searchParams.get("hub.mode") === "subscribe" &&
      url.searchParams.get("hub.verify_token") === env("META_VERIFY_TOKEN");
    return ok
      ? new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 })
      : new Response("Forbidden", { status: 403 });
  }

  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await req.text();
  const valid = await verifyMetaSignature(raw, req.headers.get("X-Hub-Signature-256"), env("INSTAGRAM_APP_SECRET"));
  if (!valid) {
    await log({ event: "webhook_bad_signature", level: "warn" });
    return new Response("Invalid signature", { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  // Responde rápido para a Meta; o envio da DM continua em segundo plano.
  const work = processPayload(payload);
  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(work);
  else await work;

  return new Response("EVENT_RECEIVED", { status: 200 });
});
