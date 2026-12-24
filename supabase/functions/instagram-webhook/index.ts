// Webhook do Instagram (comentários → DM automática + resposta pública).
//
//   GET  → handshake de verificação da Meta (hub.challenge)
//   POST → eventos; valida X-Hub-Signature-256, responde 200 na hora
//          e processa em segundo plano.

import {
  extractComments,
  extractMessages,
  matchCampaign,
  pickPublicReply,
  renderMessage,
  renderSaleMessage,
  verifyMetaSignature,
  type CommentEvent,
} from "../_shared/logic.ts";
import { classifyIntent } from "../_shared/intent.ts";
import { handleInboundMessage, startSaleConversation, type Account, type Product } from "../_shared/sales.ts";
import { replyToComment, sendPrivateReply } from "../_shared/instagram.ts";
import { admin, corsHeaders, env, log } from "../_shared/supabase.ts";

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
  product_id: string | null;
  created_at: string;
};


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

  // Produto (campanha de venda)
  const { data: product } = campaign.product_id
    ? await db.from("products").select("*").eq("id", campaign.product_id).eq("active", true).maybeSingle<Product>()
    : { data: null };

  // Intenção de compra (IA, com regra simples de reserva)
  const intent = await classifyIntent({ text: c.text, product: product?.name, matchedKeyword: keyword != null || campaign.match_mode === "any" });
  await db.from("leads").update({ intent: intent.intent, intent_reason: intent.reason }).eq("id", leadId);

  // 1) DM (private reply)
  const text = product
    ? renderSaleMessage(campaign.dm_message, { username: c.fromUsername, link: campaign.link_url, produto: product.name, precoCents: product.price_cents })
    : renderMessage(campaign.dm_message, { username: c.fromUsername, link: campaign.link_url });
  const dm = await sendPrivateReply({ token: account.access_token, igUserId: account.ig_user_id, commentId: c.commentId, text });

  const patch: Record<string, unknown> = { campaign_id: campaign.id, matched_keyword: keyword };
  if (dm.ok) {
    patch.status = "dm_sent";
    await db.from("leads").update({ status: "dm_sent", dm_sent_at: new Date().toISOString() }).eq("id", leadId);
    // Venda: a resposta privada devolve o ID da pessoa no Direct; a conversa entra no funil
    if (product && dm.body.recipient_id) {
      await startSaleConversation({
        account,
        igsid: String(dm.body.recipient_id),
        username: c.fromUsername,
        campaignId: campaign.id,
        productId: product.id,
        leadId,
      });
    }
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
  for (const m of extractMessages(payload)) {
    try {
      await handleInboundMessage(m);
    } catch (e) {
      console.error("handleInboundMessage failed", e);
      await log({ event: "message_processing_error", level: "error", details: { mid: m.mid, error: String(e) } });
    }
  }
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
