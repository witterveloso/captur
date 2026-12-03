// Renova os tokens longos do Instagram (valem 60 dias) que vencem em até 15 dias.
// Chamado 1x por dia pelo pg_cron (veja README) com o header x-cron-secret.

import { refreshLongLived } from "../_shared/instagram.ts";
import { admin, env, json, log } from "../_shared/supabase.ts";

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
