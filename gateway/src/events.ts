import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { KillBill, ProjectCfg } from "./kb";
import { sandboxTarget } from "./sandbox-receiver";
import { deliverWebhook, nextDelaySec } from "./delivery";
import { InvoiceService } from "./invoices";
import { decrypt, encrypt } from "./crypto";
import nodemailer from "nodemailer";

/**
 * Provisioning events for integrators (SRS DLV, PRV).
 * Kill Bill notifications come in, are translated to the platform's event types, and are stored per integrator.
 * Delivery is by signed webhook only: every event is pushed to the integrator's URL and retried with backoff until it
 * answers 2xx. Events for an integrator that has not registered a URL yet wait and are delivered once it does.
 * Events about a customer go only to the integrator that created that customer.
 */
export type DeliveryMode = "webhook";
export interface Integrator { id: string; projectId: string; name: string; deliveryMode: DeliveryMode; callbackUrl: string | null; webhookSecret: string;
  contactName?: string | null; contactEmail?: string | null; requireSignature?: boolean; }
export type EventListener = (projectId: string, type: string, payload: any) => Promise<void>;
export interface PlatformEvent { seq: string; id: string; type: string; payload: unknown; status: string; attempts: number; createdAt: Date; }

const integratorFromRow = (r: any): Integrator => ({ id: r.id, projectId: r.project_id, name: r.name, deliveryMode: "webhook", callbackUrl: r.callback_url, webhookSecret: decrypt(r.webhook_secret),
  contactName: r.contact_name ?? null, contactEmail: r.contact_email ?? null, requireSignature: r.require_signature === true });
const STAGE_EVENT: Record<string, string> = { GRACE: "subscription.past_due", LIMITED: "subscription.past_due", SUSPENDED: "subscription.suspended", CANCELLED: "subscription.cancelled", CLEAR: "subscription.resumed" };
const ACCESS: Record<string, string> = { CLEAR: "full", GRACE: "full", LIMITED: "limited", SUSPENDED: "none", CANCELLED: "none" };
const toMinor = (n: number | null | undefined) => Math.round((n ?? 0) * 100);

export class EventService {
  private timer?: NodeJS.Timeout;
  private busy = false;
  /** Dev escape hatch for local receivers on http://127.0.0.1. Never set in production. */
  private allowInsecure = process.env.ALLOW_INSECURE_WEBHOOKS === "true";
  private backoffBase = Number(process.env.WEBHOOK_BACKOFF_BASE_SEC ?? 30);
  private maxAttempts = Number(process.env.WEBHOOK_MAX_ATTEMPTS ?? 12);
  private listeners: EventListener[] = [];
  /** Set by the gateway: turns a Kill Bill subscription into plan id, type, quantity and features (see PlanService.describe). */
  describeSub: (projectId: string, sub: any) => Promise<{ plan: string; type: string | null; quantity: number; addonOf: string | null; features: Record<string, unknown> }> =
    async (_p, sub) => ({ plan: sub.planName, type: null, quantity: 1, addonOf: null, features: {} });
  /** Grace policy hook: false means the integrator is not told about this stage (SUB-3). */
  stageNotify: (projectId: string, stage: string) => Promise<boolean> = async () => true;
  /** Customer notifications and automation rules hear every new event, including stages the integrator is not told about. */
  onEvent(fn: EventListener) { this.listeners.push(fn); }
  private fire(projectId: string, type: string, payload: unknown) {
    for (const fn of this.listeners) fn(projectId, type, payload).catch((e) => this.log.error(e, "event listener failed for " + type));
  }

  constructor(private pool: Pool, private kb: KillBill, private projects: Record<string, ProjectCfg>, private invoices: InvoiceService,
              private log: { error: (o: unknown, m?: string) => void; info: (o: unknown, m?: string) => void }) {}

  // ---- integrators ----
  /** Finds or creates the integrator record behind an API key name. Delivery is always by webhook. */
  async ensureIntegrator(projectId: string, name: string): Promise<Integrator> {
    const r = await this.pool.query(
      `INSERT INTO integrators (project_id, name, webhook_secret, delivery_mode) VALUES ($1,$2,$3,'webhook')
       ON CONFLICT (project_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING *`,
      [projectId, name, encrypt("whsec_" + randomBytes(24).toString("base64url"))]);
    return integratorFromRow(r.rows[0]);
  }
  async listIntegrators(projectId: string) {
    const r = await this.pool.query(
      `SELECT i.*, (SELECT count(*) FROM events e WHERE e.integrator_id = i.id AND e.status = 'pending') AS pending,
              (SELECT count(*) FROM events e WHERE e.integrator_id = i.id AND e.status = 'failed') AS failed
       FROM integrators i WHERE i.project_id = $1 ORDER BY i.name`, [projectId]);
    return r.rows.map((row) => ({ ...integratorFromRow(row), webhookSecret: undefined, pending: Number(row.pending), failed: Number(row.failed) }));
  }
  /** Sets (or clears, with null) the webhook URL. Waiting events go out on the next worker tick. */
  async configureIntegrator(projectId: string, id: string, callbackUrl: string | null) {
    const r = await this.pool.query(`UPDATE integrators SET delivery_mode = 'webhook', callback_url = $3 WHERE project_id = $1 AND id = $2 RETURNING *`, [projectId, id, callbackUrl]);
    if (r.rowCount && callbackUrl) {
      await this.pool.query(`UPDATE events SET next_attempt_at = now() WHERE integrator_id = $1 AND status = 'pending'`, [id]);
      await this.resolveAlert("no_webhook_url", id);
    }
    return r.rowCount ? integratorFromRow(r.rows[0]) : undefined;
  }
  async revealSecret(projectId: string, id: string) {
    const r = await this.pool.query(`SELECT webhook_secret FROM integrators WHERE project_id = $1 AND id = $2`, [projectId, id]);
    return r.rowCount ? decrypt(r.rows[0].webhook_secret as string) : undefined;
  }
  async setOwner(projectId: string, kbAccountId: string, integratorId: string, sandbox: boolean | null = null) {
    await this.pool.query(`INSERT INTO customer_owners (kb_account_id, project_id, integrator_id, sandbox) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [kbAccountId, projectId, integratorId, sandbox]);
  }
  /** True when this integrator created the customer. Used to keep integrators out of each other's data. */
  async isOwner(integratorId: string, kbAccountId: string): Promise<boolean> {
    const r = await this.pool.query(`SELECT 1 FROM customer_owners WHERE kb_account_id = $1 AND integrator_id = $2`, [kbAccountId, integratorId]);
    return (r.rowCount ?? 0) > 0;
  }
  /** Encrypts signing secrets written before encryption existed. Returns how many were converted. */
  async encryptLegacySecrets(): Promise<number> {
    const r = await this.pool.query(`SELECT id, webhook_secret FROM integrators WHERE webhook_secret NOT LIKE 'enc:v1:%'`);
    for (const row of r.rows) await this.pool.query(`UPDATE integrators SET webhook_secret = $2 WHERE id = $1`, [row.id, encrypt(row.webhook_secret)]);
    return r.rowCount ?? 0;
  }
  async ownerOfAccount(kbAccountId: string) { return this.ownerOf(kbAccountId); }
  async setContact(projectId: string, id: string, contactName: string | null, contactEmail: string | null, requireSignature: boolean) {
    const r = await this.pool.query(`UPDATE integrators SET contact_name = $3, contact_email = $4, require_signature = $5 WHERE project_id = $1 AND id = $2 RETURNING *`, [projectId, id, contactName, contactEmail, requireSignature]);
    return r.rowCount ? integratorFromRow(r.rows[0]) : undefined;
  }
  async integratorByName(projectId: string, name: string) {
    const r = await this.pool.query(`SELECT * FROM integrators WHERE project_id = $1 AND name = $2`, [projectId, name]);
    return r.rowCount ? integratorFromRow(r.rows[0]) : undefined;
  }
  private async ownerOf(kbAccountId: string): Promise<Integrator | undefined> {
    const r = await this.pool.query(`SELECT i.* FROM customer_owners o JOIN integrators i ON i.id = o.integrator_id WHERE o.kb_account_id = $1`, [kbAccountId]);
    return r.rowCount ? integratorFromRow(r.rows[0]) : undefined;
  }

  // ---- emitting ----
  /** Stores an event once per dedupe key. Returns false when it already existed. */
  async emit(integ: Integrator, type: string, dedupeKey: string, payload: Record<string, unknown>): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO events (project_id, integrator_id, type, payload, dedupe_key, mode) VALUES ($1,$2,$3,$4,$5,'webhook') ON CONFLICT (integrator_id, dedupe_key) DO NOTHING`,
      [integ.projectId, integ.id, type, JSON.stringify(payload), dedupeKey]);
    const inserted = (r.rowCount ?? 0) > 0;
    if (inserted) this.fire(integ.projectId, type, payload);
    return inserted;
  }

  /** Translates one Kill Bill notification into platform events for the owning integrator. */
  async handleKbEvent(projectId: string, ev: { eventType?: string; objectId?: string; accountId?: string }) {
    const { eventType = "", objectId, accountId } = ev;
    if (!accountId || !objectId) return;
    const integ = await this.ownerOf(accountId);
    if (!integ) return; // customer was not created through an integrator
    const p = this.projects[projectId];
    const base = { customerId: accountId };

    if (eventType === "INVOICE_CREATION") {
      await this.announceInvoices(projectId, integ, accountId, objectId);
    } else if (eventType === "INVOICE_PAYMENT_SUCCESS") {
      await this.emit(integ, "payment.succeeded", `payment.succeeded:${objectId}`, { ...base, invoiceId: objectId });
      await this.announceInvoices(projectId, integ, accountId, objectId); // the tax invoice exists now
      await this.activateOrRenew(p, integ, accountId, objectId);
    } else if (eventType === "INVOICE_PAYMENT_FAILED") {
      // Kill Bill also sends this while a redirect payment is still PENDING. Only a payment that really ended
      // in failure is reported to the integrator.
      const r = await this.kb.call(p, "GET", `/invoices/${objectId}/payments`);
      for (const pay of (r.data as any[]) ?? []) {
        const last = (pay.transactions ?? [])[(pay.transactions ?? []).length - 1];
        if (last && last.status !== "PENDING" && last.status !== "SUCCESS") {
          await this.emit(integ, "payment.failed", `payment.failed:${pay.paymentId}:${last.transactionId}`, { ...base, invoiceId: objectId, paymentId: pay.paymentId, status: last.status });
        }
      }
    } else if (eventType === "SUBSCRIPTION_CREATION" || eventType === "SUBSCRIPTION_CHANGE") {
      const r = await this.kb.call(p, "GET", `/subscriptions/${objectId}`);
      if (r.status !== 200) return;
      const sub = r.data, price = await this.subMonthly(p, sub);
      const info = await this.subInfo(projectId, sub);
      const prev = await this.pool.query(`SELECT * FROM subscription_state WHERE kb_subscription_id = $1`, [objectId]);
      if (!prev.rowCount) {
        // Pay-per-use plans without a fixed fee are billed later, so they start now like trials and free plans.
        const free = sub.phaseType === "TRIAL" || price === 0;
        await this.pool.query(`INSERT INTO subscription_state (kb_subscription_id, plan_name, price_minor, activated, quantity) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [objectId, info.plan, price, free, info.quantity]);
        // Paid plans are activated by the first successful payment (PRV-2); trials and free plans start now.
        if (free) await this.emit(integ, "subscription.activated", `activated:${objectId}`, { ...base, subscriptionId: objectId, ...info, trial: sub.phaseType === "TRIAL" });
      } else {
        const was = { plan: await this.planIdOf(projectId, prev.rows[0].plan_name), quantity: Number(prev.rows[0].quantity ?? 1) };
        if (was.plan !== info.plan) {
          const type = price >= Number(prev.rows[0].price_minor) ? "subscription.upgraded" : "subscription.downgraded";
          await this.pool.query(`UPDATE subscription_state SET plan_name = $2, price_minor = $3, quantity = $4 WHERE kb_subscription_id = $1`, [objectId, info.plan, price, info.quantity]);
          await this.emit(integ, type, `${type}:${objectId}:${info.plan}:${was.plan}:${sub.planName}`, { ...base, subscriptionId: objectId, ...info, previousPlan: was.plan, previousQuantity: was.quantity });
        } else if (was.quantity !== info.quantity) {
          await this.pool.query(`UPDATE subscription_state SET plan_name = $2, price_minor = $3, quantity = $4 WHERE kb_subscription_id = $1`, [objectId, info.plan, price, info.quantity]);
          await this.emit(integ, "subscription.quantity_changed", `quantity_changed:${objectId}:${sub.planName}`, { ...base, subscriptionId: objectId, ...info, previousQuantity: was.quantity });
        }
      }
    } else if (eventType === "SUBSCRIPTION_CANCEL") {
      const why = await this.pool.query(`SELECT reason FROM cancellations WHERE kb_subscription_id = $1 ORDER BY id DESC LIMIT 1`, [objectId]);
      await this.emit(integ, "subscription.cancelled", `cancelled:${objectId}`, { ...base, subscriptionId: objectId, reason: "requested", ...(why.rowCount ? { cancelReason: why.rows[0].reason } : {}) });
    } else if (eventType === "OVERDUE_CHANGE" || eventType === "BLOCKING_STATE") {
      await this.stageChanged(p, integ, accountId);
    }
  }

  /** One invoice.issued event per legal document (proforma first, tax invoice after payment). */
  private async announceInvoices(projectId: string, integ: Integrator, accountId: string, kbInvoiceId: string) {
    for (const doc of await this.invoices.syncKbInvoice(projectId, kbInvoiceId)) {
      await this.emit(integ, "invoice.issued", `invoice.issued:${doc.number}`,
        { customerId: accountId, invoiceId: kbInvoiceId, number: doc.number, kind: doc.kind, totalMinor: doc.totalMinor.toString(), currency: doc.currency });
    }
  }

  /** Plan id, type, quantity, features (and the main subscription, for an add-on) for webhook payloads. */
  private async subInfo(projectId: string, sub: any) {
    const item = await this.describeSub(projectId, sub);
    let addonOf = item.addonOf;
    if (sub.productCategory === "ADD_ON" && !addonOf && sub.bundleId) {
      const b = await this.kb.call(this.projects[projectId], "GET", `/bundles/${sub.bundleId}`);
      addonOf = ((b.data?.subscriptions as any[]) ?? []).find((x) => x.productCategory === "BASE")?.subscriptionId ?? null;
    }
    return { plan: item.plan, type: item.type, quantity: item.quantity, features: item.features, ...(sub.productCategory === "ADD_ON" ? { addonOf } : {}) };
  }
  private async planIdOf(projectId: string, planName: string) {
    return (await this.describeSub(projectId, { subscriptionId: "00000000-0000-0000-0000-000000000000", planName })).plan;
  }
  /** What a subscription really costs per month (the price set on it, e.g. per user x users), in minor units. */
  private async subMonthly(p: ProjectCfg, sub: any): Promise<number> {
    const months = ({ MONTHLY: 1, QUARTERLY: 3, BIANNUAL: 6, ANNUAL: 12 } as Record<string, number>)[sub.billingPeriod] ?? 1;
    const own = ((sub.prices as any[]) ?? []).filter((x) => x.phaseType === "EVERGREEN").pop();
    if (own) return Math.round(toMinor(own.recurringPrice ?? 0) / months);
    return this.planMonthly(p, sub.planName);
  }

  /** Final-phase price of a plan per month, in minor units, so plans with different periods compare fairly. */
  private async planMonthly(p: ProjectCfg, planName: string): Promise<number> {
    const r = await this.kb.call(p, "GET", "/catalog/availableBasePlans");
    const plan = ((r.data as any[]) ?? []).find((x) => x.plan === planName);
    const months = ({ MONTHLY: 1, QUARTERLY: 3, BIANNUAL: 6, ANNUAL: 12 } as Record<string, number>)[plan?.finalPhaseBillingPeriod] ?? 1;
    return Math.round(toMinor(plan?.finalPhaseRecurringPrice?.[0]?.value) / months);
  }

  /** First successful payment activates a paid subscription; later ones renew it. */
  private async activateOrRenew(p: ProjectCfg, integ: Integrator, accountId: string, kbInvoiceId: string) {
    const inv = await this.kb.call(p, "GET", `/invoices/${kbInvoiceId}`);
    const subIds = [...new Set((((inv.data?.items as any[]) ?? []).map((i) => i.subscriptionId).filter(Boolean)) as string[])];
    const projectId = integ.projectId;
    for (const subId of subIds) {
      const s = await this.kb.call(p, "GET", `/subscriptions/${subId}`);
      if (s.status !== 200) continue;
      const info = await this.subInfo(projectId, s.data);
      const r = await this.pool.query(`UPDATE subscription_state SET activated = true WHERE kb_subscription_id = $1 AND activated = false RETURNING plan_name`, [subId]);
      if (r.rowCount) await this.emit(integ, "subscription.activated", `activated:${subId}`, { customerId: accountId, subscriptionId: subId, ...info, trial: false });
      else {
        const known = await this.pool.query(`SELECT plan_name FROM subscription_state WHERE kb_subscription_id = $1`, [subId]);
        if (known.rowCount) {
          await this.emit(integ, "subscription.renewed", `renewed:${subId}:${kbInvoiceId}`, { customerId: accountId, subscriptionId: subId, ...info });
        } else {
          // The payment notification overtook the subscription one: record the subscription as activated now.
          await this.pool.query(`INSERT INTO subscription_state (kb_subscription_id, plan_name, price_minor, activated, quantity) VALUES ($1,$2,$3,true,$4) ON CONFLICT DO NOTHING`, [subId, info.plan, await this.subMonthly(p, s.data), info.quantity]);
          await this.emit(integ, "subscription.activated", `activated:${subId}`, { customerId: accountId, subscriptionId: subId, ...info, trial: false });
        }
      }
    }
  }

  /** Emits past_due / suspended / cancelled / resumed when the account's grace stage really changed. */
  private async stageChanged(p: ProjectCfg, integ: Integrator, accountId: string) {
    const r = await this.kb.call(p, "GET", `/accounts/${accountId}/overdue`);
    const raw: string = r.data?.name ?? "CLEAR";
    const stage = raw.includes("CLEAR") ? "CLEAR" : raw;
    const prev = await this.pool.query(
      `INSERT INTO account_state (kb_account_id, stage) VALUES ($1,'CLEAR') ON CONFLICT (kb_account_id) DO UPDATE SET kb_account_id = EXCLUDED.kb_account_id RETURNING stage`, [accountId]);
    const before: string = prev.rows[0].stage;
    if (before === stage) return;
    const upd = await this.pool.query(`UPDATE account_state SET stage = $2 WHERE kb_account_id = $1 AND stage = $3`, [accountId, stage, before]);
    if (!upd.rowCount) return; // another notification got there first
    const type = STAGE_EVENT[stage] ?? "subscription.past_due";
    const payload = { customerId: accountId, stage, previousStage: before, access: ACCESS[stage] ?? "none" };
    if (await this.stageNotify(integ.projectId, stage)) await this.emit(integ, type, `${type}:${accountId}:${before}>${stage}:${Date.now()}`, payload);
    else this.fire(integ.projectId, type, payload); // integrator not told (grace policy), but customer notices and rules still run
  }

  // ---- webhook worker ----
  start(intervalMs = 2000) {
    this.timer = setInterval(() => { this.tick().catch((e) => this.log.error(e, "delivery worker failed")); }, intervalMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); }

  /** One HTTP delivery. Tana's own test receiver (sandbox-receiver.ts) is reached through the local address. */
  private send(url: string, secret: string, event: { id: string; type: string; payload: unknown }) {
    const t = sandboxTarget(url);
    return deliverWebhook(t.url, secret, event, { allowInsecure: this.allowInsecure || t.local });
  }

  /** Delivers due webhook events. Claims rows with SKIP LOCKED so several gateway instances can run side by side. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      // Pushing next_attempt_at forward is the claim: a crash mid-delivery just means a retry a minute later.
      const due = await this.pool.query(
        `UPDATE events SET next_attempt_at = now() + interval '60 seconds'
         WHERE seq IN (SELECT seq FROM events WHERE status = 'pending' AND mode = 'webhook' AND next_attempt_at <= now()
                       AND integrator_id IN (SELECT id FROM integrators WHERE callback_url IS NOT NULL) ORDER BY seq LIMIT 20 FOR UPDATE SKIP LOCKED)
         RETURNING *`);
      for (const row of due.rows.sort((a, b) => Number(a.seq) - Number(b.seq))) await this.attempt(row);
      if (Date.now() - this.lastEscalation > 10 * 60_000) { this.lastEscalation = Date.now(); await this.escalateMissingUrls(); }
    } finally {
      this.busy = false;
    }
  }

  private lastEscalation = 0;
  /** PRV-4: events cannot be delivered while an integrator has no webhook URL. After an hour an admin is alerted. */
  private async escalateMissingUrls() {
    const r = await this.pool.query(
      `SELECT e.project_id, i.id, i.name, count(*)::int AS n FROM events e JOIN integrators i ON i.id = e.integrator_id
       WHERE e.status = 'pending' AND i.callback_url IS NULL AND e.created_at < now() - interval '1 hour' GROUP BY e.project_id, i.id, i.name`);
    for (const x of r.rows) {
      await this.raiseAlert(x.project_id, "no_webhook_url", x.id, `${x.n} event(s) for ${x.name} are waiting because it has no webhook URL. Ask the product team to register one (PUT /v1/webhook) or set it in the Integrators tab.`);
    }
  }

  private async attempt(row: any) {
    const ir = await this.pool.query(`SELECT * FROM integrators WHERE id = $1`, [row.integrator_id]);
    const integ = integratorFromRow(ir.rows[0]);
    const started = Date.now();
    const result = integ.callbackUrl
      ? await this.send(integ.callbackUrl, integ.webhookSecret, { id: row.id, type: row.type, payload: row.payload })
      : { ok: false, error: "no callback URL configured" };
    const attempts = row.attempts + 1;
    await this.pool.query(`INSERT INTO delivery_attempts (event_id, ok, http_status, error, duration_ms) VALUES ($1,$2,$3,$4,$5)`,
      [row.id, result.ok, result.status ?? null, result.error ?? null, Date.now() - started]);
    if (result.ok) {
      // A 2xx from the integrator's endpoint is its acknowledgement (PRV-4).
      await this.pool.query(`UPDATE events SET status = 'acked', attempts = $2, last_status = $3, last_error = NULL, acked_at = now() WHERE id = $1`, [row.id, attempts, result.status ?? null]);
      await this.resolveAlert("delivery_failed", row.id);
      return;
    }
    const delay = nextDelaySec(attempts, this.maxAttempts, this.backoffBase);
    await this.pool.query(
      `UPDATE events SET status = $2, attempts = $3, last_status = $4, last_error = $5, next_attempt_at = now() + ($6 || ' seconds')::interval WHERE id = $1`,
      [row.id, delay === null ? "failed" : "pending", attempts, result.status ?? null, result.error ?? `HTTP ${result.status}`, String(delay ?? 0)]);
    if (delay === null) {
      this.log.error({ eventId: row.id, integrator: integ.name }, "webhook delivery gave up; needs an admin (PRV-4)");
      await this.raiseAlert(integ.projectId, "delivery_failed", row.id,
        `Webhook delivery to ${integ.name} failed after ${attempts} attempts: ${row.type} (${result.error ?? "HTTP " + result.status}). Replay it from the Deliveries tab once the integrator's endpoint is back.`);
    }
  }

  // ---- retry by hand (Jobs page), like Stripe's "Resend" or Svix's "Retry" ----
  /**
   * Sends ONE webhook again right now and returns how it went. It is the SAME event (same id and data, so the
   * receiver can drop a duplicate; new timestamp and signature). The try is added to the event's history, marked as
   * done by hand. A manual try does not restart Tana's automatic schedule: a webhook that was given up stays
   * "failed" unless this try delivers it. integratorIds limits it to a team's own apps.
   */
  async retryNow(projectId: string, eventId: string, by: string, integratorIds?: string[]) {
    // Claim it, so the automatic worker does not send it at the same moment.
    const c = await this.pool.query(`UPDATE events SET next_attempt_at = CASE WHEN status = 'pending' THEN now() + interval '60 seconds' ELSE next_attempt_at END
      WHERE project_id = $1 AND id = $2 AND status <> 'acked' AND ($3::uuid[] IS NULL OR integrator_id = ANY($3::uuid[])) RETURNING *`, [projectId, eventId, integratorIds ?? null]);
    const row = c.rows[0];
    if (!row) return null;
    const integ = integratorFromRow((await this.pool.query(`SELECT * FROM integrators WHERE id = $1`, [row.integrator_id])).rows[0]);
    if (!integ.callbackUrl) {
      await this.pool.query(`UPDATE events SET next_attempt_at = now() WHERE id = $1 AND status = 'pending'`, [row.id]);
      return { delivered: false, noUrl: true, status: "waiting_url", app: integ.name, message: `${integ.name} has no webhook URL yet: there is nowhere to send it.` };
    }
    const started = Date.now();
    const result = await this.send(integ.callbackUrl, integ.webhookSecret, { id: row.id, type: row.type, payload: row.payload });
    const ms = Date.now() - started;
    await this.pool.query(`INSERT INTO delivery_attempts (event_id, ok, http_status, error, duration_ms, manual, by_who) VALUES ($1,$2,$3,$4,$5,true,$6)`,
      [row.id, result.ok, result.status ?? null, result.error ?? null, ms, by]);
    if (result.ok) {
      await this.pool.query(`UPDATE events SET status = 'acked', attempts = attempts + 1, last_status = $2, last_error = NULL, acked_at = now() WHERE id = $1`, [row.id, result.status ?? null]);
      await this.resolveAlert("delivery_failed", row.id);
    } else {
      await this.pool.query(`UPDATE events SET attempts = attempts + 1, last_status = $2, last_error = $3 WHERE id = $1`, [row.id, result.status ?? null, result.error ?? `HTTP ${result.status}`]);
    }
    return { delivered: result.ok, httpStatus: result.status ?? null, error: result.ok ? null : (result.error ?? `HTTP ${result.status}`), ms,
      status: result.ok ? "delivered" : row.status === "failed" ? "failed" : "retrying", app: integ.name };
  }

  /** Retry all failed webhooks (of one app, or of the team's apps / the product), one after the other, up to 50. */
  async retryAllFailed(projectId: string, by: string, integratorIds?: string[], onlyIntegrator?: string) {
    const r = await this.pool.query(`SELECT id FROM events WHERE project_id = $1 AND status = 'failed' AND ($2::uuid[] IS NULL OR integrator_id = ANY($2::uuid[]))
      AND ($3::uuid IS NULL OR integrator_id = $3) ORDER BY seq LIMIT 50`, [projectId, integratorIds ?? null, onlyIntegrator ?? null]);
    const out = { tried: 0, delivered: 0, failed: 0, noUrl: 0, lastError: null as string | null };
    for (const x of r.rows) {
      const res = await this.retryNow(projectId, x.id, by, integratorIds);
      if (!res) continue;
      out.tried++;
      if (res.delivered) out.delivered++; else if ((res as any).noUrl) out.noUrl++; else { out.failed++; out.lastError = res.error ?? null; }
    }
    return out;
  }

  /** One webhook in full: what it is about (customer), its data, and every try (automatic and by hand). */
  async webhookDetails(projectId: string, eventId: string, integratorIds?: string[]) {
    const r = await this.pool.query(`SELECT e.*, i.name AS app, i.callback_url,
        (SELECT c.payload FROM events c WHERE c.integrator_id = e.integrator_id AND c.type = 'customer.created' AND c.payload->>'customerId' = e.payload->>'customerId' LIMIT 1) AS customer
      FROM events e JOIN integrators i ON i.id = e.integrator_id
      WHERE e.project_id = $1 AND e.id = $2 AND ($3::uuid[] IS NULL OR e.integrator_id = ANY($3::uuid[]))`, [projectId, eventId, integratorIds ?? null]);
    const e = r.rows[0];
    if (!e) return null;
    const tries = await this.pool.query(`SELECT at, ok, http_status, error, duration_ms, manual, by_who FROM delivery_attempts WHERE event_id = $1 ORDER BY id DESC LIMIT 50`, [eventId]);
    return {
      id: e.id, type: e.type, app: e.app, sentTo: e.callback_url, createdAt: e.created_at, deliveredAt: e.acked_at,
      status: e.status === "acked" ? "delivered" : e.status === "pending" && !e.callback_url ? "waiting_url" : e.status === "pending" && e.attempts > 0 ? "retrying" : e.status === "pending" ? "queued" : "failed",
      nextAutomaticTry: e.status === "pending" && e.callback_url ? e.next_attempt_at : null,
      customer: e.payload?.customerId ? { id: e.payload.customerId, name: e.customer?.name ?? null, email: e.customer?.email ?? null, externalKey: e.customer?.externalKey ?? null } : null,
      data: e.payload,
      tries: tries.rows.map((t) => ({ at: t.at, delivered: t.ok, httpStatus: t.http_status, error: t.error, ms: t.duration_ms, byHand: t.manual, by: t.by_who })),
    };
  }

  // ---- staff alerts (NTF-3) ----
  /** Opens an alert (one open alert per subject) and emails it when SMTP_URL and ALERT_EMAIL_TO are set. */
  async raiseAlert(projectId: string | null, kind: string, ref: string, message: string) {
    const r = await this.pool.query(`INSERT INTO alerts (project_id, kind, ref, message) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [projectId, kind, ref, message]);
    if (!r.rowCount || !process.env.SMTP_URL || !process.env.ALERT_EMAIL_TO) return;
    try {
      await nodemailer.createTransport(process.env.SMTP_URL).sendMail({
        from: process.env.ALERT_EMAIL_FROM ?? "tana@localhost", to: process.env.ALERT_EMAIL_TO,
        subject: projectId ? `[Tana] ${kind.replace(/_/g, " ")} in ${projectId}` : `[Tana] PROBLEM: ${kind.replace(/^system_/, "").replace(/_/g, " ")}`, text: message,
      });
      await this.pool.query(`UPDATE alerts SET emailed = true WHERE id = $1`, [r.rows[0].id]);
    } catch (e) {
      this.log.error(e, "could not email the alert; it is still shown in the portal");
    }
  }
  async resolveAlert(kind: string, ref: string) {
    await this.pool.query(`UPDATE alerts SET resolved_at = now() WHERE kind = $1 AND ref = $2 AND resolved_at IS NULL`, [kind, ref]);
  }
  /** An admin closes an alert that needs no further action. */
  async dismissAlert(projectId: string, id: string) {
    const r = await this.pool.query(`UPDATE alerts SET resolved_at = now() WHERE (project_id = $1 OR project_id IS NULL) AND id = $2 AND resolved_at IS NULL`, [projectId, id]);
    return (r.rowCount ?? 0) > 0;
  }
  async openAlerts(projectId: string) {
    const r = await this.pool.query(`SELECT id, kind, ref, message, created_at, emailed FROM alerts WHERE (project_id = $1 OR project_id IS NULL) AND resolved_at IS NULL ORDER BY id DESC LIMIT 100`, [projectId]);
    return r.rows.map((a) => ({ id: String(a.id), kind: a.kind, ref: a.ref, message: a.message, createdAt: a.created_at, emailed: a.emailed }));
  }

  /** Sends a test event right now and reports the outcome (POST /v1/webhooks/test). */
  async sendTest(integ: Integrator) {
    if (!integ.callbackUrl) return { ok: false, error: "no callback URL configured" };
    return this.send(integ.callbackUrl, integ.webhookSecret, { id: "test_" + randomBytes(8).toString("hex"), type: "webhook.test", payload: { message: "Tana test event" } });
  }

  // ---- admin ----
  async deliveries(projectId: string, limit = 200) {
    const r = await this.pool.query(
      `SELECT e.seq, e.id, e.type, e.mode, e.status, e.attempts, e.last_status, e.last_error, e.created_at, e.acked_at, e.next_attempt_at, i.name AS integrator
       FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE e.project_id = $1 ORDER BY e.seq DESC LIMIT $2`, [projectId, limit]);
    return r.rows.map((e) => ({ seq: String(e.seq), id: e.id, type: e.type, mode: e.mode, status: e.status, attempts: e.attempts, lastStatus: e.last_status, lastError: e.last_error,
      createdAt: e.created_at, ackedAt: e.acked_at, nextAttemptAt: e.next_attempt_at, integrator: e.integrator }));
  }
  /** DLV-3: put a failed or stuck webhook event back in the queue. */
  async replay(projectId: string, eventId: string) {
    const r = await this.pool.query(`UPDATE events SET status = 'pending', next_attempt_at = now(), mode = 'webhook' WHERE project_id = $1 AND id = $2 AND status <> 'acked'`, [projectId, eventId]);
    return (r.rowCount ?? 0) > 0;
  }
  async summary(projectId: string) {
    const r = await this.pool.query(
      `SELECT count(*) FILTER (WHERE status = 'failed') AS failed,
              count(*) FILTER (WHERE status = 'pending' AND mode = 'webhook' AND attempts > 0) AS retrying,
              count(*) FILTER (WHERE status = 'pending' AND integrator_id IN (SELECT id FROM integrators WHERE callback_url IS NULL)) AS waiting_url
       FROM events WHERE project_id = $1`, [projectId]);
    return { failed: Number(r.rows[0].failed), retrying: Number(r.rows[0].retrying), waitingForWebhookUrl: Number(r.rows[0].waiting_url) };
  }
}
