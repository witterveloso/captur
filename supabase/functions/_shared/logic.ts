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

// ===========================================================================
// Vendas pela DM
// ===========================================================================

export type InboundMessage = {
  accountIgId: string;
  /** Instagram-scoped ID de quem mandou (é o mesmo recipient_id que a private reply devolve) */
  senderId: string;
  mid: string;
  text: string;
};

/** Extrai mensagens de texto recebidas (ignora eco das nossas, leituras, reações). */
export function extractMessages(payload: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  const p = payload as { entry?: unknown[] } | null;
  if (!p || !Array.isArray(p.entry)) return out;
  for (const rawEntry of p.entry) {
    const entry = rawEntry as { id?: unknown; messaging?: unknown[] };
    const accountIgId = entry?.id != null ? String(entry.id) : "";
    if (!accountIgId || !Array.isArray(entry.messaging)) continue;
    for (const raw of entry.messaging) {
      const m = raw as { sender?: { id?: unknown }; message?: Record<string, any> };
      const msg = m?.message;
      if (!msg || msg.is_echo || msg.is_deleted || typeof msg.text !== "string") continue;
      const senderId = m.sender?.id != null ? String(m.sender.id) : "";
      if (!senderId || senderId === accountIgId || !msg.mid) continue;
      out.push({ accountIgId, senderId, mid: String(msg.mid), text: msg.text });
    }
  }
  return out;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** Primeiro e-mail válido no texto, em minúsculas. */
export function extractEmail(text: string): string | null {
  const m = text.match(EMAIL_RE);
  return m ? m[0].toLowerCase().replace(/\.+$/, "") : null;
}

/** 4990 → "R$ 49,90" */
export function formatBRL(cents: number): string {
  const v = (cents / 100).toFixed(2).split(".");
  const int = v[0].replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${int},${v[1]}`;
}

export type Intent = "hot" | "warm" | "cold";

const HOT_TERMS = [
  "quero", "quero comprar", "comprar", "compro", "preco", "valor", "quanto", "quanto custa", "custa",
  "pix", "link", "como faco", "como compro", "onde compro", "me manda", "manda", "vaga", "parcela",
  "parcelado", "cartao", "boleto", "eu quero", "tenho interesse", "interesse", "interessada", "interessado",
];
const COLD_TERMS = ["kkk", "kkkk", "rs", "lindo", "linda", "top", "amei", "parabens", "sucesso"];

/**
 * Classificação de intenção sem IA (usada quando não há ANTHROPIC_API_KEY ou a IA falha).
 * hot = sinal claro de compra; warm = comentou o gatilho; cold = só engajamento.
 */
export function heuristicIntent(text: string, matchedKeyword: boolean): { intent: Intent; reason: string } {
  const t = normalizeText(text);
  const hit = HOT_TERMS.find((w) => ` ${t} `.includes(` ${w} `));
  if (hit) return { intent: "hot", reason: `pediu/perguntou: "${hit}"` };
  if (matchedKeyword) return { intent: "warm", reason: "comentou a palavra-chave" };
  if (COLD_TERMS.some((w) => ` ${t} `.includes(` ${w} `))) return { intent: "cold", reason: "só engajamento" };
  return { intent: "cold", reason: "sem sinal de compra" };
}

/** Variáveis de venda: {{produto}} e {{preco}}, além de {{username}} e {{link}}. */
export function renderSaleMessage(
  template: string,
  vars: { username?: string | null; link?: string | null; produto?: string | null; precoCents?: number | null },
): string {
  const withSale = template
    .replace(/\{\{\s*produto\s*\}\}/gi, vars.produto ?? "")
    .replace(/\{\{\s*preco\s*\}\}/gi, vars.precoCents != null ? formatBRL(vars.precoCents) : "");
  return renderMessage(withSale, { username: vars.username, link: vars.link });
}

/** A pessoa pediu o código de novo? */
export function asksForPixAgain(text: string): boolean {
  const t = normalizeText(text);
  return ["pix", "codigo", "de novo", "reenvia", "reenviar", "manda novamente", "nao recebi", "expirou", "copia e cola"]
    .some((w) => ` ${t} `.includes(` ${w} `));
}
