// CAPTUR — refresh-tokens (arquivo único, gerado de supabase/functions/ por deploy/bundle.mjs).
// Cole inteiro no editor de Edge Functions do Supabase, com o nome "refresh-tokens".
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

// ---- refresh-tokens/index.ts
// Renova os tokens longos do Instagram (valem 60 dias) que vencem em até 15 dias.
// Chamado 1x por dia pelo pg_cron (veja README) com o header x-cron-secret.


const WINDOW_MS = 15 * 24 * 3600 * 1000;

Deno.serve(async (req) => {
  if (req.headers.get("x-cron-secret") !== env("CRON_SECRET")) return json({ error: "Forbidden" }, 403);

  const db = admin();
  const limit = new Date(Date.now() + WINDOW_MS).toISOString();
  const { data: accounts, error } = await db
    .from("ig_accounts")
    .select("id, owner_id, username, access_token")
    .eq("status", "connected")
    .lt("token_expires_at", limit);
  if (error) return json({ error: error.message }, 500);

  const results: Array<{ username: string | null; ok: boolean }> = [];
  for (const acc of accounts ?? []) {
    const res = await refreshLongLived(acc.access_token);
    if (res.ok) {
      await db
        .from("ig_accounts")
        .update({
          access_token: res.body.access_token,
          token_expires_at: new Date(Date.now() + res.body.expires_in * 1000).toISOString(),
          last_error: null,
        })
        .eq("id", acc.id);
    } else {
      await db.from("ig_accounts").update({ status: "expired", last_error: res.body?.error?.message ?? "Falha ao renovar token" }).eq("id", acc.id);
      await log({ ownerId: acc.owner_id, accountId: acc.id, event: "token_refresh_failed", level: "error", details: res.body });
    }
    results.push({ username: acc.username, ok: res.ok });
  }
  return json({ refreshed: results });
});
