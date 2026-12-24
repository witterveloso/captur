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
// Conversas no Direct (estilo ManyChat)
// ===========================================================================

export type InboundMessage = {
  accountIgId: string;
  /** IGSID do seguidor (é o mesmo recipient_id que a private reply devolve) */
  followerId: string;
  mid: string;
  text: string;
  /** true = mensagem enviada pela conta (pelo app do Instagram ou por nós) */
  isEcho: boolean;
  /** payload do botão de resposta rápida tocado */
  quickReply: string | null;
  /** respondeu a um story / marcou o perfil num story */
  story: "reply" | "mention" | null;
};

/** Extrai mensagens do Direct (texto, botões, respostas e menções em story). Ignora leituras e reações. */
export function extractMessages(payload: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  const p = payload as { entry?: unknown[] } | null;
  if (!p || !Array.isArray(p.entry)) return out;
  for (const rawEntry of p.entry) {
    const entry = rawEntry as { id?: unknown; messaging?: unknown[] };
    const accountIgId = entry?.id != null ? String(entry.id) : "";
    if (!accountIgId || !Array.isArray(entry.messaging)) continue;
    for (const raw of entry.messaging) {
      const m = raw as { sender?: { id?: unknown }; recipient?: { id?: unknown }; message?: Record<string, any> };
      const msg = m?.message;
      if (!msg || msg.is_deleted || !msg.mid) continue;
      const sender = m.sender?.id != null ? String(m.sender.id) : "";
      const recipient = m.recipient?.id != null ? String(m.recipient.id) : "";
      const isEcho = !!msg.is_echo || sender === accountIgId;
      const followerId = isEcho ? recipient : sender;
      if (!followerId || followerId === accountIgId) continue;
      const attachments: any[] = Array.isArray(msg.attachments) ? msg.attachments : [];
      const story = attachments.some((a) => a?.type === "story_mention")
        ? "mention"
        : msg.reply_to?.story
          ? "reply"
          : null;
      const text = typeof msg.text === "string" ? msg.text : "";
      if (!text && !story) continue; // só figurinha, áudio etc.
      out.push({
        accountIgId,
        followerId,
        mid: String(msg.mid),
        text,
        isEcho,
        quickReply: typeof msg.quick_reply?.payload === "string" ? msg.quick_reply.payload : null,
        story: isEcho ? null : story,
      });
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

export type Intent = "hot" | "warm" | "cold";

const HOT_TERMS = [
  "quero", "preco", "valor", "quanto", "quanto custa", "custa", "link", "como faco", "como compro", "onde compro",
  "onde encontro", "me manda", "manda", "comprar", "compro", "eu quero", "tenho interesse", "interesse",
  "interessada", "interessado", "cupom", "desconto",
];
const COLD_TERMS = ["kkk", "kkkk", "rs", "lindo", "linda", "top", "amei", "parabens", "sucesso"];

/**
 * Interesse no produto sem IA (usada sem ANTHROPIC_API_KEY ou se a IA falhar).
 * hot = quer o produto ou pergunta preço/link; warm = comentou o gatilho; cold = só engajamento.
 */
export function heuristicIntent(text: string, matchedKeyword: boolean): { intent: Intent; reason: string } {
  const t = normalizeText(text);
  const hit = HOT_TERMS.find((w) => ` ${t} `.includes(` ${w} `));
  if (hit) return { intent: "hot", reason: `pediu/perguntou: "${hit}"` };
  if (matchedKeyword) return { intent: "warm", reason: "comentou a palavra-chave" };
  if (COLD_TERMS.some((w) => ` ${t} `.includes(` ${w} `))) return { intent: "cold", reason: "só engajamento" };
  return { intent: "cold", reason: "sem sinal de interesse" };
}

export type FaqItem = { q: string; a: string };

/** Textarea "Pergunta | Resposta" (uma por linha) → lista. Máx. 12 (limite de botões da Meta, com o de falar com a pessoa). */
export function parseFaq(text: string): FaqItem[] {
  return text
    .split("\n")
    .map((l) => l.split("|"))
    .filter((p) => p.length >= 2)
    .map(([q, ...a]) => ({ q: q.trim(), a: a.join("|").trim() }))
    .filter((f) => f.q && f.a)
    .slice(0, 12);
}

export const HUMAN_PAYLOAD = "CAPTUR_HUMAN";

/** Botões de resposta rápida: perguntas frequentes + "Falar com @fulano". Títulos têm limite de 20 caracteres. */
export function buildQuickReplies(faq: FaqItem[], username: string | null) {
  const cut = (s: string) => (s.length > 20 ? s.slice(0, 19).trimEnd() + "…" : s);
  const buttons = faq.map((f, i) => ({ content_type: "text" as const, title: cut(f.q), payload: `CAPTUR_FAQ_${i}` }));
  buttons.push({ content_type: "text", title: cut(username ? `Falar com @${username}` : "Falar com a gente"), payload: HUMAN_PAYLOAD });
  return buttons;
}

/** "CAPTUR_FAQ_3" → 3 */
export function faqIndex(payload: string | null): number | null {
  const m = payload?.match(/^CAPTUR_FAQ_(\d+)$/);
  return m ? Number(m[1]) : null;
}

/** Janela de 24h da Meta para responder no Direct. */
export function insideMessagingWindow(lastUserMessageAt: string | null, now = Date.now()): boolean {
  return !!lastUserMessageAt && now - new Date(lastUserMessageAt).getTime() < 24 * 3600_000;
}
