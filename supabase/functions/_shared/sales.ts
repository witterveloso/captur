// Motor de vendas pela DM:
//   comentário → DM pedindo e-mail → (pessoa responde) → PIX copia-e-cola na DM
//   → Mercado Pago confirma → DM com o acesso + aviso assinado para o sistema de entrega.

import { asksForPixAgain, extractEmail, formatBRL, renderSaleMessage, type InboundMessage } from "./logic.ts";
import { sendMessage } from "./instagram.ts";
import { createPixPayment, getPayment } from "./mercadopago.ts";
import { classifyIntent } from "./intent.ts";
import { admin, env, log } from "./supabase.ts";

const PIX_TTL_MIN = 60;

export type Account = { id: string; owner_id: string; ig_user_id: string; access_token: string; status: string };
export type Product = {
  id: string;
  owner_id: string;
  name: string;
  price_cents: number;
  delivery_message: string;
  delivery_url: string | null;
  delivery_webhook_url: string | null;
  active: boolean;
};

async function dm(account: Account, igsid: string, text: string) {
  const r = await sendMessage({ token: account.access_token, igUserId: account.ig_user_id, recipientId: igsid, text });
  if (!r.ok) {
    await log({ ownerId: account.owner_id, accountId: account.id, event: "dm_send_failed", level: "error", details: { igsid, response: r.body } });
  }
  return r;
}

/** Chamado depois da private reply de uma campanha de venda: abre a conversa no funil. */
export async function startSaleConversation(opts: {
  account: Account;
  igsid: string;
  username: string | null;
  campaignId: string;
  productId: string;
  leadId: string;
}) {
  await admin()
    .from("conversations")
    .upsert(
      {
        owner_id: opts.account.owner_id,
        account_id: opts.account.id,
        igsid: opts.igsid,
        username: opts.username,
        campaign_id: opts.campaignId,
        product_id: opts.productId,
        lead_id: opts.leadId,
        state: "awaiting_email",
      },
      { onConflict: "account_id,igsid" },
    );
}

async function sendPix(account: Account, igsid: string, order: { pix_copy_paste: string; pix_ticket_url: string | null; amount_cents: number; product_name: string }) {
  await dm(
    account,
    igsid,
    `Prontinho! 🎉 Seu PIX de ${formatBRL(order.amount_cents)} para ${order.product_name} está aqui embaixo.\n\n` +
      `1. Copie o código da próxima mensagem\n2. No app do seu banco, escolha PIX → Copia e Cola\n3. Pague e o acesso chega aqui na hora ✅` +
      (order.pix_ticket_url ? `\n\nSe preferir o QR Code: ${order.pix_ticket_url}` : ""),
  );
  // código sozinho numa mensagem: no celular é só segurar e copiar
  await dm(account, igsid, order.pix_copy_paste);
}

async function createOrder(account: Account, conv: any, product: Product, email: string) {
  const db = admin();
  const { data: settings } = await db.from("seller_settings").select("mp_access_token").eq("owner_id", account.owner_id).maybeSingle();
  if (!settings?.mp_access_token) {
    await log({ ownerId: account.owner_id, accountId: account.id, event: "sale_no_payment_account", level: "error", details: { igsid: conv.igsid } });
    await dm(account, conv.igsid, "Anotei seu e-mail! 🙌 Em instantes alguém da equipe te chama aqui para finalizar.");
    return null;
  }

  const expiresAt = new Date(Date.now() + PIX_TTL_MIN * 60_000);
  const { data: order, error } = await db
    .from("orders")
    .insert({
      owner_id: account.owner_id,
      account_id: account.id,
      conversation_id: conv.id,
      campaign_id: conv.campaign_id,
      product_id: product.id,
      lead_id: conv.lead_id,
      igsid: conv.igsid,
      username: conv.username,
      email,
      product_name: product.name,
      amount_cents: product.price_cents,
      expires_at: expiresAt.toISOString(),
    })
    .select("*")
    .single();
  if (error || !order) {
    await log({ ownerId: account.owner_id, event: "order_create_failed", level: "error", details: { error: error?.message } });
    return null;
  }

  const pay = await createPixPayment({
    token: settings.mp_access_token,
    orderId: order.id,
    amountCents: product.price_cents,
    description: product.name,
    payerEmail: email,
    notificationUrl: `${env("SUPABASE_URL")}/functions/v1/payment-webhook?order=${order.id}`,
    expiresAt,
  });
  const td = pay.body?.point_of_interaction?.transaction_data;
  if (!pay.ok || !td?.qr_code) {
    await db.from("orders").update({ status: "error", delivery_error: pay.body?.message ?? `HTTP ${pay.status}` }).eq("id", order.id);
    await log({ ownerId: account.owner_id, accountId: account.id, event: "pix_create_failed", level: "error", details: { order_id: order.id, http_status: pay.status, response: pay.body } });
    await dm(account, conv.igsid, "Tive um probleminha para gerar seu PIX 😕 Já avisei a equipe e alguém te chama aqui em instantes.");
    return null;
  }

  const { data: updated } = await db
    .from("orders")
    .update({ provider_payment_id: String(pay.body.id), pix_copy_paste: td.qr_code, pix_ticket_url: td.ticket_url ?? null })
    .eq("id", order.id)
    .select("*")
    .single();
  return updated;
}

/** Mensagem recebida no Direct: avança o funil da pessoa, se ela estiver num. */
export async function handleInboundMessage(m: InboundMessage) {
  const db = admin();
  const { data: account } = await db
    .from("ig_accounts")
    .select("id, owner_id, ig_user_id, access_token, status")
    .eq("ig_user_id", m.accountIgId)
    .maybeSingle<Account>();
  if (!account) return;

  const { data: conv } = await db.from("conversations").select("*").eq("account_id", account.id).eq("igsid", m.senderId).maybeSingle();

  // Idempotência
  const { data: ins } = await db
    .from("inbound_messages")
    .upsert({ mid: m.mid, owner_id: account.owner_id, conversation_id: conv?.id ?? null, text: m.text }, { onConflict: "mid", ignoreDuplicates: true })
    .select("mid");
  if (!ins || ins.length === 0) return;

  if (!conv) return; // conversa fora de campanha de venda: fica para atendimento humano
  await db.from("conversations").update({ last_user_message_at: new Date().toISOString() }).eq("id", conv.id);

  const { data: product } = conv.product_id
    ? await db.from("products").select("*").eq("id", conv.product_id).maybeSingle<Product>()
    : { data: null };

  // Intenção de compra atualizada a cada mensagem
  if (conv.lead_id) {
    const intent = await classifyIntent({ text: m.text, product: product?.name, matchedKeyword: true });
    await db.from("leads").update({ intent: intent.intent, intent_reason: intent.reason }).eq("id", conv.lead_id);
  }

  if (!product || !product.active) return;

  if (conv.state === "awaiting_email") {
    const email = extractEmail(m.text);
    if (!email) {
      await dm(account, conv.igsid, "Para eu gerar seu PIX, me manda só o seu e-mail aqui 🙂 (ex.: nome@gmail.com)");
      return;
    }
    await db.from("conversations").update({ email, state: "awaiting_payment" }).eq("id", conv.id);
    if (conv.lead_id) await db.from("leads").update({ email, status: "awaiting_payment" }).eq("id", conv.lead_id);
    const order = await createOrder(account, conv, product, email);
    if (order) await sendPix(account, conv.igsid, order);
    return;
  }

  if (conv.state === "awaiting_payment") {
    const newEmail = extractEmail(m.text);
    const { data: last } = await db
      .from("orders")
      .select("*")
      .eq("conversation_id", conv.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const expired = !last || last.status !== "pending" || (last.expires_at && new Date(last.expires_at) < new Date());

    if (newEmail || expired) {
      const email = newEmail ?? conv.email;
      if (newEmail) await db.from("conversations").update({ email }).eq("id", conv.id);
      if (last?.status === "pending") await db.from("orders").update({ status: "cancelled" }).eq("id", last.id);
      const order = await createOrder(account, { ...conv, email }, product, email);
      if (order) await sendPix(account, conv.igsid, order);
      return;
    }
    if (asksForPixAgain(m.text)) {
      await sendPix(account, conv.igsid, last);
      return;
    }
    await dm(account, conv.igsid, "Assim que o PIX cair eu te mando o acesso aqui mesmo 😉 Se precisar do código de novo, é só escrever \"pix\".");
  }
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Confere o pagamento direto no Mercado Pago (nunca confia no aviso) e, se aprovado,
 * entrega: DM com o acesso + aviso assinado para o sistema de entrega.
 */
export async function confirmOrder(orderId: string, paymentId: string | null) {
  const db = admin();
  const { data: order } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (!order) return { ok: false, reason: "order_not_found" };
  if (order.status === "approved") return { ok: true, reason: "already_approved" };

  const { data: settings } = await db.from("seller_settings").select("mp_access_token, webhook_secret").eq("owner_id", order.owner_id).maybeSingle();
  if (!settings?.mp_access_token) return { ok: false, reason: "no_token" };

  const pid = order.provider_payment_id ?? paymentId;
  if (!pid) return { ok: false, reason: "no_payment_id" };
  const pay = await getPayment(settings.mp_access_token, pid);
  if (!pay.ok) return { ok: false, reason: `mp_http_${pay.status}` };
  if (pay.body.external_reference !== order.id) {
    await log({ ownerId: order.owner_id, event: "payment_reference_mismatch", level: "warn", details: { order_id: order.id, payment_id: pid } });
    return { ok: false, reason: "reference_mismatch" };
  }

  if (pay.body.status === "cancelled" || pay.body.status === "rejected") {
    await db.from("orders").update({ status: pay.body.status === "cancelled" ? "expired" : "cancelled" }).eq("id", order.id).eq("status", "pending");
    return { ok: true, reason: pay.body.status };
  }
  if (pay.body.status === "refunded" || pay.body.status === "charged_back") {
    await db.from("orders").update({ status: "refunded" }).eq("id", order.id);
    return { ok: true, reason: "refunded" };
  }
  if (pay.body.status !== "approved") return { ok: true, reason: pay.body.status };

  // Marca como pago só uma vez (evita entrega dupla se dois avisos chegarem juntos)
  const { data: claimed } = await db
    .from("orders")
    .update({ status: "approved", paid_at: new Date().toISOString() })
    .eq("id", order.id)
    .neq("status", "approved")
    .select("id");
  if (!claimed || claimed.length === 0) return { ok: true, reason: "already_approved" };

  const { data: account } = await db.from("ig_accounts").select("id, owner_id, ig_user_id, access_token, status").eq("id", order.account_id).maybeSingle<Account>();
  const { data: product } = order.product_id ? await db.from("products").select("*").eq("id", order.product_id).maybeSingle<Product>() : { data: null };

  if (order.conversation_id) await db.from("conversations").update({ state: "paid" }).eq("id", order.conversation_id);
  if (order.lead_id) {
    const { data: lead } = await db.from("leads").select("revenue_cents").eq("id", order.lead_id).maybeSingle();
    await db
      .from("leads")
      .update({ status: "converted", intent: "hot", revenue_cents: (lead?.revenue_cents ?? 0) + order.amount_cents })
      .eq("id", order.lead_id);
  }

  const patch: Record<string, unknown> = {};

  // 1) DM com o acesso
  if (account && product) {
    const text = renderSaleMessage(product.delivery_message, {
      username: order.username,
      produto: product.name,
      link: product.delivery_url,
      precoCents: order.amount_cents,
    });
    const sent = await dm(account, order.igsid, text);
    if (sent.ok) patch.delivered_at = new Date().toISOString();
    else patch.delivery_error = sent.body?.error?.message ?? "Falha ao enviar a DM de entrega";
  }

  // 2) Aviso para o sistema de entrega (a plataforma do vendedor libera o acesso para o e-mail)
  if (product?.delivery_webhook_url) {
    const body = JSON.stringify({
      event: "order.paid",
      order_id: order.id,
      email: order.email,
      instagram_username: order.username,
      product_id: product.id,
      product_name: product.name,
      amount_cents: order.amount_cents,
      paid_at: new Date().toISOString(),
    });
    try {
      const res = await fetch(product.delivery_webhook_url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Captur-Signature": `sha256=${await hmacHex(settings.webhook_secret, body)}` },
        body,
      });
      patch.webhook_status = res.ok ? "sent" : "failed";
      if (!res.ok) patch.delivery_error = `${patch.delivery_error ? `${patch.delivery_error}; ` : ""}webhook HTTP ${res.status}`;
    } catch (e) {
      patch.webhook_status = "failed";
      patch.delivery_error = `${patch.delivery_error ? `${patch.delivery_error}; ` : ""}webhook: ${String(e)}`;
    }
  }

  if (Object.keys(patch).length) await db.from("orders").update(patch).eq("id", order.id);
  await log({ ownerId: order.owner_id, accountId: order.account_id, event: "order_paid", details: { order_id: order.id, amount_cents: order.amount_cents, ...patch } });
  return { ok: true, reason: "approved" };
}
