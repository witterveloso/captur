// Rode com: node --experimental-strip-types --test tests/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  extractComments,
  matchCampaign,
  normalizeText,
  pickPublicReply,
  renderMessage,
  verifyMetaSignature,
  extractMessages,
  extractEmail,
  formatBRL,
  heuristicIntent,
  renderSaleMessage,
  asksForPixAgain,
  type CampaignLike,
} from "../supabase/functions/_shared/logic.ts";

const payload = {
  object: "instagram",
  entry: [
    {
      id: "17841400000000001",
      time: 1764720000,
      changes: [
        {
          field: "comments",
          value: {
            from: { id: "998877", username: "maria.silva" },
            media: { id: "18000000000000123", media_product_type: "REELS" },
            id: "18111111111111111",
            text: "QUERO!! 🔥",
          },
        },
        { field: "mentions", value: { media_id: "x" } },
      ],
    },
    {
      id: "17841400000000002",
      changes: [
        {
          field: "comments",
          value: { from: { id: "5", username: "joao" }, media: { id: "m2" }, id: "c2", parent_id: "c1", text: "eu quero" },
        },
      ],
    },
  ],
};

test("extractComments lê todos os entries/changes de comentário", () => {
  const cs = extractComments(payload);
  assert.equal(cs.length, 2);
  assert.deepEqual(cs[0], {
    accountIgId: "17841400000000001",
    commentId: "18111111111111111",
    parentId: null,
    mediaId: "18000000000000123",
    mediaProductType: "REELS",
    fromId: "998877",
    fromUsername: "maria.silva",
    text: "QUERO!! 🔥",
  });
  assert.equal(cs[1].parentId, "c1");
});

test("extractComments tolera payload inválido", () => {
  assert.deepEqual(extractComments(null), []);
  assert.deepEqual(extractComments({}), []);
  assert.deepEqual(extractComments({ entry: [{ id: "1", messaging: [{}] }] }), []);
});

test("normalizeText tira acento, caixa, pontuação e emoji", () => {
  assert.equal(normalizeText("  Ebook GRÁTIS!!! 🔥 "), "ebook gratis");
});

const base = (o: Partial<CampaignLike> & { id: string }): CampaignLike => ({
  active: true,
  match_mode: "contains",
  keywords: [],
  media_ids: [],
  priority: 0,
  ...o,
});

test("matchCampaign: contains casa palavra inteira, sem acento", () => {
  const cs = [base({ id: "a", keywords: ["quero", "eu quero"] })];
  assert.equal(matchCampaign(cs, { text: "QUERO!! 🔥", mediaId: null })?.campaign.id, "a");
  assert.equal(matchCampaign(cs, { text: "Eu quéro muito", mediaId: null })?.keyword, "quero");
  assert.equal(matchCampaign(cs, { text: "querosene", mediaId: null }), null);
});

test("matchCampaign: exact só casa o comentário inteiro", () => {
  const cs = [base({ id: "a", match_mode: "exact", keywords: ["Link"] })];
  assert.ok(matchCampaign(cs, { text: "link!", mediaId: null }));
  assert.equal(matchCampaign(cs, { text: "manda o link", mediaId: null }), null);
});

test("matchCampaign: any dispara sempre; inativa nunca", () => {
  assert.equal(matchCampaign([base({ id: "a", match_mode: "any" })], { text: "oi", mediaId: null })?.keyword, null);
  assert.equal(matchCampaign([base({ id: "a", match_mode: "any", active: false })], { text: "oi", mediaId: null }), null);
});

test("matchCampaign: filtro por post e preferência pela campanha específica", () => {
  const geral = base({ id: "geral", keywords: ["quero"], created_at: "2026-01-01" });
  const doPost = base({ id: "post", keywords: ["quero"], media_ids: ["m1"], created_at: "2026-02-01" });
  assert.equal(matchCampaign([geral, doPost], { text: "quero", mediaId: "m1" })?.campaign.id, "post");
  assert.equal(matchCampaign([geral, doPost], { text: "quero", mediaId: "m2" })?.campaign.id, "geral");
  assert.equal(matchCampaign([doPost], { text: "quero", mediaId: null }), null);
});

test("matchCampaign: prioridade vence", () => {
  const a = base({ id: "a", keywords: ["quero"], media_ids: ["m1"] });
  const b = base({ id: "b", keywords: ["quero"], priority: 10 });
  assert.equal(matchCampaign([a, b], { text: "quero", mediaId: "m1" })?.campaign.id, "b");
});

test("renderMessage preenche variáveis e põe o link no fim", () => {
  assert.equal(
    renderMessage("Oi @{{username}}! Aqui está: {{link}}", { username: "maria", link: "https://x.co" }),
    "Oi @maria! Aqui está: https://x.co",
  );
  assert.equal(renderMessage("Oi {{ username }}, segue o material", { username: "ana", link: "https://x.co" }), "Oi ana, segue o material\n\nhttps://x.co");
  assert.equal(renderMessage("Oi @{{username}}, tudo bem?", { username: null }), "Oi, tudo bem?");
});

test("pickPublicReply ignora vazios e sorteia", () => {
  assert.equal(pickPublicReply([]), null);
  assert.equal(pickPublicReply(["  ", ""]), null);
  assert.equal(pickPublicReply(["a", "b", "c"], () => 0.99), "c");
  assert.equal(pickPublicReply(["a", "b"], () => 0), "a");
});

test("verifyMetaSignature confere HMAC-SHA256", async () => {
  const body = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", "segredo").update(body).digest("hex");
  assert.equal(await verifyMetaSignature(body, sig, "segredo"), true);
  assert.equal(await verifyMetaSignature(body + " ", sig, "segredo"), false);
  assert.equal(await verifyMetaSignature(body, sig, "outro"), false);
  assert.equal(await verifyMetaSignature(body, null, "segredo"), false);
  assert.equal(await verifyMetaSignature(body, "sha1=abc", "segredo"), false);
});

// ---------------------------------------------------------------- vendas

test("extractMessages pega texto recebido e ignora eco, leitura e a própria conta", () => {
  const p = {
    object: "instagram",
    entry: [
      {
        id: "IG1",
        messaging: [
          { sender: { id: "U1" }, recipient: { id: "IG1" }, message: { mid: "m1", text: "maria@gmail.com" } },
          { sender: { id: "IG1" }, recipient: { id: "U1" }, message: { mid: "m2", text: "eco", is_echo: true } },
          { sender: { id: "U1" }, read: { mid: "m1" } },
          { sender: { id: "U1" }, message: { mid: "m3", attachments: [{}] } },
        ],
      },
    ],
  };
  assert.deepEqual(extractMessages(p), [{ accountIgId: "IG1", senderId: "U1", mid: "m1", text: "maria@gmail.com" }]);
  assert.deepEqual(extractMessages(null), []);
});

test("extractEmail acha o e-mail no meio do texto", () => {
  assert.equal(extractEmail("claro! é Maria.Silva@Gmail.com."), "maria.silva@gmail.com");
  assert.equal(extractEmail("meu email: joao_1+ig@empresa.com.br obrigado"), "joao_1+ig@empresa.com.br");
  assert.equal(extractEmail("não tenho email"), null);
  assert.equal(extractEmail("@maria"), null);
});

test("formatBRL", () => {
  assert.equal(formatBRL(4990), "R$ 49,90");
  assert.equal(formatBRL(100), "R$ 1,00");
  assert.equal(formatBRL(199700), "R$ 1.997,00");
});

test("heuristicIntent: quente, morno e frio", () => {
  assert.equal(heuristicIntent("Quanto custa??", false).intent, "hot");
  assert.equal(heuristicIntent("QUERO 🔥", true).intent, "hot");
  assert.equal(heuristicIntent("ebook", true).intent, "warm");
  assert.equal(heuristicIntent("kkkk amei", false).intent, "cold");
  assert.equal(heuristicIntent("@amiga olha isso", false).intent, "cold");
});

test("renderSaleMessage preenche produto e preço", () => {
  assert.equal(
    renderSaleMessage("Oi @{{username}}! O {{produto}} sai por {{preco}}. Me manda seu e-mail 😉", { username: "ana", produto: "Curso X", precoCents: 9700 }),
    "Oi @ana! O Curso X sai por R$ 97,00. Me manda seu e-mail 😉",
  );
});

test("asksForPixAgain", () => {
  assert.equal(asksForPixAgain("me manda o PIX de novo"), true);
  assert.equal(asksForPixAgain("o código expirou"), true);
  assert.equal(asksForPixAgain("obrigada!"), false);
});
