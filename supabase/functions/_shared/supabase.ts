import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function env(name: string): string {
  const v = Deno.env.get(name);
  if (!v) throw new Error(`Variável de ambiente ${name} não configurada`);
  return v;
}

let _admin: SupabaseClient | null = null;
/** Cliente com service role: ignora RLS. Só usar dentro das edge functions. */
export function admin(): SupabaseClient {
  if (!_admin) {
    _admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return _admin;
}

/** Descobre o usuário logado pelo JWT do header Authorization. */
export async function userFromRequest(req: Request): Promise<{ id: string } | null> {
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const { data, error } = await admin().auth.getUser(auth.slice(7));
  if (error || !data.user) return null;
  return { id: data.user.id };
}

export async function log(entry: {
  ownerId?: string | null;
  accountId?: string | null;
  event: string;
  level?: "info" | "warn" | "error";
  details?: unknown;
}) {
  const { error } = await admin().from("automation_logs").insert({
    owner_id: entry.ownerId ?? null,
    account_id: entry.accountId ?? null,
    event: entry.event,
    level: entry.level ?? "info",
    details: entry.details ?? null,
  });
  if (error) console.error("automation_logs insert failed", error.message);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
