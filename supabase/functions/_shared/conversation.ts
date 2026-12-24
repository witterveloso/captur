// Motor de conversa no Direct (estilo ManyChat) + histórico para a caixa de entrada.
//
//   comentário  → DM de abertura (private reply)               state: awaiting_reply
//   seguidor responde → mensagem com o link + botões            state: bot (ou awaiting_email)
//   botão de pergunta frequente → resposta cadastrada
//   botão "Falar com @influencer" / IA não sabe → influencer assume   state: human
//   pergunta livre → IA responde com as informações da campanha (se ligada)
//
// Também dispara por palavra-chave no Direct e por resposta/menção em story.

import {
  buildQuickReplies,
  extractEmail,
  faqIndex,
  HUMAN_PAYLOAD,
  matchCampaign,
  renderMessage,
  type FaqItem,
  type InboundMessage,
} from "./logic.ts";
import { sendMessage } from "./instagram.ts";
import { aiReply, classifyIntent } from "./intent.ts";
import { admin, log } from "./supabase.ts";

export type Account = { id: string; owner_id: string; ig_user_id: string; access_token: string; status: string; username: string | null };

export type Campaign = {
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
  reply_message: string | null;
  faq: FaqItem[];
  ask_email: boolean;
  dm_trigger: boolean;
  story_trigger: boolean;
  ai_enabled: boolean;
  ai_context: string | null;
  created_at: string;
};

type Conversation = {
  id: string;
  owner_id: string;
  account_id: string;
  igsid: string;
  username: string | null;
  campaign_id: string | null;
  lead_id: string | null;
  state: string;
  email: string | null;
};

const DEFAULT_REPLY = "Aqui está 👉 {{link}}\n\nFicou com alguma dúvida? Toca numa opção aqui embaixo 👇";
const ASK_EMAIL = "Quer receber as novidades em primeira mão? Me manda seu e-mail 💌 (se não quiser, é só ignorar)";
const HANDOFF = (u: string | null) => `Já avisei ${u ? `a @${u}` : "a equipe"}! Logo mais ela te responde aqui 💬`;

const preview = (t: string) => (t.length > 120 ? t.slice(0, 119) + "…" : t);

/** Guarda uma mensagem no histórico (ignora se a Meta reenviar ou mandar o eco de algo já salvo). */
async function storeMessage(conv: Conversation, msg: { mid: string | null; direction: "in" | "out"; sender: string; text: string }) {
  const db = admin();
  const row = { mid: msg.mid, owner_id: conv.owner_id, conversation_id: conv.id, direction: msg.direction, sender: msg.sender, text: msg.text };
  const { data } = msg.mid
    ? await db.from("messages").upsert(row, { onConflict: "mid", ignoreDuplicates: true }).select("id")
    : await db.from("messages").insert(row).select("id");
  return !!data && data.length > 0;
}

async function touch(conv: Conversation, text: string, fromFollower: boolean) {
  const db = admin();
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { last_message_at: now, last_message_preview: preview(text) };
  if (fromFollower) {
    patch.last_user_message_at = now;
    const { data } = await db.from("conversations").select("unread").eq("id", conv.id).single();
    patch.unread = (data?.unread ?? 0) + 1;
  }
  await db.from("conversations").update(patch).eq("id", conv.id);
}

/** Envia uma mensagem do robô (ou do influencer) e guarda no histórico. */
export async function sendAndStore(
  account: Account,
  conv: Conversation,
  text: string,
  opts: { sender?: "bot" | "influencer"; quickReplies?: ReturnType<typeof buildQuickReplies> } = {},
) {
  const r = await sendMessage({ token: account.access_token, igUserId: account.ig_user_id, recipientId: conv.igsid, text, quickReplies: opts.quickReplies });
  if (r.ok) {
    await storeMessage(conv, { mid: r.body.message_id ?? null, direction: "out", sender: opts.sender ?? "bot", text });
    await touch(conv, text, false);
  } else {
    await log({ ownerId: account.owner_id, accountId: account.id, event: "dm_send_failed", level: "error", details: { igsid: conv.igsid, response: r.body } });
    if (r.body?.error?.code === 190) await admin().from("ig_accounts").update({ status: "expired" }).eq("id", account.id);
  }
  return r;
}

async function setState(conv: Conversation, state: string, extra: Record<string, unknown> = {}) {
  conv.state = state;
  await admin().from("conversations").update({ state, ...extra }).eq("id", conv.id);
}

/** Passo 2 do fluxo: link + botões; depois, se a campanha pedir, o e-mail. */
async function sendMainStep(account: Account, conv: Conversation, campaign: Campaign) {
  const text = renderMessage(campaign.reply_message?.trim() || DEFAULT_REPLY, { username: conv.username, link: campaign.link_url });
  await sendAndStore(account, conv, text, { quickReplies: buildQuickReplies(campaign.faq ?? [], account.username) });
  if (campaign.ask_email && !conv.email) {
    await sendAndStore(account, conv, ASK_EMAIL);
    await setState(conv, "awaiting_email");
  } else {
    await setState(conv, "bot");
  }
  if (conv.lead_id) await admin().from("leads").update({ status: "replied" }).eq("id", conv.lead_id).in("status", ["new", "dm_sent"]);
}

async function upsertLead(account: Account, campaign: Campaign, igsid: string, username: string | null, text: string) {
  const db = admin();
  const { data: existing } = await db.from("leads").select("id, interactions").eq("campaign_id", campaign.id).eq("ig_scoped_id", igsid).maybeSingle();
  if (existing) {
    await db.from("leads").update({ username, last_comment: text, interactions: (existing.interactions ?? 1) + 1 }).eq("id", existing.id);
    return existing.id as string;
  }
  const { data } = await db
    .from("leads")
    .insert({ owner_id: account.owner_id, account_id: account.id, campaign_id: campaign.id, ig_scoped_id: igsid, username, last_comment: text, status: "replied" })
    .select("id")
    .single();
  return (data?.id as string) ?? null;
}

async function getOrCreateConversation(account: Account, igsid: string, defaults: Partial<Conversation>): Promise<Conversation> {
  const db = admin();
  const { data: found } = await db.from("conversations").select("*").eq("account_id", account.id).eq("igsid", igsid).maybeSingle<Conversation>();
  if (found) return found;
  const { data, error } = await db
    .from("conversations")
    .upsert({ owner_id: account.owner_id, account_id: account.id, igsid, ...defaults }, { onConflict: "account_id,igsid" })
    .select("*")
    .single<Conversation>();
  if (error || !data) throw new Error(`conversation: ${error?.message}`);
  return data;
}

/** Chamado pelo webhook depois que a DM de abertura (private reply) saiu. */
export async function startFromComment(opts: {
  account: Account;
  igsid: string;
  username: string | null;
  campaign: Campaign;
  leadId: string;
  openerText: string;
  openerMid: string | null;
}) {
  const conv = await getOrCreateConversation(opts.account, opts.igsid, {
    username: opts.username,
    campaign_id: opts.campaign.id,
    lead_id: opts.leadId,
    state: "awaiting_reply",
  });
  // Se o influencer está conversando com a pessoa, não atropela.
  if (conv.state !== "human") {
    await admin()
      .from("conversations")
      .update({ username: opts.username ?? conv.username, campaign_id: opts.campaign.id, lead_id: opts.leadId, state: "awaiting_reply" })
      .eq("id", conv.id);
  }
  await storeMessage(conv, { mid: opts.openerMid, direction: "out", sender: "bot", text: opts.openerText });
  await touch(conv, opts.openerText, false);
}

/** Mensagem do Direct (do seguidor ou eco do que a conta mandou). */
export async function handleInboundMessage(m: InboundMessage) {
  const db = admin();
  const { data: account } = await db
    .from("ig_accounts")
    .select("id, owner_id, ig_user_id, access_token, status, username")
    .eq("ig_user_id", m.accountIgId)
    .maybeSingle<Account>();
  if (!account) return;

  // Eco: o influencer respondeu pelo app do Instagram. Guarda no histórico e o robô sai da conversa.
  if (m.isEcho) {
    const { data: conv } = await db.from("conversations").select("*").eq("account_id", account.id).eq("igsid", m.followerId).maybeSingle<Conversation>();
    if (!conv) return;
    const isNew = await storeMessage(conv, { mid: m.mid, direction: "out", sender: "influencer", text: m.text });
    if (isNew) {
      await touch(conv, m.text, false);
      if (conv.state !== "closed") await setState(conv, "human");
    }
    return;
  }

  const shown = m.text || (m.story === "mention" ? "📷 marcou você num story" : "📷 respondeu seu story");
  let conv = (await db.from("conversations").select("*").eq("account_id", account.id).eq("igsid", m.followerId).maybeSingle<Conversation>()).data;

  // Primeira mensagem dessa pessoa: vê se dispara alguma campanha (palavra-chave no Direct ou story).
  let triggered: Campaign | null = null;
  if (!conv || !conv.campaign_id || conv.state === "closed") {
    const { data: campaigns } = await db.from("campaigns").select("*").eq("account_id", account.id).eq("active", true).returns<Campaign[]>();
    const list = campaigns ?? [];
    if (m.story) {
      triggered = list.filter((c) => c.story_trigger).sort((a, b) => b.priority - a.priority)[0] ?? null;
    } else if (m.text) {
      triggered = matchCampaign(list.filter((c) => c.dm_trigger), { text: m.text, mediaId: null })?.campaign ?? null;
    }
  }

  conv ??= await getOrCreateConversation(account, m.followerId, { state: triggered ? "awaiting_reply" : "human" });
  const isNew = await storeMessage(conv, { mid: m.mid, direction: "in", sender: "follower", text: shown });
  if (!isNew) return; // a Meta reenviou
  await touch(conv, shown, true);

  if (triggered) {
    const leadId = await upsertLead(account, triggered, m.followerId, conv.username, shown);
    await setState(conv, "awaiting_reply", { campaign_id: triggered.id, lead_id: leadId });
    conv.campaign_id = triggered.id;
    conv.lead_id = leadId;
  } else if (conv.state === "closed") {
    await setState(conv, "human");
  }

  const campaign = conv.campaign_id
    ? (await db.from("campaigns").select("*").eq("id", conv.campaign_id).maybeSingle<Campaign>()).data
    : null;

  // Interesse no produto (IA ou regra)
  if (conv.lead_id && m.text) {
    const intent = await classifyIntent({ text: m.text, product: campaign?.ai_context ?? campaign?.name, matchedKeyword: true });
    await db.from("leads").update({ intent: intent.intent, intent_reason: intent.reason }).eq("id", conv.lead_id);
  }

  if (!campaign || conv.state === "human") return; // caixa de entrada do influencer

  // Botão "Falar com @influencer"
  if (m.quickReply === HUMAN_PAYLOAD) {
    await sendAndStore(account, conv, HANDOFF(account.username));
    await setState(conv, "human");
    if (conv.lead_id) await db.from("leads").update({ status: "contacted" }).eq("id", conv.lead_id);
    return;
  }

  // Botão de pergunta frequente
  const fi = faqIndex(m.quickReply);
  if (fi != null && campaign.faq?.[fi]) {
    const answer = renderMessage(campaign.faq[fi].a, { username: conv.username, link: campaign.link_url });
    await sendAndStore(account, conv, answer, { quickReplies: buildQuickReplies(campaign.faq, account.username) });
    return;
  }

  switch (conv.state) {
    case "awaiting_reply":
      // Campanha em 2 etapas: agora vai o link com os botões. Em 1 etapa o link já foi; segue a conversa.
      if (campaign.reply_message?.trim()) await sendMainStep(account, conv, campaign);
      else {
        await setState(conv, "bot");
        await answerFreeText(account, conv, campaign);
      }
      return;

    case "awaiting_email":
    case "awaiting_email_retry": {
      const email = extractEmail(m.text);
      if (email) {
        await setState(conv, "bot", { email });
        if (conv.lead_id) await db.from("leads").update({ email }).eq("id", conv.lead_id);
        await sendAndStore(account, conv, "Anotado! 💛 Qualquer dúvida, é só chamar aqui.", { quickReplies: buildQuickReplies(campaign.faq ?? [], account.username) });
        return;
      }
      // Não mandou e-mail: talvez seja uma pergunta. Segue sem e-mail.
      await setState(conv, "bot");
      await answerFreeText(account, conv, campaign);
      return;
    }

    case "bot":
      await answerFreeText(account, conv, campaign);
      return;
  }
}

/** Pergunta livre: IA responde com as informações da campanha, ou o influencer assume. */
async function answerFreeText(account: Account, conv: Conversation, campaign: Campaign) {
  const db = admin();
  if (campaign.ai_enabled) {
    const { data: history } = await db
      .from("messages")
      .select("sender, text")
      .eq("conversation_id", conv.id)
      .order("created_at", { ascending: false })
      .limit(12);
    const r = await aiReply({
      influencer: account.username,
      context: campaign.ai_context,
      link: campaign.link_url,
      faq: campaign.faq ?? [],
      history: (history ?? []).reverse(),
    });
    if (r) {
      await sendAndStore(account, conv, r.reply, { quickReplies: r.handoff ? undefined : buildQuickReplies(campaign.faq ?? [], account.username) });
      if (r.handoff) {
        await setState(conv, "human");
        if (conv.lead_id) await db.from("leads").update({ status: "contacted" }).eq("id", conv.lead_id);
      }
      return;
    }
  }
  // Sem IA: o robô fica quieto e a conversa vai para a caixa de entrada do influencer.
  await setState(conv, "human");
}
