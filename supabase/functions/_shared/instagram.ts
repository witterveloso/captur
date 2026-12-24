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

/**
 * Mensagem normal no Direct, com botões de resposta rápida opcionais.
 * Só funciona dentro de 24h da última mensagem da pessoa.
 */
export function sendMessage(opts: {
  token: string;
  igUserId: string;
  recipientId: string;
  text: string;
  quickReplies?: { content_type: "text"; title: string; payload: string }[];
}) {
  const message: Record<string, unknown> = { text: opts.text };
  if (opts.quickReplies?.length) message.quick_replies = opts.quickReplies;
  return call<{ recipient_id: string; message_id: string }>(`${GRAPH}/${opts.igUserId}/messages`, {
    method: "POST",
    headers: bearer(opts.token),
    body: JSON.stringify({ recipient: { id: opts.recipientId }, message }),
  });
}
