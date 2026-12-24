// Avisos de pagamento do Mercado Pago.
// O aviso só diz "algo mudou no pagamento X": o status real é sempre conferido
// direto na API do Mercado Pago com o token do vendedor (confirmOrder).

import { confirmOrder } from "../_shared/sales.ts";
import { json, log } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const orderId = url.searchParams.get("order");
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    /* alguns avisos vêm só na query string */
  }

  // Formatos aceitos: {type:"payment", data:{id}} | ?type=payment&data.id= | ?topic=payment&id=
  const type = body?.type ?? body?.topic ?? url.searchParams.get("type") ?? url.searchParams.get("topic");
  const paymentId = String(body?.data?.id ?? url.searchParams.get("data.id") ?? url.searchParams.get("id") ?? "") || null;

  if (!orderId) return json({ ok: true, ignored: "sem order" });
  if (type && type !== "payment") return json({ ok: true, ignored: type });

  try {
    const result = await confirmOrder(orderId, paymentId);
    return json(result);
  } catch (e) {
    console.error("payment-webhook error", e);
    await log({ event: "payment_webhook_error", level: "error", details: { order_id: orderId, error: String(e) } });
    // 500 faz o Mercado Pago tentar de novo mais tarde
    return json({ ok: false }, 500);
  }
});
