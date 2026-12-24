import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// Comentários vêm de qualquer pessoa no Instagram: sempre escapar antes de pôr no HTML.
const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDate = (d) => (d ? new Date(d).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—");

const state = { accounts: [], campaigns: [], selectedMedia: new Set(), conv: null, convs: [] };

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
    if (t.dataset.tab === "inbox") loadInbox();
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
  await loadCampaigns();
  watchInbox();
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
                ${c.reply_message ? `<span class="pill">2 etapas${c.faq?.length ? ` · ${c.faq.length} botões` : ""}</span>` : ""}
                ${c.ai_enabled ? `<span class="pill ok">IA responde</span>` : ""}
                ${c.story_trigger ? `<span class="pill">stories</span>` : ""}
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
    form.two_step.checked = !!c.reply_message;
    if (c.reply_message) form.reply_message.value = c.reply_message;
    form.faq.value = (c.faq ?? []).map((f) => `${f.q} | ${f.a}`).join("\n");
    form.ask_email.checked = c.ask_email;
    form.ai_enabled.checked = c.ai_enabled;
    form.ai_context.value = c.ai_context ?? "";
    form.dm_trigger.checked = c.dm_trigger;
    form.story_trigger.checked = c.story_trigger;
  } else {
    F("id").value = "";
  }
  syncMatchMode();
  syncSteps();
  updateMediaSummary();
  dlg.showModal();
}

function syncMatchMode() {
  const any = form.match_mode.value === "any";
  $(".kw").hidden = any;
  form.keywords.required = !any;
}
form.match_mode.addEventListener("change", syncMatchMode);

function syncSteps() {
  $(".step2").hidden = !form.two_step.checked;
  $(".ai").hidden = !form.ai_enabled.checked;
}
form.two_step.addEventListener("change", syncSteps);
form.ai_enabled.addEventListener("change", syncSteps);

/** "Pergunta | Resposta" por linha → [{q, a}] (igual ao parseFaq do servidor) */
const parseFaq = (t) =>
  t.split("\n").map((l) => l.split("|")).filter((p) => p.length >= 2)
    .map(([q, ...a]) => ({ q: q.trim(), a: a.join("|").trim() })).filter((f) => f.q && f.a).slice(0, 12);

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
    reply_message: form.two_step.checked ? form.reply_message.value.trim() || null : null,
    faq: parseFaq(form.faq.value),
    ask_email: form.ask_email.checked,
    ai_enabled: form.ai_enabled.checked,
    ai_context: form.ai_context.value.trim() || null,
    dm_trigger: form.dm_trigger.checked,
    story_trigger: form.story_trigger.checked,
  };
  if (form.two_step.checked && !row.reply_message) {
    $("#campaign-msg").textContent = "Escreva a mensagem que vai com o link na 2ª etapa.";
    return;
  }
  if (row.ai_enabled && !row.ai_context && !row.faq.length) {
    $("#campaign-msg").textContent = "Para a IA responder, escreva as informações do produto (ou cadastre perguntas frequentes).";
    return;
  }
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
const LEAD_STATUS = { new: "novo", dm_sent: "DM enviada", dm_failed: "falha na DM", replied: "respondeu", contacted: "falando com você", converted: "convertido", lost: "perdido" };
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
          <td><select data-lead="${l.id}">${Object.entries(LEAD_STATUS)
            .map(([k, v]) => `<option value="${k}" ${k === l.status ? "selected" : ""}>${v}</option>`)
            .join("")}</select></td>
          <td>${fmtDate(l.created_at)}</td>
        </tr>`,
        )
        .join("")
    : `<tr><td colspan="7" class="muted">Nenhum lead ainda.</td></tr>`;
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
  const rows = [["username", "interesse", "motivo", "email", "campanha", "comentario", "interacoes", "status", "dm_enviada_em", "criado_em"]].concat(
    leadCache.map((l) => [l.username, l.intent ?? "", l.intent_reason ?? "", l.email ?? "", cname(l.campaign_id), l.last_comment, l.interactions, LEAD_STATUS[l.status] ?? l.status, l.dm_sent_at, l.created_at]),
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


// ---------------------------------------------------------------- conversas (caixa de entrada)
const CONV_STATE = {
  awaiting_reply: ["esperando resposta", ""],
  bot: ["com o robô", ""],
  awaiting_email: ["pedindo e-mail", ""],
  awaiting_email_retry: ["pedindo e-mail", ""],
  human: ["esperando você", "hot"],
  closed: ["encerrada", ""],
};
const SENDER = { follower: "", bot: "🤖 robô", influencer: "você" };
const inWindow = (c) => c.last_user_message_at && Date.now() - new Date(c.last_user_message_at).getTime() < 24 * 3600e3;

async function loadInbox() {
  let q = sb.from("conversations").select("*").order("last_message_at", { ascending: false }).limit(200);
  const f = $("#inbox-filter").value;
  if (f === "bot") q = q.in("state", ["bot", "awaiting_reply", "awaiting_email", "awaiting_email_retry"]);
  else if (f) q = q.eq("state", f);
  const { data, error } = await q;
  if (error) return banner(error.message, true);
  state.convs = data;
  $("#conv-list").innerHTML = data.length
    ? data.map((c) => {
        const [label, cls] = CONV_STATE[c.state] ?? [c.state, ""];
        return `<div class="conv ${state.conv?.id === c.id ? "sel" : ""}" data-conv="${c.id}">
          <div class="row-between"><b>${c.username ? `@${esc(c.username)}` : "Seguidor"}</b>${c.unread ? `<span class="badge">${c.unread}</span>` : ""}</div>
          <div class="muted ellipsis">${esc(c.last_message_preview ?? "")}</div>
          <div class="meta"><span class="pill ${cls}">${label}</span><small class="muted">${fmtDate(c.last_message_at)}</small></div>
        </div>`;
      }).join("")
    : `<p class="muted" style="padding:1rem">Nenhuma conversa ainda.</p>`;
  if (state.conv) {
    const fresh = data.find((c) => c.id === state.conv.id);
    if (fresh) state.conv = fresh;
  }
  updateBadge();
}

async function updateBadge() {
  const { data } = await sb.from("conversations").select("unread").eq("state", "human").gt("unread", 0);
  const n = (data ?? []).length;
  $("#unread-badge").textContent = n;
  $("#unread-badge").hidden = !n;
}

async function openConv(id) {
  state.conv = state.convs.find((c) => c.id === id) ?? state.conv;
  const c = state.conv;
  $("#thread-empty").hidden = true;
  $("#thread").hidden = false;
  $("#thread-msg").textContent = "";
  $("#thread-name").innerHTML = c.username
    ? `<a href="https://instagram.com/${esc(c.username)}" target="_blank" rel="noopener">@${esc(c.username)}</a>`
    : "Seguidor";
  const [label, cls] = CONV_STATE[c.state] ?? [c.state, ""];
  $("#thread-state").textContent = label;
  $("#thread-state").className = `pill ${cls}`;
  const camp = state.campaigns.find((x) => x.id === c.campaign_id);
  $("#thread-sub").textContent = [camp ? `campanha: ${camp.name}` : "mensagem direta", c.email ? c.email : "",
    inWindow(c) ? "" : "⏳ fora da janela de 24h: espere a pessoa escrever"].filter(Boolean).join(" · ");
  $("#thread-bot-btn").hidden = !c.campaign_id || ["bot", "awaiting_reply"].includes(c.state);
  $("#thread-close-btn").hidden = c.state === "closed";
  $("#thread-form").querySelector("textarea").disabled = !inWindow(c);
  const { data } = await sb.from("messages").select("*").eq("conversation_id", c.id).order("created_at").limit(500);
  $("#thread-msgs").innerHTML = (data ?? []).map((m) => `<div class="bubble ${m.direction}">
      ${m.sender !== "follower" ? `<small>${SENDER[m.sender]}</small>` : ""}
      <div>${esc(m.text).replace(/\n/g, "<br>")}</div>
      <small class="muted">${fmtDate(m.created_at)}</small>
    </div>`).join("");
  const box = $("#thread-msgs");
  box.scrollTop = box.scrollHeight;
  $$(".conv").forEach((el) => el.classList.toggle("sel", el.dataset.conv === c.id));
  if (c.unread) {
    callFn("inbox", { action: "mark_read", conversation_id: c.id }).then(loadInbox).catch(() => {});
  }
}

$("#conv-list").addEventListener("click", (e) => {
  const el = e.target.closest("[data-conv]");
  if (el) openConv(el.dataset.conv);
});
$("#inbox-filter").addEventListener("change", loadInbox);

$("#thread-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const ta = e.target.text;
  const btn = e.submitter;
  btn.disabled = true;
  $("#thread-msg").textContent = "";
  try {
    await callFn("inbox", { action: "send", conversation_id: state.conv.id, text: ta.value });
    ta.value = "";
    await loadInbox();
    await openConv(state.conv.id);
  } catch (err) {
    $("#thread-msg").textContent = err.message;
  }
  btn.disabled = false;
});
for (const [btn, st] of [["#thread-bot-btn", "bot"], ["#thread-close-btn", "closed"]]) {
  $(btn).addEventListener("click", async () => {
    try {
      await callFn("inbox", { action: "set_state", conversation_id: state.conv.id, state: st });
      await loadInbox();
      await openConv(state.conv.id);
    } catch (err) {
      $("#thread-msg").textContent = err.message;
    }
  });
}

/** Atualiza a caixa de entrada em tempo real quando chega mensagem nova. */
function watchInbox() {
  updateBadge();
  let timer;
  const refresh = (payload) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!$("#tab-inbox").hidden) {
        loadInbox();
        if (state.conv && payload?.new?.conversation_id === state.conv.id) openConv(state.conv.id);
      } else updateBadge();
    }, 300);
  };
  sb.channel("captur-inbox")
    .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, refresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "conversations" }, refresh)
    .subscribe();
}
