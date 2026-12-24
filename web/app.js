import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// Comentários vêm de qualquer pessoa no Instagram: sempre escapar antes de pôr no HTML.
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDate = (d) => (d ? new Date(d).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—");

const state = { accounts: [], campaigns: [], products: [], selectedMedia: new Set() };
const brl = (cents) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function banner(text, isError = false) {
  const b = $("#banner");
  b.textContent = text;
  b.classList.toggle("err", isError);
  b.hidden = !text;
}

async function callFn(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return data;
}

// ---------------------------------------------------------------- auth
async function renderAuth() {
  const { data: { session } } = await sb.auth.getSession();
  $("#auth-view").hidden = !!session;
  $("#app-view").hidden = !session;
  if (session) await bootApp();
}

$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const { error } = await sb.auth.signInWithPassword({ email: f.get("email"), password: f.get("password") });
  $("#auth-msg").textContent = error ? error.message : "";
});
$("#signup-btn").addEventListener("click", async () => {
  const f = new FormData($("#auth-form"));
  if (!$("#auth-form").reportValidity()) return;
  const { error } = await sb.auth.signUp({ email: f.get("email"), password: f.get("password") });
  $("#auth-msg").textContent = error ? error.message : "Conta criada. Se pedirem, confirme pelo e-mail e entre.";
});
$("#logout-btn").addEventListener("click", () => sb.auth.signOut());
sb.auth.onAuthStateChange((evt) => { if (evt === "SIGNED_IN" || evt === "SIGNED_OUT") renderAuth(); });

// ---------------------------------------------------------------- tabs
$$(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    $$(".tab").forEach((x) => x.classList.toggle("active", x === t));
    $$(".tab-panel").forEach((p) => (p.hidden = p.id !== `tab-${t.dataset.tab}`));
    if (t.dataset.tab === "leads") loadLeads();
    if (t.dataset.tab === "activity") loadActivity();
    if (t.dataset.tab === "sales") loadSales();
    if (t.dataset.tab === "products") loadProducts();
    if (t.dataset.tab === "payments") loadPayments();
  }),
);

// ---------------------------------------------------------------- boot
let booted = false;
async function bootApp() {
  if (booted) return;
  booted = true;

  // Retorno do OAuth do Instagram
  const qs = new URLSearchParams(location.search);
  if (qs.get("ig") === "connected") banner(`Instagram @${qs.get("username") ?? ""} conectado! Agora crie uma campanha.`);
  if (qs.get("ig") === "error") banner(`Não foi possível conectar o Instagram: ${qs.get("msg") ?? "erro"}`, true);
  if (qs.has("ig")) history.replaceState(null, "", location.pathname);

  await loadAccounts();
  await loadProducts();
  await loadCampaigns();
  if (state.accounts.length === 0) $('[data-tab="accounts"]').click();
}

// ---------------------------------------------------------------- accounts
async function loadAccounts() {
  const { data, error } = await sb.from("ig_accounts_public").select("*").order("created_at");
  if (error) return banner(error.message, true);
  state.accounts = data;
  $("#account-list").innerHTML = data.length
    ? data
        .map((a) => {
          const exp = a.token_expires_at ? fmtDate(a.token_expires_at) : "—";
          const st = a.status === "connected" ? "ok" : "err";
          return `<div class="card item">
            <div>
              <b>@${esc(a.username)}</b>
              <div class="meta">
                <span class="pill ${st}">${a.status === "connected" ? "conectada" : esc(a.status)}</span>
                <span class="pill ${a.webhook_subscribed ? "ok" : "warn"}">${a.webhook_subscribed ? "recebendo comentários" : "webhook não assinado"}</span>
                <span class="pill">token até ${esc(exp)}</span>
              </div>
              ${a.last_error ? `<p class="msg">${esc(a.last_error)}</p>` : ""}
            </div>
            <div class="row">
              <button data-resub="${a.id}">Reassinar webhook</button>
              <button data-reconnect>Reconectar</button>
              <button class="danger" data-disconnect="${a.id}">Desconectar</button>
            </div>
          </div>`;
        })
        .join("")
    : `<p class="muted">Nenhuma conta conectada ainda.</p>`;
}

async function connectInstagram() {
  try {
    const { url } = await callFn("instagram-oauth", { action: "start" });
    location.href = url;
  } catch (e) {
    banner(e.message, true);
  }
}
$("#connect-ig-btn").addEventListener("click", connectInstagram);
$("#account-list").addEventListener("click", async (e) => {
  const t = e.target;
  if (t.matches("[data-reconnect]")) return connectInstagram();
  if (t.dataset.resub) {
    try {
      const r = await callFn("instagram-oauth", { action: "resubscribe", account_id: t.dataset.resub });
      banner(r.ok ? "Webhook assinado." : `Falhou: ${JSON.stringify(r.response)}`, !r.ok);
    } catch (err) { banner(err.message, true); }
    return loadAccounts();
  }
  if (t.dataset.disconnect && confirm("Desconectar esta conta? As campanhas dela serão apagadas.")) {
    const { error } = await sb.from("ig_accounts").delete().eq("id", t.dataset.disconnect);
    if (error) banner(error.message, true);
    await loadAccounts();
    await loadCampaigns();
  }
});

// ---------------------------------------------------------------- campaigns
async function loadCampaigns() {
  const [{ data: campaigns, error }, { data: leads }, { data: events }] = await Promise.all([
    sb.from("campaigns").select("*").order("created_at", { ascending: false }),
    sb.from("leads").select("campaign_id, status"),
    sb.from("comment_events").select("status").gte("created_at", new Date(Date.now() - 7 * 864e5).toISOString()),
  ]);
  if (error) return banner(error.message, true);
  state.campaigns = campaigns;

  const byCampaign = {};
  for (const l of leads ?? []) {
    const s = (byCampaign[l.campaign_id] ??= { total: 0, sent: 0 });
    s.total++;
    if (l.status !== "new" && l.status !== "dm_failed") s.sent++;
  }
  const ev = events ?? [];
  const count = (st) => ev.filter((e) => e.status === st).length;
  $("#stats").innerHTML = [
    ["Comentários (7 dias)", ev.length],
    ["DMs enviadas (7 dias)", count("dm_sent")],
    ["Falhas (7 dias)", count("dm_failed")],
    ["Leads no total", (leads ?? []).length],
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join("");

  const accName = (id) => state.accounts.find((a) => a.id === id)?.username ?? "?";
  $("#campaign-list").innerHTML = campaigns.length
    ? campaigns
        .map((c) => {
          const s = byCampaign[c.id] ?? { total: 0, sent: 0 };
          const trigger = c.match_mode === "any" ? "qualquer comentário" : c.keywords.map((k) => `“${esc(k)}”`).join(", ");
          return `<div class="card item">
            <div>
              <b>${esc(c.name)}</b>
              <div class="muted">@${esc(accName(c.account_id))} · ${c.match_mode === "exact" ? "exatamente " : ""}${trigger}</div>
              <div class="meta">
                <span class="pill ${c.active ? "ok" : ""}">${c.active ? "ativa" : "pausada"}</span>
                <span class="pill">${c.media_ids.length ? `${c.media_ids.length} post(s)` : "todos os posts"}</span>
                <span class="pill">${s.total} leads · ${s.sent} DMs</span>
                ${c.public_replies.length ? `<span class="pill">responde no comentário</span>` : ""}
                ${c.product_id ? `<span class="pill ok">vende: ${esc(state.products.find((p) => p.id === c.product_id)?.name ?? "produto")}</span>` : ""}
              </div>
            </div>
            <div class="row">
              <button data-toggle="${c.id}">${c.active ? "Pausar" : "Ativar"}</button>
              <button data-edit="${c.id}">Editar</button>
            </div>
          </div>`;
        })
        .join("")
    : `<p class="muted">Nenhuma campanha. Crie a primeira: escolha a palavra-chave e a mensagem do Direct.</p>`;

  const sel = $("#lead-filter-campaign");
  sel.innerHTML = `<option value="">Todas as campanhas</option>` + campaigns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
}

$("#campaign-list").addEventListener("click", async (e) => {
  const t = e.target;
  if (t.dataset.edit) openCampaign(state.campaigns.find((c) => c.id === t.dataset.edit));
  if (t.dataset.toggle) {
    const c = state.campaigns.find((x) => x.id === t.dataset.toggle);
    const { error } = await sb.from("campaigns").update({ active: !c.active }).eq("id", c.id);
    if (error) banner(error.message, true);
    loadCampaigns();
  }
});
$("#new-campaign-btn").addEventListener("click", () => {
  if (!state.accounts.length) {
    banner("Conecte uma conta do Instagram antes de criar campanhas.", true);
    return $('[data-tab="accounts"]').click();
  }
  openCampaign(null);
});

const dlg = $("#campaign-dialog");
const form = $("#campaign-form");
// form.id / form.name seriam os atributos do <form>, não os campos: usar F("...")
const F = (n) => form.elements.namedItem(n);

function updateMediaSummary() {
  $("#media-summary").textContent = state.selectedMedia.size ? `${state.selectedMedia.size} post(s) selecionado(s)` : "Todos os posts e reels";
}

function openCampaign(c) {
  form.reset();
  $("#campaign-msg").textContent = "";
  $("#media-grid").hidden = true;
  $("#media-grid").innerHTML = "";
  form.account_id.innerHTML = state.accounts.map((a) => `<option value="${a.id}">@${esc(a.username)}</option>`).join("");
  $("#campaign-dialog-title").textContent = c ? "Editar campanha" : "Nova campanha";
  $("#delete-campaign-btn").hidden = !c;
  state.selectedMedia = new Set(c?.media_ids ?? []);
  form.product_id.innerHTML = `<option value="">Enviar um link (sem venda)</option>` +
    state.products.filter((p) => p.active || p.id === c?.product_id)
      .map((p) => `<option value="${p.id}">Vender: ${esc(p.name)} (${brl(p.price_cents)})</option>`).join("");
  form.product_id.value = c?.product_id ?? "";
  if (c) {
    F("id").value = c.id;
    F("name").value = c.name;
    form.account_id.value = c.account_id;
    form.match_mode.value = c.match_mode;
    form.keywords.value = c.keywords.join(", ");
    form.dm_message.value = c.dm_message;
    form.link_url.value = c.link_url ?? "";
    form.public_replies.value = c.public_replies.join("\n");
    form.once_per_user.checked = c.once_per_user;
    form.active.checked = c.active;
    form.priority.value = c.priority;
  } else {
    F("id").value = "";
  }
  syncMatchMode();
  syncProduct(!c);
  updateMediaSummary();
  dlg.showModal();
}

function syncMatchMode() {
  const any = form.match_mode.value === "any";
  $(".kw").hidden = any;
  form.keywords.required = !any;
}
form.match_mode.addEventListener("change", syncMatchMode);

const SALE_TEMPLATE = "Oi @{{username}}! 💛 Que bom que você quer o {{produto}}. Ele sai por {{preco}} no PIX e o acesso chega aqui na hora. Me manda seu e-mail que eu já gero o seu PIX 👇";
function syncProduct(fillTemplate) {
  const sale = !!form.product_id.value;
  $("#sale-hint").hidden = !sale;
  if (sale && fillTemplate && !form.dm_message.value.trim()) form.dm_message.value = SALE_TEMPLATE;
}
form.product_id.addEventListener("change", () => {
  if (form.product_id.value && !form.dm_message.value.trim()) form.dm_message.value = SALE_TEMPLATE;
  syncProduct(false);
});

$("#load-media-btn").addEventListener("click", async () => {
  const grid = $("#media-grid");
  grid.hidden = false;
  grid.innerHTML = `<p class="muted">Carregando posts…</p>`;
  try {
    const { media } = await callFn("instagram-oauth", { action: "media", account_id: form.account_id.value });
    grid.innerHTML = media
      .map((m) => {
        const img = m.thumbnail_url ?? m.media_url ?? "";
        return `<div class="media ${state.selectedMedia.has(m.id) ? "sel" : ""}" data-media="${esc(m.id)}" title="${esc(m.caption ?? "")}">
          ${img ? `<img src="${esc(img)}" alt="" loading="lazy" />` : ""}
          <span>${esc(m.media_type)} · ${esc(fmtDate(m.timestamp))}</span>
        </div>`;
      })
      .join("") || `<p class="muted">Nenhum post encontrado.</p>`;
  } catch (e) {
    grid.innerHTML = `<p class="msg">${esc(e.message)}</p>`;
  }
});
$("#media-grid").addEventListener("click", (e) => {
  const el = e.target.closest("[data-media]");
  if (!el) return;
  const id = el.dataset.media;
  state.selectedMedia.has(id) ? state.selectedMedia.delete(id) : state.selectedMedia.add(id);
  el.classList.toggle("sel");
  updateMediaSummary();
});

form.addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const { data: { user } } = await sb.auth.getUser();
  const row = {
    owner_id: user.id,
    account_id: form.account_id.value,
    name: F("name").value.trim(),
    match_mode: form.match_mode.value,
    keywords: form.keywords.value.split(",").map((s) => s.trim()).filter(Boolean),
    media_ids: [...state.selectedMedia],
    dm_message: form.dm_message.value.trim(),
    link_url: form.link_url.value.trim() || null,
    public_replies: form.public_replies.value.split("\n").map((s) => s.trim()).filter(Boolean),
    once_per_user: form.once_per_user.checked,
    active: form.active.checked,
    priority: Number(form.priority.value) || 0,
    product_id: form.product_id.value || null,
  };
  if (row.match_mode !== "any" && row.keywords.length === 0) {
    $("#campaign-msg").textContent = "Informe pelo menos uma palavra-chave.";
    return;
  }
  if (row.dm_message.length > 1000) {
    $("#campaign-msg").textContent = "A mensagem do Direct deve ter no máximo 1000 caracteres.";
    return;
  }
  const q = F("id").value ? sb.from("campaigns").update(row).eq("id", F("id").value) : sb.from("campaigns").insert(row);
  const { error } = await q;
  if (error) {
    $("#campaign-msg").textContent = error.message;
    return;
  }
  dlg.close();
  loadCampaigns();
});

$("#delete-campaign-btn").addEventListener("click", async () => {
  if (!confirm("Excluir esta campanha e os leads dela?")) return;
  const { error } = await sb.from("campaigns").delete().eq("id", F("id").value);
  if (error) return ($("#campaign-msg").textContent = error.message);
  dlg.close();
  loadCampaigns();
});

// ---------------------------------------------------------------- leads
const LEAD_STATUS = { new: "novo", dm_sent: "DM enviada", dm_failed: "falha na DM", awaiting_payment: "aguardando PIX", contacted: "em conversa", converted: "comprou", lost: "perdido" };
const INTENT = { hot: ["🔥 quente", "hot"], warm: ["morno", "warm"], cold: ["frio", ""] };
let leadCache = [];

async function loadLeads() {
  let q = sb.from("leads").select("*").order("created_at", { ascending: false }).limit(500);
  const cid = $("#lead-filter-campaign").value;
  if (cid) q = q.eq("campaign_id", cid);
  const intent = $("#lead-filter-intent")?.value;
  if (intent) q = q.eq("intent", intent);
  const { data, error } = await q;
  if (error) return banner(error.message, true);
  leadCache = data;
  const cname = (id) => state.campaigns.find((c) => c.id === id)?.name ?? "—";
  $("#lead-rows").innerHTML = data.length
    ? data
        .map(
          (l) => `<tr>
          <td>${l.username ? `<a href="https://instagram.com/${esc(l.username)}" target="_blank" rel="noopener">@${esc(l.username)}</a>` : esc(l.ig_scoped_id)}</td>
          <td>${l.intent ? `<span class="pill ${INTENT[l.intent]?.[1] ?? ""}" title="${esc(l.intent_reason)}">${INTENT[l.intent]?.[0] ?? esc(l.intent)}</span>` : "—"}</td>
          <td>${esc(cname(l.campaign_id))}</td>
          <td class="wrap">${esc(l.last_comment)}</td>
          <td>${esc(l.email ?? "—")}</td>
          <td>${l.revenue_cents ? brl(l.revenue_cents) : "—"}</td>
          <td><select data-lead="${l.id}">${Object.entries(LEAD_STATUS)
            .map(([k, v]) => `<option value="${k}" ${k === l.status ? "selected" : ""}>${v}</option>`)
            .join("")}</select></td>
          <td>${fmtDate(l.created_at)}</td>
        </tr>`,
        )
        .join("")
    : `<tr><td colspan="8" class="muted">Nenhum lead ainda.</td></tr>`;
}
$("#lead-filter-campaign").addEventListener("change", loadLeads);
$("#lead-filter-intent")?.addEventListener("change", loadLeads);
$("#lead-rows").addEventListener("change", async (e) => {
  if (!e.target.dataset.lead) return;
  const { error } = await sb.from("leads").update({ status: e.target.value }).eq("id", e.target.dataset.lead);
  if (error) banner(error.message, true);
});
$("#export-leads-btn").addEventListener("click", () => {
  const cname = (id) => state.campaigns.find((c) => c.id === id)?.name ?? "";
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["username", "intencao", "motivo", "email", "receita", "campanha", "comentario", "interacoes", "status", "dm_enviada_em", "criado_em"]].concat(
    leadCache.map((l) => [l.username, l.intent ?? "", l.intent_reason ?? "", l.email ?? "", (l.revenue_cents / 100).toFixed(2).replace(".", ","), cname(l.campaign_id), l.last_comment, l.interactions, LEAD_STATUS[l.status] ?? l.status, l.dm_sent_at, l.created_at]),
  );
  const blob = new Blob(["﻿" + rows.map((r) => r.map(cell).join(";")).join("\n")], { type: "text/csv;charset=utf-8" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "captur-leads.csv" });
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------------------------------------------------------------- activity
const EVENT_STATUS = {
  received: ["recebido", ""],
  no_match: ["sem campanha", ""],
  skipped_duplicate_user: ["já recebeu antes", "warn"],
  dm_sent: ["enviada", "ok"],
  dm_failed: ["falhou", "err"],
};

async function loadActivity() {
  const [{ data: events }, { data: logs }] = await Promise.all([
    sb.from("comment_events").select("*").order("created_at", { ascending: false }).limit(100),
    sb.from("automation_logs").select("*").order("created_at", { ascending: false }).limit(50),
  ]);
  const cname = (id) => state.campaigns.find((c) => c.id === id)?.name ?? "—";
  $("#event-rows").innerHTML = (events ?? []).length
    ? events
        .map((ev) => {
          const [label, cls] = EVENT_STATUS[ev.status] ?? [ev.status, ""];
          const pr = ev.public_reply_status;
          return `<tr>
            <td>${fmtDate(ev.created_at)}</td>
            <td>@${esc(ev.from_username ?? ev.from_id)}</td>
            <td class="wrap">${esc(ev.text)}</td>
            <td>${ev.campaign_id ? esc(cname(ev.campaign_id)) : "—"}${ev.matched_keyword ? ` <small>(“${esc(ev.matched_keyword)}”)</small>` : ""}</td>
            <td><span class="pill ${cls}" title="${esc(ev.dm_error ?? "")}">${label}</span></td>
            <td>${pr ? `<span class="pill ${pr === "sent" ? "ok" : "err"}" title="${esc(ev.public_reply_error ?? "")}">${pr === "sent" ? "respondido" : "falhou"}</span>` : "—"}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="muted">Nenhum comentário recebido ainda. Comente num post da conta conectada (com outro perfil) para testar.</td></tr>`;

  $("#log-rows").innerHTML = (logs ?? [])
    .map(
      (l) => `<details><summary><span class="pill ${l.level === "error" ? "err" : l.level === "warn" ? "warn" : ""}">${esc(l.level)}</span>
        ${fmtDate(l.created_at)} — ${esc(l.event)}</summary><pre>${esc(JSON.stringify(l.details, null, 2))}</pre></details>`,
    )
    .join("") || `<p class="muted">Sem registros.</p>`;
}
$("#refresh-activity-btn").addEventListener("click", loadActivity);

renderAuth();

// ---------------------------------------------------------------- vendas
const ORDER_STATUS = {
  pending: ["aguardando PIX", ""],
  approved: ["pago", "ok"],
  expired: ["expirou", ""],
  cancelled: ["cancelado", ""],
  refunded: ["estornado", "err"],
  error: ["erro", "err"],
};

async function loadSales() {
  const { data, error } = await sb.from("orders").select("*").order("created_at", { ascending: false }).limit(300);
  if (error) return banner(error.message, true);
  const since = Date.now() - 30 * 864e5;
  const last30 = data.filter((o) => new Date(o.created_at).getTime() >= since);
  const paid = last30.filter((o) => o.status === "approved");
  const revenue = paid.reduce((s, o) => s + o.amount_cents, 0);
  const conv = last30.length ? Math.round((paid.length / last30.length) * 100) : 0;
  $("#sales-stats").innerHTML = [
    ["Faturado (30 dias)", brl(revenue)],
    ["Vendas (30 dias)", paid.length],
    ["PIX gerados (30 dias)", last30.length],
    ["Conversão PIX → pago", `${conv}%`],
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join("");

  $("#order-rows").innerHTML = data.length
    ? data.map((o) => {
        const [label, cls] = ORDER_STATUS[o.status] ?? [o.status, ""];
        const delivery = o.status !== "approved" ? "—"
          : o.delivered_at ? "✅ entregue" : `<span class="pill err" title="${esc(o.delivery_error)}">falhou</span>`;
        return `<tr>
          <td>${fmtDate(o.created_at)}</td>
          <td>${o.username ? `@${esc(o.username)}` : "—"}<br><small class="muted">${esc(o.email)}</small></td>
          <td>${esc(o.product_name)}</td>
          <td>${brl(o.amount_cents)}</td>
          <td><span class="pill ${cls}">${label}</span></td>
          <td>${delivery}${o.webhook_status ? `<br><small class="muted">aviso: ${o.webhook_status === "sent" ? "enviado" : "falhou"}</small>` : ""}</td>
          <td>${o.status === "pending" ? `<button data-recheck="${o.id}">Conferir</button>` : ""}</td>
        </tr>`;
      }).join("")
    : `<tr><td colspan="7" class="muted">Nenhuma venda ainda. Crie um produto e ligue a uma campanha.</td></tr>`;
}
$("#refresh-sales-btn").addEventListener("click", loadSales);
$("#order-rows").addEventListener("click", async (e) => {
  const id = e.target.dataset.recheck;
  if (!id) return;
  e.target.disabled = true;
  try {
    const r = await callFn("seller-settings", { action: "recheck_order", order_id: id });
    banner(r.reason === "approved" || r.reason === "already_approved" ? "Pagamento confirmado e acesso enviado." : `Mercado Pago diz: ${r.reason}`);
  } catch (err) {
    banner(err.message, true);
  }
  loadSales();
});

// ---------------------------------------------------------------- produtos
async function loadProducts() {
  const { data, error } = await sb.from("products").select("*").order("created_at", { ascending: false });
  if (error) return banner(error.message, true);
  state.products = data;
  $("#product-list").innerHTML = data.length
    ? data.map((p) => `<div class="card item">
        <div>
          <b>${esc(p.name)}</b> <span class="muted">${brl(p.price_cents)}</span>
          <div class="meta">
            <span class="pill ${p.active ? "ok" : ""}">${p.active ? "ativo" : "inativo"}</span>
            ${p.delivery_url ? `<span class="pill">entrega por link</span>` : ""}
            ${p.delivery_webhook_url ? `<span class="pill">avisa outro sistema</span>` : ""}
          </div>
        </div>
        <div class="row"><button data-edit-product="${p.id}">Editar</button></div>
      </div>`).join("")
    : `<p class="muted">Nenhum produto. Cadastre o que você vende (curso, e-book, mentoria…) com o preço e o link de acesso.</p>`;
}

const pdlg = $("#product-dialog");
const pform = $("#product-form");
const P = (n) => pform.elements.namedItem(n);

function openProduct(p) {
  pform.reset();
  $("#product-msg").textContent = "";
  $("#product-dialog-title").textContent = p ? "Editar produto" : "Novo produto";
  $("#delete-product-btn").hidden = !p;
  P("pid").value = p?.id ?? "";
  if (p) {
    P("pname").value = p.name;
    P("price").value = (p.price_cents / 100).toFixed(2).replace(".", ",");
    P("description").value = p.description ?? "";
    P("delivery_message").value = p.delivery_message;
    P("delivery_url").value = p.delivery_url ?? "";
    P("delivery_webhook_url").value = p.delivery_webhook_url ?? "";
    P("pactive").checked = p.active;
  }
  pdlg.showModal();
}
$("#new-product-btn").addEventListener("click", () => openProduct(null));
$("#product-list").addEventListener("click", (e) => {
  const id = e.target.dataset.editProduct;
  if (id) openProduct(state.products.find((p) => p.id === id));
});

/** "1.997,00" | "97" | "49.90" → centavos */
function parsePrice(v) {
  let s = String(v).trim().replace(/[R$\s]/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

pform.addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const price = parsePrice(P("price").value);
  if (!(price >= 100)) return ($("#product-msg").textContent = "Preço mínimo: R$ 1,00.");
  const { data: { user } } = await sb.auth.getUser();
  const row = {
    owner_id: user.id,
    name: P("pname").value.trim(),
    price_cents: price,
    description: P("description").value.trim() || null,
    delivery_message: P("delivery_message").value.trim(),
    delivery_url: P("delivery_url").value.trim() || null,
    delivery_webhook_url: P("delivery_webhook_url").value.trim() || null,
    active: P("pactive").checked,
  };
  if (!row.delivery_url && !row.delivery_webhook_url) {
    return ($("#product-msg").textContent = "Informe o link de acesso ou o endereço de aviso: sem isso a pessoa paga e não recebe nada.");
  }
  const { error } = P("pid").value
    ? await sb.from("products").update(row).eq("id", P("pid").value)
    : await sb.from("products").insert(row);
  if (error) return ($("#product-msg").textContent = error.message);
  pdlg.close();
  await loadProducts();
  loadCampaigns();
});
$("#delete-product-btn").addEventListener("click", async () => {
  if (!confirm("Excluir este produto? As campanhas ligadas a ele voltam a só enviar link.")) return;
  const { error } = await sb.from("products").delete().eq("id", P("pid").value);
  if (error) return ($("#product-msg").textContent = error.message);
  pdlg.close();
  await loadProducts();
  loadCampaigns();
});

// ---------------------------------------------------------------- pagamentos
async function loadPayments() {
  const { data } = await sb.from("seller_settings").select("mp_nickname, mp_user_id, webhook_secret").maybeSingle();
  $("#mp-status").innerHTML = data?.mp_user_id
    ? `✅ Conectado ao Mercado Pago como <b>${esc(data.mp_nickname)}</b>.`
    : "⚠️ Nenhuma conta do Mercado Pago conectada: sem ela não dá para gerar PIX.";
  $("#webhook-secret").textContent = data?.webhook_secret ?? "(gerado quando você salvar o token)";
}
$("#mp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#mp-msg").textContent = "Validando…";
  try {
    const r = await callFn("seller-settings", { action: "save_mp_token", token: e.target.token.value });
    e.target.reset();
    $("#mp-msg").textContent = `Pronto! Conectado como ${r.nickname}.`;
  } catch (err) {
    $("#mp-msg").textContent = err.message;
  }
  loadPayments();
});
$("#mp-remove-btn").addEventListener("click", async () => {
  if (!confirm("Remover o token do Mercado Pago? Novos PIX deixam de ser gerados.")) return;
  await callFn("seller-settings", { action: "remove_mp_token" }).catch((err) => banner(err.message, true));
  loadPayments();
});
$("#rotate-secret-btn").addEventListener("click", async () => {
  if (!confirm("Gerar um novo segredo? O sistema que recebe os avisos precisa ser atualizado.")) return;
  await callFn("seller-settings", { action: "rotate_webhook_secret" }).catch((err) => banner(err.message, true));
  loadPayments();
});
