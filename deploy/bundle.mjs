import fs from "node:fs";
const root = process.argv[2] ?? new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const F = (p) => fs.readFileSync(`${root}/supabase/functions/${p}`, "utf8");
const strip = (s) => s.replace(/import\s*\{[^}]*\}\s*from\s*"\.\.?\/(_shared\/)?[^"]+";\n?/gs, "");
const shared = ["_shared/supabase.ts", "_shared/instagram.ts", "_shared/logic.ts", "_shared/mercadopago.ts", "_shared/intent.ts", "_shared/sales.ts"];
for (const fn of ["instagram-webhook", "instagram-oauth", "refresh-tokens", "payment-webhook", "seller-settings"]) {
  const parts = [
    `// CAPTUR — ${fn} (arquivo único, gerado de supabase/functions/ por deploy/bundle.mjs).`,
    `// Cole inteiro no editor de Edge Functions do Supabase, com o nome "${fn}".`,
    `// IMPORTANTE: desligue "Enforce JWT verification" nas configurações da função.`,
    "",
    ...shared.map((s) => `// ---- ${s}\n` + strip(F(s))),
    `// ---- ${fn}/index.ts\n` + strip(F(`${fn}/index.ts`)),
  ];
  fs.writeFileSync(`${root}/deploy/${fn}.ts`, parts.join("\n"));
}
