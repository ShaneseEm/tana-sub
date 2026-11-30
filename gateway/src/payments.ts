import { Pool, PoolClient } from "pg";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { KillBill, ProjectCfg } from "./kb";
import { AuditLog } from "./audit";

/**
 * Payments (SRS PAY). Every channel implements the same adapter interface (PAY-1): create a checkout on the
 * provider's hosted page, check a notification's signature, query the final status, refund.
 *
 * Rules that hold for every channel:
 *  - PAY-4 a notification only says "look at this payment". The status is always re-queried from the provider.
 *  - PAY-5 amount and currency must equal the checkout. A payment is recorded in Kill Bill once (row lock + a
 *          payment external key that Kill Bill checks).
 *  - PAY-6 late and duplicate notifications are safe; unpaid checkouts expire; pending ones are re-queried
 *          in the background in case a notification was lost.
 * A confirmed payment is recorded in Kill Bill as an external payment against the invoice. Kill Bill then pays
 * the invoice and sends its usual events, which issue the tax invoice and tell the integrator.
 */
export type ProviderState = "paid" | "pending" | "failed";
export interface ProviderStatus { status: ProviderState; amountMinor: bigint; currency: string; }
export interface CheckoutRequest { ref: string; amountMinor: bigint; currency: string; description: string; returnUrl: string; notifyUrl: string; customer: { name: string; email: string } }
export interface PaymentAdapter {
  id: string;
  label: string;
  kind: "redirect" | "manual";
  /** Why it cannot be used yet, or null when it is ready. */
  notReady(): string | null;
  createCheckout?(req: CheckoutRequest): Promise<{ redirectUrl: string; providerRef: string }>;
  /** Signature check + which payment the notification is about. */
  parseNotification?(headers: Record<string, string | string[] | undefined>, rawBody: string): { providerRef: string | null; signatureOk: boolean };
  queryStatus?(providerRef: string): Promise<ProviderStatus>;
  refund?(providerRef: string, amountMinor: bigint): Promise<void>;
}

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const toMinorStr = (s: string): bigint => {
  // Decimal string to minor units without floating point ("1,500.5" -> 150050).
  const clean = s.replace(/[,\s]/g, "");
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(clean);
  if (!m) throw new Error("bad amount: " + s);
  const v = BigInt(m[2]) * 100n + BigInt((m[3] ?? "").padEnd(2, "0") || "0");
  return m[1] ? -v : v;
};
export const parseAmount = toMinorStr;
const fmt = (minor: bigint) => `${minor / 100n}.${(minor % 100n).toString().padStart(2, "0")}`;
const hmacHex = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");
const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const header = (h: Record<string, string | string[] | undefined>, name: string) => { const v = h[name.toLowerCase()]; return Array.isArray(v) ? v[0] : v; };

// ---------------------------------------------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------------------------------------------

/** Sandbox provider built into the gateway. Same shape as Telebirr: hosted page, async signed notification, query. */
export class SandboxAdapter implements PaymentAdapter {
  id = "sandbox"; label = "Sandbox wallet (test)"; kind = "redirect" as const;
  constructor(private pool: Pool, private publicUrl: string, private secret = process.env.SANDBOX_PROVIDER_SECRET ?? "sandbox-provider-secret") {}
  notReady() { return process.env.DISABLE_SANDBOX_PAYMENTS === "true" ? "Disabled in this environment" : null; }
  async createCheckout(req: CheckoutRequest) {
    const providerRef = "sbx_" + randomBytes(9).toString("base64url");
    await this.pool.query(`INSERT INTO sandbox_provider (ref, amount_minor, currency, notify_url, return_url, description) VALUES ($1,$2,$3,$4,$5,$6)`,
      [providerRef, req.amountMinor.toString(), req.currency, req.notifyUrl, req.returnUrl, req.description]);
    return { redirectUrl: `${this.publicUrl}/sandbox-provider/${providerRef}`, providerRef };
  }
  sign(body: string) { return hmacHex(this.secret, body); }
  parseNotification(headers: Record<string, string | string[] | undefined>, rawBody: string) {
    const sig = header(headers, "x-sandbox-signature") ?? "";
    let ref: string | null = null;
    try { ref = JSON.parse(rawBody).ref ?? null; } catch { /* unreadable body */ }
    return { providerRef: ref, signatureOk: safeEq(sig, this.sign(rawBody)) };
  }
  async queryStatus(providerRef: string): Promise<ProviderStatus> {
    const r = await this.pool.query(`SELECT * FROM sandbox_provider WHERE ref = $1`, [providerRef]);
    if (!r.rowCount) throw new Error("unknown sandbox payment");
    const row = r.rows[0];
    return { status: row.status === "paid" ? "paid" : row.status === "declined" ? "failed" : "pending", amountMinor: BigInt(row.amount_minor), currency: row.currency.trim() };
  }
  async refund(providerRef: string) {
    const r = await this.pool.query(`UPDATE sandbox_provider SET status = 'refunded' WHERE ref = $1 AND status = 'paid'`, [providerRef]);
    if (!r.rowCount) throw new Error("sandbox payment is not in a refundable state");
  }
  // The provider side: what the hosted page does when the customer pays or declines.
  async providerAction(ref: string, action: "pay" | "decline") {
    const r = await this.pool.query(`UPDATE sandbox_provider SET status = $2 WHERE ref = $1 AND status = 'pending' RETURNING *`, [ref, action === "pay" ? "paid" : "declined"]);
    return r.rows[0];
  }
  async page(ref: string) {
    const r = await this.pool.query(`SELECT * FROM sandbox_provider WHERE ref = $1`, [ref]);
    return r.rows[0];
  }
}

/** Chapa aggregator (hosted checkout + webhook + verify API). Enabled when CHAPA_SECRET_KEY is set. */
export class ChapaAdapter implements PaymentAdapter {
  id = "chapa"; label = "Chapa (wallets, banks, cards)"; kind = "redirect" as const;
  private base = process.env.CHAPA_API_URL ?? "https://api.chapa.co/v1";
  notReady() {
    if (!process.env.CHAPA_SECRET_KEY) return "Set CHAPA_SECRET_KEY and CHAPA_WEBHOOK_SECRET once Chapa is approved (see SRS 9.2)";
    return null;
  }
  private auth() { return { Authorization: `Bearer ${process.env.CHAPA_SECRET_KEY}`, "Content-Type": "application/json" }; }
  async createCheckout(req: CheckoutRequest) {
    const [first, ...rest] = req.customer.name.split(" ");
    const res = await fetch(`${this.base}/transaction/initialize`, {
      method: "POST", headers: this.auth(), signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ amount: fmt(req.amountMinor), currency: req.currency, email: req.customer.email, first_name: first, last_name: rest.join(" ") || first,
        tx_ref: req.ref, callback_url: req.notifyUrl, return_url: req.returnUrl, customization: { title: "Tana", description: req.description.slice(0, 50) } }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== "success" || !body.data?.checkout_url) throw new Error("Chapa refused the checkout: " + (body.message ?? res.status));
    return { redirectUrl: body.data.checkout_url as string, providerRef: req.ref };
  }
  parseNotification(headers: Record<string, string | string[] | undefined>, rawBody: string) {
    const secret = process.env.CHAPA_WEBHOOK_SECRET ?? "";
    const sig = header(headers, "x-chapa-signature") ?? header(headers, "chapa-signature") ?? "";
    let ref: string | null = null;
    try { const b = JSON.parse(rawBody); ref = b.tx_ref ?? b.trx_ref ?? null; } catch { /* unreadable */ }
    return { providerRef: ref, signatureOk: !!secret && safeEq(sig, hmacHex(secret, rawBody)) };
  }
  async queryStatus(providerRef: string): Promise<ProviderStatus> {
    const res = await fetch(`${this.base}/transaction/verify/${encodeURIComponent(providerRef)}`, { headers: this.auth(), signal: AbortSignal.timeout(15_000) });
    const body: any = await res.json().catch(() => ({}));
    const d = body.data ?? {};
    const status: ProviderState = d.status === "success" ? "paid" : d.status === "failed" ? "failed" : "pending";
    return { status, amountMinor: d.amount !== undefined ? toMinorStr(String(d.amount)) : 0n, currency: String(d.currency ?? "") };
  }
  // No refund call: Chapa refunds are made in the Chapa dashboard, then the credit note is issued here.
}

/** Stripe hosted checkout, only for foreign buyers and only if Stripe is available. Needs STRIPE_SECRET_KEY. */
export class StripeAdapter implements PaymentAdapter {
  id = "stripe"; label = "Card (Stripe)"; kind = "redirect" as const;
  notReady() { return process.env.STRIPE_SECRET_KEY ? null : "Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET if Stripe is available"; }
  private async call(method: string, path: string, form?: Record<string, string>) {
    const res = await fetch(`https://api.stripe.com/v1${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("Stripe: " + (body.error?.message ?? res.status));
    return body;
  }
  async createCheckout(req: CheckoutRequest) {
    const s = await this.call("POST", "/checkout/sessions", {
      mode: "payment", success_url: req.returnUrl, cancel_url: req.returnUrl, client_reference_id: req.ref, customer_email: req.customer.email,
      "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": req.currency.toLowerCase(),
      "line_items[0][price_data][unit_amount]": req.amountMinor.toString(), "line_items[0][price_data][product_data][name]": req.description.slice(0, 100),
      "metadata[ref]": req.ref,
    });
    return { redirectUrl: s.url as string, providerRef: s.id as string };
  }
  parseNotification(headers: Record<string, string | string[] | undefined>, rawBody: string) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET ?? "";
    const parts = Object.fromEntries((header(headers, "stripe-signature") ?? "").split(",").map((p) => p.split("=") as [string, string]));
    const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
    let ref: string | null = null;
    try { ref = JSON.parse(rawBody).data?.object?.id ?? null; } catch { /* unreadable */ }
    return { providerRef: ref, signatureOk: !!secret && fresh && !!parts.v1 && safeEq(parts.v1, hmacHex(secret, `${parts.t}.${rawBody}`)) };
  }
  async queryStatus(providerRef: string): Promise<ProviderStatus> {
    const s = await this.call("GET", `/checkout/sessions/${encodeURIComponent(providerRef)}`);
    const status: ProviderState = s.payment_status === "paid" ? "paid" : s.status === "expired" ? "failed" : "pending";
    return { status, amountMinor: BigInt(s.amount_total ?? 0), currency: String(s.currency ?? "").toUpperCase() };
  }
  async refund(providerRef: string, amountMinor: bigint) {
    const s = await this.call("GET", `/checkout/sessions/${encodeURIComponent(providerRef)}`);
    await this.call("POST", "/refunds", { payment_intent: s.payment_intent, amount: amountMinor.toString() });
  }
}

/**
 * Telebirr and CBE Birr. Their protocols are defined only in documents given to merchants (Telebirr H5 C2B guide,
 * CBE merchant integration), so these stay switched off until INSA has the agreement and the documents.
 * The interface they must implement is the same as the adapters above.
 */
export class PendingMerchantAdapter implements PaymentAdapter {
  kind = "redirect" as const;
  constructor(public id: string, public label: string, private needs: string) {}
  notReady() { return this.needs; }
}

/** Manual bank transfer (PAY-3): the customer uploads proof; two staff members approve. */
export class BankTransferAdapter implements PaymentAdapter {
  id = "bank_transfer"; label = "Bank transfer"; kind = "manual" as const;
  notReady() { return null; }
}

// ---------------------------------------------------------------------------------------------------------------
// Checkouts
// ---------------------------------------------------------------------------------------------------------------
export interface Checkout {
  id: string; token: string; projectId: string; kbAccountId: string; kbInvoiceId: string; amountMinor: bigint; currency: string;
  channel: string | null; providerRef: string | null; status: string; kbPaymentId: string | null; createdAt: Date; expiresAt: Date; paidAt: Date | null; lastError: string | null;
}
const fromRow = (r: any): Checkout => ({
  id: r.id, token: r.token, projectId: r.project_id, kbAccountId: r.kb_account_id, kbInvoiceId: r.kb_invoice_id, amountMinor: BigInt(r.amount_minor),
  currency: r.currency.trim(), channel: r.channel, providerRef: r.provider_ref, status: r.status, kbPaymentId: r.kb_payment_id, createdAt: r.created_at,
  expiresAt: r.expires_at, paidAt: r.paid_at, lastError: r.last_error,
});
const PROOF_TYPES: Record<string, number[]> = { "image/png": [0x89, 0x50, 0x4e, 0x47], "image/jpeg": [0xff, 0xd8, 0xff], "application/pdf": [0x25, 0x50, 0x44, 0x46] };

export class PaymentService {
  readonly adapters: Record<string, PaymentAdapter>;
  readonly sandbox: SandboxAdapter;
  private timer?: NodeJS.Timeout;
  private busy = false;
  private lastDaily = 0;
  /** Closes a staff alert once it is dealt with (set by the gateway at startup). */
  resolveAlert: (kind: string, ref: string) => Promise<void> = async () => undefined;
  /** How long an unpaid checkout stays usable (PAY-6). */
  private ttlMin = Number(process.env.CHECKOUT_TTL_MINUTES ?? 60 * 24);

  constructor(private pool: Pool, private kb: KillBill, private projects: Record<string, ProjectCfg>, private audit: AuditLog,
              private alert: (projectId: string, kind: string, ref: string, message: string) => Promise<void>,
              readonly publicUrl: string, private log: { error: (o: unknown, m?: string) => void; info: (o: unknown, m?: string) => void }) {
    this.sandbox = new SandboxAdapter(pool, publicUrl);
    const list: PaymentAdapter[] = [
      new PendingMerchantAdapter("telebirr", "telebirr", "Needs the Ethio Telecom merchant agreement and the official H5 C2B guide"),
      new PendingMerchantAdapter("cbebirr", "CBE Birr", "Needs the CBE merchant agreement and integration documents"),
      new ChapaAdapter(), new StripeAdapter(), new BankTransferAdapter(), this.sandbox,
    ];
    this.adapters = Object.fromEntries(list.map((a) => [a.id, a]));
  }

  channels() {
    return Object.values(this.adapters).map((a) => ({ id: a.id, label: a.label, kind: a.kind, ready: a.notReady() === null, note: a.notReady() }));
  }
  private ready(id: string) { const a = this.adapters[id]; return a && a.notReady() === null ? a : undefined; }
  /** true: test customer (sandbox key), false: real customer (live key), null: signed up in the customer portal. */
  private async isTest(kbAccountId: string): Promise<boolean | null> {
    const r = await this.pool.query(`SELECT sandbox FROM customer_owners WHERE kb_account_id = $1`, [kbAccountId]);
    return r.rowCount ? r.rows[0].sandbox : null;
  }
  /** Payment methods this customer may use: test customers only the test wallet, real customers never it. */
  async channelsFor(kbAccountId: string) {
    const test = await this.isTest(kbAccountId);
    return Object.values(this.adapters).filter((a) => {
      if (test === true) return a.id === "sandbox";
      if (a.id === "sandbox" && test === false) return false;
      return a.notReady() === null;
    }).map((a) => ({ id: a.id, label: a.label, kind: a.kind, ready: true, note: null }));
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); const out = await fn(c); await c.query("COMMIT"); return out; }
    catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; }
    finally { c.release(); }
  }

  /** Amount still owed on a Kill Bill invoice, in minor units. */
  private async owed(projectId: string, kbInvoiceId: string) {
    const r = await this.kb.call(this.projects[projectId], "GET", `/invoices/${kbInvoiceId}`);
    if (r.status !== 200) throw fail(404, "Invoice not found");
    return { balance: BigInt(Math.round((r.data.balance ?? 0) * 100)), currency: (r.data.currency ?? this.projects[projectId].currency) as string, accountId: r.data.accountId as string, number: r.data.invoiceNumber };
  }

  /** The pay link for an unpaid invoice. An open, unexpired checkout for the same amount is reused. */
  async checkoutFor(projectId: string, kbInvoiceId: string): Promise<Checkout> {
    const o = await this.owed(projectId, kbInvoiceId);
    if (o.balance <= 0n) throw fail(409, "This invoice is already paid");
    const existing = await this.pool.query(
      `SELECT * FROM checkouts WHERE project_id = $1 AND kb_invoice_id = $2 AND status = 'open' AND expires_at > now() + interval '10 minutes' AND amount_minor = $3 ORDER BY created_at DESC LIMIT 1`,
      [projectId, kbInvoiceId, o.balance.toString()]);
    if (existing.rowCount) return fromRow(existing.rows[0]);
    const r = await this.pool.query(
      `INSERT INTO checkouts (token, project_id, kb_account_id, kb_invoice_id, amount_minor, currency, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' minutes')::interval) RETURNING *`,
      [randomBytes(18).toString("base64url"), projectId, o.accountId, kbInvoiceId, o.balance.toString(), o.currency, String(this.ttlMin)]);
    return fromRow(r.rows[0]);
  }
  async byToken(token: string) {
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(token)) return undefined;
    const r = await this.pool.query(`SELECT * FROM checkouts WHERE token = $1`, [token]);
    return r.rowCount ? fromRow(r.rows[0]) : undefined;
  }

  /**
   * Starts paying a checkout through a redirect channel. A checkout is one attempt at one provider: starting
   * again (another channel, or the customer came back) closes the old attempt and opens a new one, so a late
   * payment to the old attempt is still recognised and recorded.
   */
  async start(token: string, channel: string, customer: { name: string; email: string }, returnUrl: string) {
    let c = await this.byToken(token);
    if (!c) throw fail(404, "This pay link is not valid");
    const a = this.adapters[channel];
    if (!a || a.kind !== "redirect" || !a.createCheckout || !(await this.channelsFor(c.kbAccountId)).some((x) => x.id === channel)) throw fail(400, "This payment method is not available");
    if (c.status === "paid") return { status: "paid", token };
    if (c.status === "pending") {
      const st = await this.poll(c);
      if (st === "paid" || st === "duplicate") return { status: "paid", token };
      await this.pool.query(`UPDATE checkouts SET status = 'cancelled' WHERE id = $1 AND status = 'pending'`, [c.id]);
    }
    if (c.status !== "open" || c.expiresAt < new Date()) c = await this.checkoutFor(c.projectId, c.kbInvoiceId);
    const p = this.projects[c.projectId];
    // The buyer comes back to the product's own website (the product says where).
    const ret = returnUrl;
    const order = await a.createCheckout({ ref: "bb_" + c.id.replace(/-/g, ""), amountMinor: c.amountMinor, currency: c.currency, description: `${p.name} invoice`,
      returnUrl: ret, notifyUrl: `${this.publicUrl}/payments/notify/${a.id}`, customer });
    const upd = await this.pool.query(`UPDATE checkouts SET channel = $2, provider_ref = $3, status = 'pending', started_at = now() WHERE id = $1 AND status = 'open' RETURNING id`,
      [c.id, a.id, order.providerRef]);
    if (!upd.rowCount) throw fail(409, "This payment was started at the same moment by another request. Try again.");
    await this.audit.write("customer:" + c.kbAccountId, "payment.started", "checkout:" + c.id, { channel: a.id, providerRef: order.providerRef, amountMinor: c.amountMinor.toString() }, c.projectId);
    return { status: "redirect", redirectUrl: order.redirectUrl, token: c.token };
  }

  /** Provider notification endpoint. Only a valid signature leads to a status query; the query decides. */
  async notification(channel: string, headers: Record<string, string | string[] | undefined>, rawBody: string) {
    const a = this.adapters[channel];
    if (!a?.parseNotification) return { code: 404, outcome: "unknown channel" };
    const n = a.parseNotification(headers, rawBody);
    const log = (outcome: string) => this.pool.query(`INSERT INTO provider_notifications (channel, provider_ref, signature_ok, outcome) VALUES ($1,$2,$3,$4)`,
      [channel, n.providerRef, n.signatureOk, outcome]);
    if (!n.signatureOk) { await log("rejected: bad signature"); return { code: 401, outcome: "bad signature" }; }
    if (!n.providerRef) { await log("ignored: no reference"); return { code: 200, outcome: "ignored" }; }
    const r = await this.pool.query(`SELECT * FROM checkouts WHERE channel = $1 AND provider_ref = $2`, [channel, n.providerRef]);
    if (!r.rowCount) { await log("ignored: unknown payment"); return { code: 200, outcome: "unknown payment" }; }
    const outcome = await this.poll(fromRow(r.rows[0]));
    await log(outcome);
    return { code: 200, outcome };
  }

  /** Re-queries the provider and applies the answer. */
  async poll(c: Checkout): Promise<string> {
    const a = c.channel ? this.adapters[c.channel] : undefined;
    if (!a?.queryStatus || !c.providerRef) return "not queryable";
    return this.confirm(c.id, await a.queryStatus(c.providerRef), "provider");
  }

  /**
   * Applies a provider's final answer to a checkout, once. The checkout row is locked for the whole step, so
   * two notifications arriving together cannot both record the payment.
   */
  async confirm(checkoutId: string, st: ProviderStatus, via: string): Promise<string> {
    return this.tx(async (db) => {
      const r = await db.query(`SELECT * FROM checkouts WHERE id = $1 FOR UPDATE`, [checkoutId]);
      const c = fromRow(r.rows[0]);
      if (c.status === "paid") return "duplicate";
      if (st.status === "pending") return "pending";
      if (st.status === "failed") {
        if (c.status === "pending") await db.query(`UPDATE checkouts SET status = 'failed', last_error = 'declined or failed at the provider' WHERE id = $1`, [c.id]);
        await this.audit.write(via, "payment.failed", "checkout:" + c.id, { channel: c.channel, providerRef: c.providerRef }, c.projectId);
        return "failed";
      }
      if (st.amountMinor !== c.amountMinor || st.currency.toUpperCase() !== c.currency) {
        await db.query(`UPDATE checkouts SET status = 'failed', last_error = $2 WHERE id = $1`, [c.id, `amount mismatch: provider reported ${fmt(st.amountMinor)} ${st.currency}`]);
        await this.audit.write(via, "payment.amount_mismatch", "checkout:" + c.id, { expected: c.amountMinor.toString(), reported: st.amountMinor.toString(), currency: st.currency }, c.projectId);
        await this.alert(c.projectId, "payment_mismatch", c.id, `Payment ${c.providerRef} via ${c.channel} reported ${fmt(st.amountMinor)} ${st.currency} but ${fmt(c.amountMinor)} ${c.currency} was due. Nothing was recorded; check with the provider.`);
        return "amount mismatch";
      }
      // Money has arrived. Record it in Kill Bill unless the invoice was settled some other way in the meantime.
      // First: maybe Kill Bill already has it (a previous attempt recorded it but could not finish here).
      const prior = await this.priorPayment(c);
      if (prior) {
        await db.query(`UPDATE checkouts SET status = 'paid', paid_at = now(), kb_payment_id = $2, last_error = NULL WHERE id = $1`, [c.id, prior]);
        await this.audit.write(via, "payment.confirmed", "checkout:" + c.id, { channel: c.channel, providerRef: c.providerRef, amountMinor: c.amountMinor.toString(), kbPaymentId: prior, recovered: true }, c.projectId);
        return "paid";
      }
      const o = await this.owed(c.projectId, c.kbInvoiceId);
      if (o.balance <= 0n) {
        await db.query(`UPDATE checkouts SET status = 'paid', paid_at = now(), last_error = 'invoice was already paid: refund or credit the customer' WHERE id = $1`, [c.id]);
        await this.audit.write(via, "payment.overpaid", "checkout:" + c.id, { channel: c.channel, providerRef: c.providerRef }, c.projectId);
        await this.alert(c.projectId, "payment_overpaid", c.id, `A late payment ${c.providerRef} via ${c.channel} (${fmt(c.amountMinor)} ${c.currency}) arrived for an invoice that was already paid. Refund it or keep it as credit.`);
        return "overpaid";
      }
      const kbPaymentId = await this.recordInKillBill(c);
      await db.query(`UPDATE checkouts SET status = 'paid', paid_at = now(), kb_payment_id = $2, last_error = NULL WHERE id = $1`, [c.id, kbPaymentId]);
      await this.audit.write(via, "payment.confirmed", "checkout:" + c.id, { channel: c.channel, providerRef: c.providerRef, amountMinor: c.amountMinor.toString(), kbPaymentId }, c.projectId);
      return "paid";
    });
  }

  /** External payment in Kill Bill, keyed by channel + provider reference so it can never be recorded twice. */
  private async recordInKillBill(c: Checkout): Promise<string> {
    const p = this.projects[c.projectId];
    const r = await this.kb.call(p, "POST", `/invoices/${c.kbInvoiceId}/payments?externalPayment=true`,
      { accountId: c.kbAccountId, purchasedAmount: Number(c.amountMinor) / 100, currency: c.currency, paymentExternalKey: this.extKey(c) }, "payments");
    if (r.status >= 300) throw new Error(`Kill Bill refused the payment (${r.status}): ${JSON.stringify(r.data).slice(0, 200)}`);
    const id = (r.location ?? "").replace(/\/+$/, "").split("/").pop() ?? ""; // Kill Bill's Location ends with a slash
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("Kill Bill did not return the payment id");
    return id;
  }
  private extKey(c: Checkout) { return `${c.channel}:${c.providerRef}`; }
  /** The Kill Bill payment already recorded for this checkout, if any (e.g. our own update failed after Kill Bill accepted it). */
  private async priorPayment(c: Checkout): Promise<string | null> {
    const prior = await this.kb.call(this.projects[c.projectId], "GET", `/payments?externalKey=${encodeURIComponent(this.extKey(c))}`);
    return prior.status === 200 && prior.data?.paymentId ? prior.data.paymentId : null;
  }

  /** Refund through the channel the money came in on (used before Kill Bill's refund is recorded). */
  async refundAtProvider(projectId: string, kbPaymentId: string, amountMinor: bigint) {
    const r = await this.pool.query(`SELECT * FROM checkouts WHERE project_id = $1 AND kb_payment_id = $2`, [projectId, kbPaymentId]);
    if (!r.rowCount) return "not a checkout payment";
    const c = fromRow(r.rows[0]);
    if (c.channel === "bank_transfer") return "manual: pay the customer back by bank transfer";
    const a = c.channel ? this.adapters[c.channel] : undefined;
    if (!a?.refund) throw fail(409, `${a?.label ?? c.channel} has no refund API here. Refund in the provider's dashboard, then issue the credit note without refund.`);
    await a.refund(c.providerRef!, amountMinor);
    return "refunded at " + a.label;
  }

  // ---- bank transfer (PAY-3) ----
  async submitBankTransfer(token: string, input: { payerName?: string; bankReference?: string; proofName?: string; proofType?: string; proofBase64?: string }) {
    const c = await this.byToken(token);
    if (!c) throw fail(404, "This pay link is not valid");
    if (c.status === "paid") throw fail(409, "This invoice is already paid");
    if (!(await this.channelsFor(c.kbAccountId)).some((x) => x.id === "bank_transfer")) throw fail(400, "Bank transfer is not available for test customers");
    const payer = (input.payerName ?? "").trim(), ref = (input.bankReference ?? "").trim();
    if (payer.length < 2 || payer.length > 120) throw fail(400, "Enter the payer's name");
    if (!/^[A-Za-z0-9 /_-]{3,60}$/.test(ref)) throw fail(400, "Enter the bank's transaction reference (3 to 60 letters or digits)");
    const type = input.proofType ?? "";
    const magic = PROOF_TYPES[type];
    if (!magic) throw fail(400, "Proof must be a PNG, JPEG or PDF file");
    const data = Buffer.from(input.proofBase64 ?? "", "base64");
    if (data.length < 100 || data.length > 5 * 1024 * 1024) throw fail(400, "Proof file must be between 100 bytes and 5 MB");
    if (!magic.every((b, i) => data[i] === b)) throw fail(400, "The file content does not match its type");
    const open = await this.pool.query(`SELECT 1 FROM bank_transfers WHERE checkout_id = $1 AND status IN ('submitted','in_approval')`, [c.id]);
    if (open.rowCount) throw fail(409, "A transfer for this invoice is already waiting for review");
    const name = (input.proofName ?? "proof").replace(/[^\w. -]/g, "_").slice(0, 100);
    const r = await this.pool.query(
      `INSERT INTO bank_transfers (project_id, checkout_id, bank_reference, payer_name, proof_name, proof_type, proof) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [c.projectId, c.id, ref, payer, name, type, data]);
    await this.pool.query(`UPDATE checkouts SET channel = 'bank_transfer', provider_ref = $2, status = 'pending', started_at = now() WHERE id = $1 AND status IN ('open','failed')`,
      [c.id, "bt_" + r.rows[0].id]);
    await this.audit.write("customer:" + c.kbAccountId, "bank_transfer.submitted", "bank_transfer:" + r.rows[0].id, { reference: ref, amountMinor: c.amountMinor.toString() }, c.projectId);
    await this.alert(c.projectId, "bank_transfer_review", r.rows[0].id, `Bank transfer proof received from ${payer} (ref ${ref}, ${fmt(c.amountMinor)} ${c.currency}). Review it in Payments > Bank transfers.`);
    return { id: r.rows[0].id, status: "submitted" };
  }
  async listBankTransfers(projectId: string) {
    const r = await this.pool.query(
      `SELECT t.id, t.bank_reference, t.payer_name, t.proof_name, t.proof_type, t.status, t.submitted_at, c.amount_minor, c.currency, c.kb_invoice_id, c.kb_account_id,
              (SELECT number FROM legal_invoices li WHERE li.kb_invoice_id = c.kb_invoice_id AND li.kind <> 'credit_note' ORDER BY (li.kind = 'tax') DESC LIMIT 1) AS invoice_number
       FROM bank_transfers t JOIN checkouts c ON c.id = t.checkout_id WHERE t.project_id = $1 ORDER BY t.submitted_at DESC LIMIT 200`, [projectId]);
    return r.rows.map((x) => ({ id: x.id, reference: x.bank_reference, payer: x.payer_name, proofName: x.proof_name, proofType: x.proof_type, status: x.status,
      submittedAt: x.submitted_at, amountMinor: String(x.amount_minor), currency: x.currency.trim(), invoiceNumber: x.invoice_number, kbInvoiceId: x.kb_invoice_id }));
  }
  async proof(projectId: string, id: string) {
    const r = await this.pool.query(`SELECT proof, proof_type, proof_name FROM bank_transfers WHERE project_id = $1 AND id = $2`, [projectId, id]);
    return r.rows[0] as { proof: Buffer; proof_type: string; proof_name: string } | undefined;
  }
  async markTransferInApproval(projectId: string, id: string) {
    const r = await this.pool.query(`UPDATE bank_transfers SET status = 'in_approval' WHERE project_id = $1 AND id = $2 AND status = 'submitted' RETURNING id`, [projectId, id]);
    if (!r.rowCount) throw fail(409, "This transfer is not waiting for review");
  }
  async transferSummary(projectId: string, id: string) {
    const r = await this.pool.query(`SELECT t.*, c.amount_minor, c.currency FROM bank_transfers t JOIN checkouts c ON c.id = t.checkout_id WHERE t.project_id = $1 AND t.id = $2`, [projectId, id]);
    if (!r.rowCount) throw fail(404, "Transfer not found");
    const t = r.rows[0];
    return `Mark bank transfer ${t.bank_reference} from ${t.payer_name} as paid: ${fmt(BigInt(t.amount_minor))} ${t.currency.trim()}`;
  }
  /** Second approver confirmed: record the payment. */
  async approveTransfer(projectId: string, id: string, approver: string) {
    const r = await this.pool.query(`SELECT t.*, c.id AS cid, c.amount_minor, c.currency FROM bank_transfers t JOIN checkouts c ON c.id = t.checkout_id WHERE t.project_id = $1 AND t.id = $2`, [projectId, id]);
    if (!r.rowCount || r.rows[0].status !== "in_approval") throw fail(409, "This transfer is not in approval");
    const t = r.rows[0];
    const outcome = await this.confirm(t.cid, { status: "paid", amountMinor: BigInt(t.amount_minor), currency: t.currency.trim() }, approver);
    await this.pool.query(`UPDATE bank_transfers SET status = 'approved' WHERE id = $1`, [id]);
    await this.resolveAlert("bank_transfer_review", id);
    return { outcome };
  }
  async rejectTransfer(projectId: string, id: string) {
    const r = await this.pool.query(`UPDATE bank_transfers SET status = 'rejected' WHERE project_id = $1 AND id = $2 AND status IN ('submitted','in_approval') RETURNING checkout_id`, [projectId, id]);
    if (r.rowCount) await this.pool.query(`UPDATE checkouts SET status = 'open', channel = NULL, provider_ref = NULL WHERE id = $1 AND status = 'pending' AND channel = 'bank_transfer'`, [r.rows[0].checkout_id]);
    await this.resolveAlert("bank_transfer_review", id);
  }

  // ---- lists for the admin portal ----
  async list(projectId: string) {
    const r = await this.pool.query(`SELECT * FROM checkouts WHERE project_id = $1 ORDER BY created_at DESC LIMIT 300`, [projectId]);
    return r.rows.map(fromRow).map((c) => ({ ...c, amountMinor: c.amountMinor.toString() }));
  }
  async notifications(limit = 100) {
    const r = await this.pool.query(`SELECT * FROM provider_notifications ORDER BY id DESC LIMIT $1`, [limit]);
    return r.rows;
  }

  // ---- reconciliation (PAY-8) ----
  /**
   * Matches a provider or bank statement (CSV with columns reference, amount) against payments confirmed through
   * that channel. Reports matches, amount mismatches, our payments missing from the statement, and statement lines
   * we do not know. Mismatches raise a staff alert.
   */
  async reconcile(projectId: string, channel: string, csv: string, actor: string) {
    if (!this.adapters[channel]) throw fail(400, "Unknown channel");
    const lines = csv.replace(/^﻿/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) throw fail(400, "The statement needs a header line and at least one row");
    const cells = (l: string) => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) ?? []).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"').trim()).filter((_, i, a) => i < a.length - 1 || _ !== "");
    const head = cells(lines[0]).map((h) => h.toLowerCase());
    const iRef = head.findIndex((h) => /ref/.test(h)), iAmt = head.findIndex((h) => /amount/.test(h));
    if (iRef < 0 || iAmt < 0) throw fail(400, "The header must have a reference column and an amount column");
    const statement = new Map<string, bigint>();
    for (const l of lines.slice(1)) {
      const c = cells(l);
      try { statement.set(c[iRef], toMinorStr(c[iAmt])); } catch { throw fail(400, `Unreadable amount in line: ${l.slice(0, 80)}`); }
    }
    return this.compare(projectId, channel, statement, "statement:" + channel, actor);
  }
  private async compare(projectId: string, channel: string, statement: Map<string, bigint>, source: string, actor: string, since?: Date) {
    const ours = await this.pool.query(
      `SELECT c.*, t.bank_reference FROM checkouts c LEFT JOIN bank_transfers t ON t.checkout_id = c.id AND t.status = 'approved'
       WHERE c.project_id = $1 AND c.channel = $2 AND c.status = 'paid' AND ($3::timestamptz IS NULL OR c.paid_at >= $3)`, [projectId, channel, since ?? null]);
    const items: any[] = [];
    const seen = new Set<string>();
    let matched = 0, mismatched = 0, missing = 0;
    for (const row of ours.rows) {
      const ref = channel === "bank_transfer" ? row.bank_reference : row.provider_ref;
      if (!ref) continue;
      seen.add(ref);
      const amt = statement.get(ref);
      if (amt === undefined) { missing++; items.push({ ref, result: "missing_in_statement", ours: String(row.amount_minor) }); }
      else if (amt !== BigInt(row.amount_minor)) { mismatched++; items.push({ ref, result: "amount_mismatch", ours: String(row.amount_minor), statement: amt.toString() }); }
      else matched++;
    }
    let unknown = 0;
    for (const [ref, amt] of statement) if (!seen.has(ref)) { unknown++; items.push({ ref, result: "unknown_in_statement", statement: amt.toString() }); }
    const r = await this.pool.query(
      `INSERT INTO reconciliation_runs (project_id, source, run_by, matched, mismatched, missing_in_statement, unknown_in_statement, items) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, run_at`,
      [projectId, source, actor, matched, mismatched, missing, unknown, JSON.stringify(items)]);
    await this.audit.write(actor, "reconciliation.run", "reconciliation:" + r.rows[0].id, { source, matched, mismatched, missing, unknown }, projectId);
    if (mismatched + missing + unknown > 0) {
      await this.alert(projectId, "reconciliation_mismatch", r.rows[0].id, `Reconciliation ${source}: ${mismatched} amount mismatch(es), ${missing} payment(s) missing from the statement, ${unknown} unknown statement line(s). See Payments > Reconciliation.`);
    }
    return { id: r.rows[0].id, runAt: r.rows[0].run_at, source, matched, mismatched, missingInStatement: missing, unknownInStatement: unknown, items };
  }
  async reconciliationRuns(projectId: string) {
    const r = await this.pool.query(`SELECT * FROM reconciliation_runs WHERE project_id = $1 ORDER BY run_at DESC LIMIT 50`, [projectId]);
    return r.rows.map((x) => ({ id: x.id, source: x.source, runBy: x.run_by, runAt: x.run_at, matched: x.matched, mismatched: x.mismatched, missingInStatement: x.missing_in_statement, unknownInStatement: x.unknown_in_statement, items: x.items }));
  }
  /** Daily automatic check for channels with a status API: every payment confirmed in the last 2 days is re-queried. */
  async dailyProviderCheck() {
    for (const projectId of Object.keys(this.projects)) {
      for (const a of Object.values(this.adapters)) {
        if (!a.queryStatus || a.notReady() !== null) continue;
        const r = await this.pool.query(`SELECT * FROM checkouts WHERE project_id = $1 AND channel = $2 AND status = 'paid' AND paid_at > now() - interval '2 days' AND kb_payment_id IS NOT NULL`, [projectId, a.id]);
        if (!r.rowCount) continue;
        const statement = new Map<string, bigint>();
        for (const row of r.rows) {
          try { const st = await a.queryStatus(row.provider_ref); if (st.status === "paid") statement.set(row.provider_ref, st.amountMinor); }
          catch (e) { this.log.error(e, "provider check failed for " + row.provider_ref); }
        }
        await this.compare(projectId, a.id, statement, "auto:" + a.id, "system", new Date(Date.now() - 2 * 86400_000));
      }
    }
  }

  // ---- background work ----
  startWorker(intervalMs = 15_000) {
    this.timer = setInterval(() => { this.tick().catch((e) => this.log.error(e, "payment worker failed")); }, intervalMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      // Pending payments whose notification may have been lost: ask the provider (like Kill Bill's janitor).
      const pending = await this.pool.query(`SELECT * FROM checkouts WHERE status = 'pending' AND channel <> 'bank_transfer' AND started_at < now() - interval '1 minute' ORDER BY started_at LIMIT 20`);
      for (const row of pending.rows) {
        const c = fromRow(row);
        try {
          const outcome = await this.poll(c);
          if (outcome === "pending" && c.expiresAt < new Date()) await this.pool.query(`UPDATE checkouts SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [c.id]);
        } catch (e) { this.log.error(e, "re-query failed for checkout " + c.id); }
      }
      await this.pool.query(`UPDATE checkouts SET status = 'expired' WHERE status = 'open' AND expires_at < now()`);
      if (Date.now() - this.lastDaily > 24 * 3600_000) { this.lastDaily = Date.now(); await this.dailyProviderCheck(); }
    } finally {
      this.busy = false;
    }
  }
}
