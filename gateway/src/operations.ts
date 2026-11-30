import { Pool } from "pg";
import { KeyStore } from "./keys";
import { ReportService } from "./reports";

/**
 * Operations pages, on both Kaui sites (INSA admin: one product at a time; product team: its own product and apps):
 *
 *  - Tasks     "Needs attention" found automatically (failed webhooks, events waiting for a webhook URL, late
 *              buyers, bank transfers, stuck payments, failed jobs, open alerts, app requests) plus a simple
 *              to-do list people add to and tick off (staff_tasks; audience 'insa' or 'team').
 *  - Jobs      the background work: webhook queue (with retry), scheduled jobs (grace extensions), payment checks.
 *  - API logs  every /v1 call: when, app, method, route, status, time, error message.
 *
 * A team scope limits everything to the team's own apps (integrators and API keys) inside the product.
 */
export interface Scope { teamIntegratorIds?: string[]; teamKeyIds?: string[]; /** the team (developer account): its own to-do list */ teamId?: string; }
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export class OperationsService {
  constructor(private pool: Pool, private keys: KeyStore, private reports: ReportService) {}

  /** Restricts a query on a customer id column to the team's own customers (the ones its apps created). */
  private custScope(scope: Scope, col: string, at: number): [string, unknown[]] {
    return scope.teamIntegratorIds ? [` AND ${col} IN (SELECT kb_account_id FROM customer_owners WHERE integrator_id = ANY($${at}::uuid[]))`, [scope.teamIntegratorIds]] : ["", []];
  }

  /** Restricts an events query to the team's integrators: [sql, params] to append. */
  private evScope(scope: Scope, at: number): [string, unknown[]] {
    return scope.teamIntegratorIds ? [` AND e.integrator_id = ANY($${at}::uuid[])`, [scope.teamIntegratorIds]] : ["", []];
  }

  // ------------------------------------------------------------------------------------------------ tasks
  async tasks(pid: string, scope: Scope, audience: "insa" | "team") {
    const team = audience === "team";
    const [es, ep] = this.evScope(scope, 2);
    // Each item says WHY it is here, its EFFECT, WHAT TO DO, and the ITEMS involved (like an incident in Stripe or Datadog).
    type Item = { label: string; detail?: string; at?: Date; ref?: string };
    const attention: { kind: string; title: string; detail: string; reason?: string; effect?: string; todo?: string; items?: Item[]; more?: number;
      count?: number; ref?: string; at?: Date; action?: string }[] = [];
    const who = (name: string | null, id: string | null) => name ? name : id ? "customer " + id.slice(0, 8) : "no customer";
    const custName = `(SELECT c.payload->>'name' FROM events c WHERE c.integrator_id = e.integrator_id AND c.type = 'customer.created' AND c.payload->>'customerId' = e.payload->>'customerId' LIMIT 1)`;

    // Failed webhooks, one item per app (with the webhooks in it)
    const failed = await this.pool.query(`SELECT e.id, e.type, e.attempts, e.last_error, e.last_status, e.created_at, i.id AS app_id, i.name, i.callback_url,
        e.payload->>'customerId' AS customer_id, ${custName} AS customer_name
      FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE e.project_id = $1 AND e.status = 'failed'${es} ORDER BY e.seq DESC LIMIT 200`, [pid, ...ep]);
    const byApp = new Map<string, any[]>();
    for (const e of failed.rows) byApp.set(e.app_id, [...(byApp.get(e.app_id) ?? []), e]);
    for (const [appId, rows] of byApp) {
      const last = rows[0];
      attention.push({ kind: "webhook_failed", title: `${rows.length} webhook(s) to ${last.name} were not delivered`, count: rows.length, ref: appId, at: last.created_at, action: "retry_all",
        detail: `${last.name}: Tana gave up after ${last.attempts} tries each.`,
        reason: `Your server at ${last.callback_url ?? "(no URL)"} did not accept them: last answer ${last.last_error ?? (last.last_status ? "HTTP " + last.last_status : "none")}.`,
        effect: "Your product does not know about these changes, so the customers below may not have the access they paid for (or keep access they should lose).",
        todo: "Make your server answer HTTP 2xx (check its logs for the error above), then click Retry all. Each webhook is sent again at once and you see the result.",
        items: rows.slice(0, 8).map((e) => ({ label: `${e.type} · ${who(e.customer_name, e.customer_id)}`, detail: e.last_error ?? (e.last_status ? "HTTP " + e.last_status : ""), at: e.created_at, ref: e.id })),
        more: Math.max(0, rows.length - 8) });
    }

    // Webhooks waiting for a URL, one item per app
    const waiting = await this.pool.query(`SELECT i.id AS app_id, i.name, e.id, e.type, e.created_at, e.payload->>'customerId' AS customer_id, ${custName} AS customer_name
      FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE e.project_id = $1 AND e.status = 'pending' AND i.callback_url IS NULL${es} ORDER BY e.seq DESC LIMIT 200`, [pid, ...ep]);
    const waitApp = new Map<string, any[]>();
    for (const e of waiting.rows) waitApp.set(e.app_id, [...(waitApp.get(e.app_id) ?? []), e]);
    for (const [appId, rows] of waitApp) attention.push({ kind: "no_webhook_url", title: `${rows.length} webhook(s) waiting: ${rows[0].name} has no webhook URL`, count: rows.length, ref: appId,
      detail: `${rows[0].name} has no webhook URL yet.`,
      reason: "A webhook is sent TO your server, and Tana does not have your server's address yet. Nothing can be sent (or retried) before that.",
      effect: "Your product is not told about new customers, bills, payments or cancellations, so it cannot give or remove access.",
      todo: "Save your webhook URL (Jobs page, or Developer tools > 1. Webhook). The waiting webhooks go out at once; nothing is lost.",
      items: rows.slice(0, 8).map((e) => ({ label: `${e.type} · ${who(e.customer_name, e.customer_id)}`, at: e.created_at, ref: e.id })), more: Math.max(0, rows.length - 8) });

    // Late buyers: INSA sees the whole product; a team only the customers its own apps created.
    let late = 0;
    if (scope.teamIntegratorIds) {
      late = (await this.pool.query(`SELECT count(*)::int AS n FROM account_state a JOIN customer_owners o ON o.kb_account_id = a.kb_account_id
        WHERE o.project_id = $1 AND o.integrator_id = ANY($2::uuid[]) AND a.stage <> 'CLEAR'`, [pid, scope.teamIntegratorIds])).rows[0].n;
    } else {
      const d = await this.reports.dashboard(pid).catch(() => null);
      late = d ? d.overdue.customers : 0;
    }
    if (late > 0) {
      const lateRows = await this.pool.query(`SELECT a.kb_account_id, a.stage,
          (SELECT c.payload->>'name' FROM events c WHERE c.type = 'customer.created' AND c.payload->>'customerId' = a.kb_account_id::text LIMIT 1) AS name
        FROM account_state a JOIN customer_owners o ON o.kb_account_id = a.kb_account_id
        WHERE o.project_id = $1 AND a.stage <> 'CLEAR' AND ($2::uuid[] IS NULL OR o.integrator_id = ANY($2::uuid[])) LIMIT 8`, [pid, scope.teamIntegratorIds ?? null]);
      const stageText: Record<string, string> = { GRACE: "1+ day late (full access)", LIMITED: "7+ days late (limited)", SUSPENDED: "14+ days late (access paused)", CANCELLED: "30+ days late (cancelled)" };
      attention.push({ kind: "late_buyers", title: `${late} buyer(s) are late paying`, count: late,
        detail: team ? "Remind them yourself (you get subscription.past_due webhooks). See Subscribers." : "The product team reminds them. Grace extensions: Customers.",
        reason: "Their bill is past its due date and not paid.",
        effect: "1 day late: past due (full access). 7 days: limited. 14 days: access paused. 30 days: subscription cancelled.",
        todo: team ? "Remind them in your product (you get a webhook at each step). They pay with the bill's pay link." : "The product team reminds them; give a grace extension in Customers if agreed.",
        items: lateRows.rows.map((x) => ({ label: x.name ?? "customer " + String(x.kb_account_id).slice(0, 8), detail: stageText[x.stage] ?? x.stage })), more: Math.max(0, late - lateRows.rows.length) });
    }

    const [ts, tp] = this.custScope(scope, "c.kb_account_id", 2);
    const transfers = await this.pool.query(`SELECT count(*)::int AS n FROM bank_transfers b JOIN checkouts c ON c.id = b.checkout_id
      WHERE b.project_id = $1 AND b.status = 'submitted'${ts}`, [pid, ...tp]);
    if (transfers.rows[0].n) attention.push({ kind: "bank_transfers", title: `${transfers.rows[0].n} bank transfer(s) to check`, count: transfers.rows[0].n,
      detail: team ? "Finance checks the receipts; the subscription starts when they confirm." : "Check the receipts in Payments > Bank transfers and confirm or reject.",
      reason: "Buyers paid by bank transfer and uploaded a receipt.", effect: "Their subscription starts only when the transfer is confirmed.",
      todo: team ? "Nothing for you: finance confirms. You get payment.succeeded when they do." : "Check each receipt against the bank statement, then confirm or reject." });

    const stuck = await this.pool.query(`SELECT count(*)::int AS n FROM checkouts c WHERE c.project_id = $1 AND c.status = 'pending' AND c.started_at < now() - interval '1 hour'${ts}`, [pid, ...tp]);
    if (stuck.rows[0].n) attention.push({ kind: "stuck_payments", title: `${stuck.rows[0].n} payment(s) waiting over an hour for the provider`, count: stuck.rows[0].n,
      detail: "Tana keeps asking the provider. If a buyer says they paid, check Jobs > Payment checks.",
      reason: "The payment provider (Telebirr, CBE Birr, ...) has not confirmed these payments yet.", effect: "The buyer may have paid but does not have access yet.",
      todo: "Tana keeps asking the provider by itself. If a buyer says they paid, look the payment up in Jobs > Payment checks." });

    if (!team) {
      const jobs = await this.pool.query(`SELECT count(*)::int AS n FROM jobs WHERE project_id = $1 AND status = 'failed'`, [pid]);
      if (jobs.rows[0].n) attention.push({ kind: "jobs_failed", title: `${jobs.rows[0].n} background job(s) failed`, count: jobs.rows[0].n, detail: "Retry them in Jobs > Scheduled jobs." });
      const alerts = await this.pool.query(`SELECT id, kind, message, created_at FROM alerts WHERE (project_id = $1 OR project_id IS NULL) AND resolved_at IS NULL AND kind <> 'delivery_failed' ORDER BY id DESC LIMIT 20`, [pid]);
      for (const a of alerts.rows) attention.push({ kind: "alert", title: a.kind.replace(/_/g, " "), detail: a.message, at: a.created_at, ref: String(a.id), action: "dismiss" });
      const reqs = await this.pool.query(`SELECT count(*)::int AS n FROM key_requests WHERE status = 'pending'`);
      if (reqs.rows[0].n) attention.push({ kind: "app_requests", title: `${reqs.rows[0].n} app request(s) waiting for approval`, count: reqs.rows[0].n, detail: "All products. See App requests." });
    }

    // The to-do list: INSA's for the product; a team's own (other teams on the same product do not see it).
    const todo = await this.pool.query(`SELECT id, text, kb_account_id, source, done, done_by, created_at FROM staff_tasks
      WHERE project_id = $1 AND audience = $2 AND ($3::uuid IS NULL OR team_id = $3) ORDER BY done, id DESC LIMIT 200`, [pid, audience, team ? scope.teamId ?? null : null]);
    return {
      attention,
      todo: todo.rows.map((t) => ({ id: String(t.id), text: t.text, customerId: t.kb_account_id, by: t.source, done: t.done, doneBy: t.done_by, createdAt: t.created_at })),
    };
  }

  async addTask(pid: string, audience: "insa" | "team", text: string, by: string, teamId?: string) {
    const t = String(text ?? "").trim();
    if (t.length < 3 || t.length > 500) throw fail(400, "Write the task in 3 to 500 characters");
    const r = await this.pool.query(`INSERT INTO staff_tasks (project_id, text, source, audience, team_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [pid, t, by, audience, teamId ?? null]);
    return { id: String(r.rows[0].id) };
  }

  async doneTask(pid: string, audience: "insa" | "team", id: string, by: string, teamId?: string) {
    if (!/^\d{1,18}$/.test(id)) throw fail(404, "Task not found");
    const r = await this.pool.query(`UPDATE staff_tasks SET done = true, done_by = $4 WHERE project_id = $1 AND audience = $2 AND id = $3 AND NOT done
      AND ($5::uuid IS NULL OR team_id = $5)`, [pid, audience, id, by, teamId ?? null]);
    if (!r.rowCount) throw fail(404, "Task not found or already done");
  }

  /** How much needs looking at in a product for this scope (used to point a team at its other data: live or test). */
  async counts(pid: string, scope: Scope) {
    const [es, ep] = this.evScope(scope, 2);
    const r = await this.pool.query(`SELECT count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
        count(*) FILTER (WHERE e.status = 'pending' AND e.attempts > 0)::int AS retrying,
        count(*) FILTER (WHERE e.status = 'pending')::int AS waiting
      FROM events e WHERE e.project_id = $1${es}`, [pid, ...ep]);
    const calls = scope.teamKeyIds ? (await this.pool.query(`SELECT count(*)::int AS n FROM api_calls WHERE project_id = $1 AND key_id = ANY($2::text[])
      AND at > now() - interval '30 days'`, [pid, scope.teamKeyIds])).rows[0].n : 0;
    const invoices = (await this.pool.query(`SELECT count(*)::int AS n FROM legal_invoices WHERE project_id = $1`, [pid]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;
    return { ...(r.rows[0] as { failed: number; retrying: number; waiting: number }), calls, invoices };
  }

  // ------------------------------------------------------------------------------------------------ jobs
  async jobs(pid: string, scope: Scope) {
    const [es, ep] = this.evScope(scope, 2);
    const counts = await this.pool.query(`SELECT
        count(*) FILTER (WHERE e.status = 'pending' AND e.attempts = 0)::int AS queued,
        count(*) FILTER (WHERE e.status = 'pending' AND e.attempts > 0)::int AS retrying,
        count(*) FILTER (WHERE e.status = 'failed')::int AS failed,
        count(*) FILTER (WHERE e.status = 'acked' AND e.acked_at > now() - interval '24 hours')::int AS delivered24h,
        count(*) FILTER (WHERE e.status = 'failed' AND e.created_at > now() - interval '24 hours')::int AS failed24h
      FROM events e WHERE e.project_id = $1${es}`, [pid, ...ep]);
    // Delivery rating, last 24 hours: of the webhooks that finished (delivered or given up), how many arrived.
    const c0 = counts.rows[0] as { delivered24h: number; failed24h: number };
    const done = c0.delivered24h + c0.failed24h, rate = done ? c0.delivered24h / done : null;
    const rating = { rate: rate === null ? null : Math.round(rate * 1000) / 10, delivered: c0.delivered24h, failed: c0.failed24h,
      label: rate === null ? "No webhooks yet" : rate >= 0.99 ? "Excellent" : rate >= 0.95 ? "Good" : rate >= 0.8 ? "Fair" : "Poor",
      level: rate === null ? "none" : rate >= 0.95 ? "good" : rate >= 0.8 ? "warn" : "bad" };
    const open = await this.pool.query(`SELECT e.id, e.type, e.status, e.attempts, e.next_attempt_at, e.last_status, e.last_error, e.created_at, i.name AS app, i.callback_url IS NULL AS no_url,
        e.payload->>'customerId' AS customer_id,
        (SELECT c.payload->>'name' FROM events c WHERE c.integrator_id = e.integrator_id AND c.type = 'customer.created' AND c.payload->>'customerId' = e.payload->>'customerId' LIMIT 1) AS customer_name
      FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE e.project_id = $1 AND e.status <> 'acked'${es} ORDER BY e.seq DESC LIMIT 100`, [pid, ...ep]);
    const scheduled = scope.teamIntegratorIds ? { rows: [] as any[] } : await this.pool.query(
      `SELECT id, kind, kb_account_id, run_at, status, created_at FROM jobs WHERE project_id = $1 AND kind = 'extension_end' ORDER BY id DESC LIMIT 100`, [pid]);
    const [cs, cp] = this.custScope(scope, "c.kb_account_id", 2);
    const payments = await this.pool.query(`SELECT c.id, c.channel, c.provider_ref, c.status, c.amount_minor, c.currency, c.started_at, c.last_error FROM checkouts c
      WHERE c.project_id = $1 AND c.status = 'pending'${cs} ORDER BY c.started_at DESC NULLS LAST LIMIT 100`, [pid, ...cp]);
    return {
      webhooks: { ...counts.rows[0], rating, items: open.rows.map((e) => ({ id: e.id, type: e.type, app: e.app, customerId: e.customer_id, customerName: e.customer_name,
        status: e.no_url && e.status === "pending" ? "waiting_url" : e.attempts > 0 && e.status === "pending" ? "retrying" : e.status,
        attempts: e.attempts, nextAttemptAt: e.next_attempt_at, lastStatus: e.last_status, lastError: e.last_error, createdAt: e.created_at })) },
      scheduled: scheduled.rows.map((j) => ({ id: String(j.id), kind: "End of a grace extension", customerId: j.kb_account_id, runAt: j.run_at, status: j.status, createdAt: j.created_at })),
      paymentChecks: payments.rows.map((c) => ({ id: c.id, channel: c.channel, providerRef: c.provider_ref, amountMinor: String(c.amount_minor), currency: String(c.currency).trim(), startedAt: c.started_at, lastError: c.last_error })),
    };
  }

  /** Puts a failed webhook back in the queue (the team only for its own apps). */
  async retryWebhook(pid: string, eventId: string, scope: Scope) {
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) throw fail(404, "Webhook not found");
    const [es, ep] = this.evScope(scope, 3);
    const r = await this.pool.query(`UPDATE events e SET status = 'pending', next_attempt_at = now(), mode = 'webhook'
      WHERE e.project_id = $1 AND e.id = $2 AND e.status <> 'acked'${es}`, [pid, eventId, ...ep]);
    if (!r.rowCount) throw fail(404, "Webhook not found or already delivered");
  }

  /** Runs a failed scheduled job again (INSA). */
  async retryJob(pid: string, id: string) {
    if (!/^\d{1,18}$/.test(id)) throw fail(404, "Job not found");
    const r = await this.pool.query(`UPDATE jobs SET status = 'waiting', run_at = now() WHERE project_id = $1 AND id = $2 AND status = 'failed' AND kind = 'extension_end'`, [pid, id]);
    if (!r.rowCount) throw fail(404, "Job not found or not failed");
  }

  // ------------------------------------------------------------------------------------------------ API logs
  async apiLogs(pid: string, scope: Scope, q: { errors?: boolean; app?: string; limit?: number }) {
    const ids = scope.teamKeyIds ?? null;
    const appKeys = q.app ? this.keys.list().filter((k) => k.integrator === q.app && k.projects.includes(pid)).map((k) => k.id) : null;
    const params: unknown[] = [pid];
    let where = `project_id = $1`;
    if (ids) { params.push(ids); where += ` AND key_id = ANY($${params.length}::text[])`; }
    if (appKeys) { params.push(appKeys); where += ` AND key_id = ANY($${params.length}::text[])`; }
    const sumWhere = where;
    if (q.errors) where += ` AND status >= 400`;
    params.push(Math.min(Math.max(q.limit ?? 200, 1), 500));
    const rows = await this.pool.query(`SELECT id, key_id, method, route, status, duration_ms, error, at FROM api_calls WHERE ${where} ORDER BY id DESC LIMIT $${params.length}`, params);
    const sum = await this.pool.query(`SELECT count(*)::int AS calls, count(*) FILTER (WHERE status >= 400)::int AS errors,
        coalesce(round(avg(duration_ms)), 0)::int AS avg_ms, coalesce(percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::int AS p95_ms
      FROM api_calls WHERE ${sumWhere} AND at > now() - interval '24 hours'`, params.slice(0, -1));
    const keyInfo = new Map(this.keys.list().map((k) => [k.id, k]));
    // Calls made by an AI assistant: show its MCP key (name and prefix), not the internal key behind it.
    const usedIds = [...new Set(rows.rows.map((c) => c.key_id))];
    const mcp = new Map(usedIds.length ? (await this.pool.query(`SELECT key_id, mcp_prefix, name FROM mcp_keys WHERE key_id = ANY($1::text[]) AND mcp_prefix IS NOT NULL`, [usedIds])
      .catch(() => ({ rows: [] as any[] }))).rows.map((x) => [x.key_id, "MCP: " + x.name + " (" + x.mcp_prefix + ")"]) : []);
    const apps = [...new Set(this.keys.list().filter((k) => k.projects.includes(pid) && (!ids || ids.includes(k.id))).map((k) => k.integrator))].sort();
    return {
      last24h: { calls: sum.rows[0].calls, errors: sum.rows[0].errors, avgMs: sum.rows[0].avg_ms, p95Ms: sum.rows[0].p95_ms },
      apps,
      calls: rows.rows.map((c) => ({ id: String(c.id), at: c.at, app: keyInfo.get(c.key_id)?.integrator ?? "?", key: mcp.get(c.key_id) ?? keyInfo.get(c.key_id)?.prefix ?? c.key_id,
        method: c.method, route: c.route, status: c.status, ms: c.duration_ms, error: c.error })),
    };
  }
}
