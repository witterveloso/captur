// Caixa de entrada do influencer (logado).
//   POST {action:"send", conversation_id, text}  → responde no Direct (dentro da janela de 24h da Meta)
//   POST {action:"set_state", conversation_id, state: "bot"|"human"|"closed"}
//   POST {action:"mark_read", conversation_id}

import { insideMessagingWindow } from "../_shared/logic.ts";
import { sendAndStore, type Account } from "../_shared/conversation.ts";
import { admin, corsHeaders, json, userFromRequest } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const user = await userFromRequest(req);
  if (!user) return json({ error: "Não autenticado" }, 401);
  const body = await req.json().catch(() => ({}));
  const db = admin();

  const { data: conv } = await db.from("conversations").select("*").eq("id", String(body.conversation_id ?? "")).maybeSingle();
  if (!conv || conv.owner_id !== user.id) return json({ error: "Conversa não encontrada" }, 404);

  switch (body.action) {
    case "send": {
      const text = String(body.text ?? "").trim();
      if (!text) return json({ error: "Escreva uma mensagem." }, 400);
      if (text.length > 1000) return json({ error: "Máximo de 1000 caracteres." }, 400);
      if (!insideMessagingWindow(conv.last_user_message_at)) {
        return json({ error: "A Meta só deixa responder até 24h depois da última mensagem da pessoa. Espere ela escrever de novo." }, 400);
      }
      const { data: account } = await db
        .from("ig_accounts")
        .select("id, owner_id, ig_user_id, access_token, status, username")
        .eq("id", conv.account_id)
        .single<Account>();
      if (!account || account.status !== "connected") return json({ error: "Reconecte a conta do Instagram." }, 400);
      const r = await sendAndStore(account, conv, text, { sender: "influencer" });
      if (!r.ok) return json({ error: r.body?.error?.message ?? "O Instagram recusou a mensagem." }, 502);
      await db.from("conversations").update({ state: "human", unread: 0 }).eq("id", conv.id);
      if (conv.lead_id) await db.from("leads").update({ status: "contacted" }).eq("id", conv.lead_id).in("status", ["new", "dm_sent", "replied"]);
      return json({ ok: true });
    }
    case "set_state": {
      const state = String(body.state ?? "");
      if (!["bot", "human", "closed"].includes(state)) return json({ error: "Estado inválido" }, 400);
      if (state === "bot" && !conv.campaign_id) return json({ error: "Esta conversa não veio de uma campanha: não há robô para devolver." }, 400);
      await db.from("conversations").update({ state }).eq("id", conv.id);
      return json({ ok: true });
    }
    case "mark_read": {
      await db.from("conversations").update({ unread: 0 }).eq("id", conv.id);
      return json({ ok: true });
    }
    default:
      return json({ error: "Ação desconhecida" }, 400);
  }
});
