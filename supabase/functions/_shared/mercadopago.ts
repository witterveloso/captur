// PIX pelo Mercado Pago (cada vendedor usa o próprio Access Token: o dinheiro cai direto na conta dele).
// Docs: https://www.mercadopago.com.br/developers/pt/reference/payments/_payments/post

const MP = "https://api.mercadopago.com";

export type MpPayment = {
  id: number;
  status: "pending" | "approved" | "authorized" | "in_process" | "in_mediation" | "rejected" | "cancelled" | "refunded" | "charged_back";
  external_reference?: string;
  transaction_amount?: number;
  date_of_expiration?: string;
  point_of_interaction?: { transaction_data?: { qr_code?: string; qr_code_base64?: string; ticket_url?: string } };
};

export type MpResult<T> = { ok: boolean; status: number; body: T & { message?: string; error?: string } };

async function mp<T>(token: string, path: string, init: RequestInit = {}): Promise<MpResult<T>> {
  const res = await fetch(`${MP}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  let body: any;
  try {
    body = await res.json();
  } catch {
    body = { message: `Resposta não-JSON (HTTP ${res.status})` };
  }
  return { ok: res.ok, status: res.status, body };
}

export function createPixPayment(opts: {
  token: string;
  orderId: string;
  amountCents: number;
  description: string;
  payerEmail: string;
  notificationUrl: string;
  expiresAt: Date;
}) {
  return mp<MpPayment>(opts.token, "/v1/payments", {
    method: "POST",
    // mesma chave = mesmo pagamento, se a chamada for repetida
    headers: { "X-Idempotency-Key": opts.orderId },
    body: JSON.stringify({
      transaction_amount: Math.round(opts.amountCents) / 100,
      description: opts.description.slice(0, 250),
      payment_method_id: "pix",
      payer: { email: opts.payerEmail },
      external_reference: opts.orderId,
      notification_url: opts.notificationUrl,
      date_of_expiration: opts.expiresAt.toISOString().replace("Z", "+00:00"),
    }),
  });
}

export function getPayment(token: string, paymentId: string) {
  return mp<MpPayment>(token, `/v1/payments/${encodeURIComponent(paymentId)}`);
}

/** Valida o token do vendedor e devolve quem é. */
export function getMpAccount(token: string) {
  return mp<{ id: number; nickname: string; email?: string }>(token, "/users/me");
}
