// Configuração de pagamento do vendedor (logado).
//   POST {action:"save_mp_token", token}  → valida no Mercado Pago e guarda (o token nunca volta ao navegador)
//   POST {action:"remove_mp_token"}
//   POST {action:"rotate_webhook_secret"}
//   POST {action:"recheck_order", order_id} → confere de novo um pedido no Mercado Pago

import { getMpAccount } from "../_shared/mercadopago.ts";
import { confirmOrder } from "../_shared/sales.ts";
import { admin, corsHeaders, json, userFromRequest } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const user = await userFromRequest(req);
  if (!user) return json({ error: "Não autenticado" }, 401);
  const body = await req.json().catch(() => ({}));
  const db = admin();

  switch (body.action) {
    case "save_mp_token": {
      const token = String(body.token ?? "").trim();
      if (!token.startsWith("APP_USR-") && !token.startsWith("TEST-")) {
        return json({ error: "Isso não parece um Access Token do Mercado Pago (começa com APP_USR-)." }, 400);
      }
      const me = await getMpAccount(token);
      if (!me.ok) return json({ error: "O Mercado Pago recusou esse token. Confira se copiou o Access Token de produção." }, 400);
      const { error } = await db.from("seller_settings").upsert(
        { owner_id: user.id, mp_access_token: token, mp_user_id: String(me.body.id), mp_nickname: me.body.nickname, updated_at: new Date().toISOString() },
        { onConflict: "owner_id" },
      );
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true, nickname: me.body.nickname });
    }
    case "remove_mp_token": {
      await db.from("seller_settings").update({ mp_access_token: null, mp_user_id: null, mp_nickname: null }).eq("owner_id", user.id);
      return json({ ok: true });
    }
    case "rotate_webhook_secret": {
      const secret = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
      await db.from("seller_settings").upsert({ owner_id: user.id, webhook_secret: secret }, { onConflict: "owner_id" });
      return json({ ok: true });
    }
    case "recheck_order": {
      const { data: order } = await db.from("orders").select("id, owner_id").eq("id", String(body.order_id ?? "")).maybeSingle();
      if (!order || order.owner_id !== user.id) return json({ error: "Pedido não encontrado" }, 404);
      return json(await confirmOrder(order.id, null));
    }
    default:
      return json({ error: "Ação desconhecida" }, 400);
  }
});
