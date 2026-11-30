import { Pool } from "pg";
import PDFDocument from "pdfkit";
import { KillBill, ProjectCfg } from "./kb";
import { formatMoney } from "./billing";

/**
 * Dashboards (ADM-4) and reports (ADM-5). Money comes from the legal invoice layer (what was actually invoiced and
 * credited), customer state from Kill Bill. Reports export as CSV or PDF.
 */
export const REPORTS = {
  vat: "VAT report by month",
  invoices: "Invoice register",
  payments: "Payments received",
  subscriptions: "Subscriptions",
  overdue: "Overdue customers",
} as const;
export type ReportKind = keyof typeof REPORTS;
interface Table { title: string; columns: string[]; rows: (string | number)[][]; totals?: (string | number)[]; }
const m = (x: bigint | string | number) => formatMoney(BigInt(x));

export class ReportService {
  constructor(private pool: Pool, private kb: KillBill, private projects: Record<string, ProjectCfg>) {}

  private accountCache = new Map<string, { at: number; data: Promise<AccountRow[]> }>();
  /**
   * Every customer of a product with its subscriptions and grace stage. Kill Bill has no single call for that, so it
   * is two calls per customer: at most 8 at a time (all at once overloads Kill Bill and calls time out), every page of
   * customers (not only the first 1,000), and kept for 60 seconds so opening several pages does not ask again.
   */
  private accounts(projectId: string): Promise<AccountRow[]> {
    const hit = this.accountCache.get(projectId);
    if (hit && Date.now() - hit.at < 60_000) return hit.data;
    const data = this.loadAccounts(projectId);
    this.accountCache.set(projectId, { at: Date.now(), data });
    data.catch(() => this.accountCache.delete(projectId)); // a failure is not kept
    return data;
  }
  private async loadAccounts(projectId: string): Promise<AccountRow[]> {
    const cfg = this.projects[projectId];
    const accounts: any[] = [];
    for (let offset = 0; ; offset += 500) {
      const r = await this.kb.call(cfg, "GET", `/accounts/pagination?offset=${offset}&limit=500&accountWithBalance=true`);
      const page = (r.data as any[]) ?? [];
      accounts.push(...page);
      if (page.length < 500) break;
    }
    return mapLimit(accounts, 8, async (a) => {
      const [bundles, overdue] = await Promise.all([kb(this.kb, cfg, `/accounts/${a.accountId}/bundles`), kb(this.kb, cfg, `/accounts/${a.accountId}/overdue`)]);
      const subs = ((bundles as any[]) ?? []).flatMap((b) => b.subscriptions ?? []).filter((s: any) => s.productCategory === "BASE");
      const raw: string = (overdue as any)?.name ?? "CLEAR";
      return { id: a.accountId, name: a.name, email: a.email, balance: a.accountBalance ?? 0, stage: raw.includes("CLEAR") ? "CLEAR" : raw, subs };
    });
  }

  /** ADM-4 dashboard numbers. */
  async dashboard(projectId: string) {
    const cfg = this.projects[projectId];
    const [rev, acc, pays, del] = await Promise.all([
      this.pool.query(
        `SELECT to_char(date_trunc('month', issued_at), 'YYYY-MM') AS month,
                sum(CASE WHEN kind = 'tax' THEN net_minor ELSE -net_minor END) AS net,
                sum(CASE WHEN kind = 'tax' THEN total_minor ELSE -total_minor END) AS gross
         FROM legal_invoices WHERE project_id = $1 AND kind IN ('tax','credit_note') AND issued_at > date_trunc('month', now()) - interval '11 months'
         GROUP BY 1 ORDER BY 1`, [projectId]),
      this.accounts(projectId),
      this.kb.call(cfg, "GET", "/payments/pagination?limit=1000"),
      this.pool.query(`SELECT count(*) FILTER (WHERE status = 'failed')::int AS failed FROM events WHERE project_id = $1`, [projectId]),
    ]);
    const subs = acc.flatMap((a) => a.subs);
    const active = subs.filter((s: any) => s.state === "ACTIVE").length;
    const trial = subs.filter((s: any) => s.state === "ACTIVE" && s.phaseType === "TRIAL").length;
    const cancelled30 = await this.pool.query(
      `SELECT count(DISTINCT payload->>'subscriptionId')::int AS n FROM events WHERE project_id = $1 AND type = 'subscription.cancelled' AND created_at > now() - interval '30 days'`, [projectId]);
    const churnBase = active + cancelled30.rows[0].n;
    const since = Date.now() - 30 * 86400_000;
    const last = (p: any) => (p.transactions ?? [])[(p.transactions ?? []).length - 1] ?? {};
    const failedPayments = ((pays.data as any[]) ?? []).filter((p) => ["PAYMENT_FAILURE", "PLUGIN_FAILURE"].includes(last(p).status) && Date.parse(last(p).effectiveDate) > since).length;
    const failedCheckouts = await this.pool.query(`SELECT count(*)::int AS n FROM checkouts WHERE project_id = $1 AND status = 'failed' AND created_at > now() - interval '30 days'`, [projectId]);
    const overdue = acc.filter((a) => a.stage !== "CLEAR");
    const months = rev.rows.map((r) => ({ month: r.month, netMinor: String(r.net), grossMinor: String(r.gross) }));
    const thisMonth = new Date().toISOString().slice(0, 7);
    return {
      currency: cfg.currency,
      revenueThisMonthMinor: months.find((x) => x.month === thisMonth)?.grossMinor ?? "0",
      revenueByMonth: months,
      activeSubscriptions: active, inTrial: trial,
      churn30d: { cancelled: cancelled30.rows[0].n, ratePct: churnBase ? Math.round((cancelled30.rows[0].n / churnBase) * 1000) / 10 : 0 },
      overdue: { customers: overdue.length, amountMinor: String(Math.round(overdue.reduce((s, a) => s + Math.max(0, a.balance) * 100, 0))),
        byStage: Object.fromEntries(["GRACE", "LIMITED", "SUSPENDED", "CANCELLED"].map((s) => [s, overdue.filter((a) => a.stage === s).length])) },
      failedPayments30d: failedPayments + failedCheckouts.rows[0].n,
      deliveryFailures: del.rows[0].failed,
    };
  }

  /** Builds one report as a table. from/to are ISO dates (inclusive). */
  async build(projectId: string, kind: ReportKind, from: string, to: string): Promise<Table> {
    const cur = this.projects[projectId].currency;
    const range = [projectId, from, to];
    if (kind === "vat") {
      const r = await this.pool.query(
        `SELECT to_char(date_trunc('month', issued_at), 'YYYY-MM') AS month,
                count(*) FILTER (WHERE kind = 'tax') AS invoices, count(*) FILTER (WHERE kind = 'credit_note') AS credits,
                sum(CASE WHEN kind = 'tax' THEN net_minor ELSE -net_minor END) AS net,
                sum(CASE WHEN kind = 'tax' THEN vat_minor ELSE -vat_minor END) AS vat,
                sum(CASE WHEN kind = 'tax' THEN total_minor ELSE -total_minor END) AS total
         FROM legal_invoices WHERE project_id = $1 AND kind IN ('tax','credit_note') AND issued_at >= $2::date AND issued_at < $3::date + 1
         GROUP BY 1 ORDER BY 1`, range);
      const sum = (k: string) => r.rows.reduce((s, x) => s + BigInt(x[k]), 0n);
      return { title: `VAT report (${cur})`, columns: ["Month", "Tax invoices", "Credit notes", "Taxable amount", "VAT", "Total"],
        rows: r.rows.map((x) => [x.month, Number(x.invoices), Number(x.credits), m(x.net), m(x.vat), m(x.total)]),
        totals: ["Total", r.rows.reduce((s, x) => s + Number(x.invoices), 0), r.rows.reduce((s, x) => s + Number(x.credits), 0), m(sum("net")), m(sum("vat")), m(sum("total"))] };
    }
    if (kind === "invoices") {
      const r = await this.pool.query(
        `SELECT i.number, i.kind, i.issued_at, i.buyer_name, i.net_minor, i.vat_minor, i.total_minor, o.number AS credits
         FROM legal_invoices i LEFT JOIN legal_invoices o ON o.id = i.credit_for
         WHERE i.project_id = $1 AND i.issued_at >= $2::date AND i.issued_at < $3::date + 1 ORDER BY i.issued_at, i.number`, range);
      return { title: `Invoice register (${cur})`, columns: ["Number", "Type", "Date", "Buyer", "Net", "VAT", "Total", "Credits"],
        rows: r.rows.map((x) => [x.number, x.kind, x.issued_at.toISOString().slice(0, 10), x.buyer_name, m(x.net_minor), m(x.vat_minor), m(x.total_minor), x.credits ?? ""]) };
    }
    if (kind === "payments") {
      const r = await this.pool.query(
        `SELECT c.paid_at, c.channel, c.provider_ref, c.amount_minor, c.kb_payment_id,
                (SELECT number FROM legal_invoices li WHERE li.kb_invoice_id = c.kb_invoice_id AND li.kind = 'tax' LIMIT 1) AS invoice
         FROM checkouts c WHERE c.project_id = $1 AND c.status = 'paid' AND c.paid_at >= $2::date AND c.paid_at < $3::date + 1 ORDER BY c.paid_at`, range);
      const total = r.rows.reduce((s, x) => s + BigInt(x.amount_minor), 0n);
      return { title: `Payments received (${cur})`, columns: ["Date", "Channel", "Provider reference", "Tax invoice", "Amount"],
        rows: r.rows.map((x) => [x.paid_at.toISOString().slice(0, 16).replace("T", " "), x.channel, x.provider_ref, x.invoice ?? "", m(x.amount_minor)]),
        totals: ["Total", "", "", "", m(total)] };
    }
    const acc = await this.accounts(projectId);
    if (kind === "subscriptions") {
      return { title: "Subscriptions", columns: ["Customer", "Email", "Plan", "State", "Phase", "Started", "Paid through", "Billing stage"],
        rows: acc.flatMap((a) => a.subs.map((s: any) => [a.name ?? "", a.email ?? "", s.planName, s.state, s.phaseType, s.startDate ?? "", s.chargedThroughDate ?? "", a.stage])) };
    }
    const owing = acc.filter((a) => a.balance > 0).sort((x, y) => y.balance - x.balance);
    return { title: `Overdue customers (${cur})`, columns: ["Customer", "Email", "Billing stage", "Amount owed"],
      rows: owing.map((a) => [a.name ?? "", a.email ?? "", a.stage, m(Math.round(a.balance * 100))]),
      totals: ["Total", "", "", m(Math.round(owing.reduce((s, a) => s + a.balance * 100, 0)))] };
  }

  toCsv(t: Table) {
    const cell = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    return [t.columns, ...t.rows, ...(t.totals ? [t.totals] : [])].map((r) => r.map(cell).join(",")).join("\n") + "\n";
  }

  toPdf(t: Table, projectName: string, from: string, to: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: "A4", layout: t.columns.length > 5 ? "landscape" : "portrait", margin: 36 });
      const chunks: Buffer[] = [];
      doc.on("data", (c) => chunks.push(c)).on("end", () => resolve(Buffer.concat(chunks))).on("error", reject);
      doc.fontSize(16).fillColor("#0b2e6b").text(t.title);
      doc.fontSize(9).fillColor("#667085").text(`${projectName}  |  ${from} to ${to}  |  generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`);
      doc.moveDown();
      const width = doc.page.width - 72, colW = width / t.columns.length;
      const row = (cells: (string | number)[], bold = false) => {
        if (doc.y > doc.page.height - 60) doc.addPage();
        const y = doc.y;
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8).fillColor("#1c2536");
        let h = 0;
        cells.forEach((c, i) => { doc.text(String(c), 36 + i * colW, y, { width: colW - 4 }); h = Math.max(h, doc.y - y); });
        doc.y = y + h + 3;
        doc.moveTo(36, doc.y - 1).lineTo(36 + width, doc.y - 1).strokeColor("#e1e6ef").stroke();
      };
      row(t.columns, true);
      for (const r of t.rows) row(r);
      if (t.totals) row(t.totals, true);
      if (!t.rows.length) doc.font("Helvetica").fontSize(9).text("No rows in this period.");
      doc.end();
    });
  }
}

async function kb(client: KillBill, cfg: ProjectCfg, path: string) {
  const r = await client.call(cfg, "GET", path);
  return r.status === 200 ? r.data : undefined;
}

interface AccountRow { id: string; name: string; email: string; balance: number; stage: string; subs: any[] }

/** Runs fn over items with at most `limit` running at once; results keep the items' order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}
