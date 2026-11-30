import { Pool, PoolClient } from "pg";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { KillBill, ProjectCfg } from "./kb";
import { vat, vatFromGross, formatInvoiceNo } from "./billing";
import { decrypt, encrypt } from "./crypto";

/**
 * Legal invoice layer (SRS INV). Kill Bill decides WHAT is owed; this decides the legal document:
 * gap-free number, VAT split, seller and buyer TIN, immutability, credit notes.
 *  - Kill Bill invoice unpaid  -> proforma  (series PRO)
 *  - Kill Bill invoice paid    -> tax invoice (series INV) + ledger entries
 *  - refund / correction       -> credit note (series CRN) against a tax invoice
 */
export type Kind = "proforma" | "tax" | "credit_note";
const PREFIX: Record<Kind, string> = { proforma: "PRO", tax: "INV", credit_note: "CRN" };

export interface InvoiceLine { description: string; netMinor: string; }
export interface LegalInvoice {
  id: string; projectId: string; number: string; kind: Kind; kbInvoiceId: string; kbAccountId: string;
  buyerName: string; buyerTin: string | null; lines: InvoiceLine[];
  netMinor: bigint; vatMinor: bigint; totalMinor: bigint; vatRateBp: number; currency: string;
  sellerName: string; sellerTin: string; reason: string | null; creditFor: string | null; creditForNumber?: string | null;
  issuedAt: Date;
}

const toMinor = (amount: number) => BigInt(Math.round(amount * 100));

const fromRow = (r: any): LegalInvoice => ({
  id: r.id, projectId: r.project_id, number: r.number, kind: r.kind, kbInvoiceId: r.kb_invoice_id, kbAccountId: r.kb_account_id,
  buyerName: r.buyer_name, buyerTin: r.buyer_tin ? decrypt(r.buyer_tin) : null, lines: r.lines,
  netMinor: BigInt(r.net_minor), vatMinor: BigInt(r.vat_minor), totalMinor: BigInt(r.total_minor), vatRateBp: r.vat_rate_bp, currency: r.currency.trim(),
  sellerName: r.seller_name, sellerTin: r.seller_tin, reason: r.reason, creditFor: r.credit_for, creditForNumber: r.credit_for_number ?? null,
  issuedAt: r.issued_at,
});

/** JSON-safe view (bigint -> string of minor units). */
export const toJson = (i: LegalInvoice) => ({ ...i, netMinor: i.netMinor.toString(), vatMinor: i.vatMinor.toString(), totalMinor: i.totalMinor.toString() });

export class InvoiceService {
  constructor(private pool: Pool, private kb: KillBill, private projects: Record<string, ProjectCfg>) {}
  /** Set by the gateway: readable line text for a Kill Bill invoice item ("Business Standard x 200 users"). */
  describeLine: (projectId: string, item: any) => Promise<string | undefined> = async () => undefined;

  /** Applies the schema, mirrors project settings from config, and encrypts any buyer TIN stored in plain text. */
  async init(schemaFile: string) {
    await this.pool.query(readFileSync(schemaFile, "utf8"));
    const part2 = schemaFile.replace(/schema\.sql$/, "schema-2.sql");
    if (part2 !== schemaFile && existsSync(part2)) await this.pool.query(readFileSync(part2, "utf8"));
    for (const id of Object.keys(this.projects)) await this.registerProject(id);
    const plain = await this.pool.query(`SELECT id, buyer_tin FROM legal_invoices WHERE buyer_tin IS NOT NULL AND buyer_tin NOT LIKE 'enc:v1:%'`);
    if (plain.rowCount) {
      // One-off migration. Issued invoices are immutable, so the guard is lifted only inside this transaction and
      // only the storage form of buyer_tin changes: the value an invoice shows stays the same.
      await this.tx(async (c) => {
        await c.query(`ALTER TABLE legal_invoices DISABLE TRIGGER invoices_immutable`);
        for (const row of plain.rows) await c.query(`UPDATE legal_invoices SET buyer_tin = $2 WHERE id = $1`, [row.id, encrypt(row.buyer_tin)]);
        await c.query(`ALTER TABLE legal_invoices ENABLE TRIGGER invoices_immutable`);
      });
    }
    return plain.rowCount ?? 0;
  }

  /** Makes a project known to the database (called at startup and when a product is created in the portal). */
  async registerProject(id: string) {
    const p = this.projects[id];
    await this.pool.query(
      `INSERT INTO projects (id, name, currency, vat_rate_bp, prices_include_vat, seller_name, seller_tin, seller_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO UPDATE SET name=$2, currency=$3, vat_rate_bp=$4, prices_include_vat=$5, seller_name=$6, seller_tin=$7, seller_address=$8`,
      [id, p.name, p.currency, p.vatRateBp ?? 1500, p.pricesIncludeVat ?? true, p.sellerName ?? p.name, p.sellerTin ?? "UNSET", p.sellerAddress ?? null]);
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }

  /** Next number in a series. Row lock + same transaction as the insert = no gaps, no duplicates. */
  private async allocate(c: PoolClient, projectId: string, kind: Kind, year: number) {
    const seriesId = `${projectId}:${kind}:${year}`;
    await c.query(`INSERT INTO invoice_series (id, project_id, kind, prefix, year) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
      [seriesId, projectId, kind, PREFIX[kind], year]);
    const r = await c.query(`UPDATE invoice_series SET next_no = next_no + 1 WHERE id = $1 RETURNING next_no - 1 AS seq`, [seriesId]);
    const seq = BigInt(r.rows[0].seq);
    const code = this.projects[projectId]?.invoiceCode;
    return { seriesId, seq, number: formatInvoiceNo(code ? `${PREFIX[kind]}-${code}` : PREFIX[kind], year, seq) };
  }

  private async ledger(c: PoolClient, inv: { id: string; projectId: string; net: bigint; vat: bigint; total: bigint; currency: string }, reverse: boolean) {
    const txn = randomUUID();
    const rows: [string, bigint, bigint][] = reverse
      ? [["revenue", inv.net, 0n], ["vat_payable", inv.vat, 0n], ["receivable", 0n, inv.total]]
      : [["receivable", inv.total, 0n], ["revenue", 0n, inv.net], ["vat_payable", 0n, inv.vat]];
    for (const [account, debit, credit] of rows) {
      if (debit === 0n && credit === 0n) continue;
      await c.query(`INSERT INTO ledger_entries (txn_id, project_id, account, debit_minor, credit_minor, currency, invoice_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [txn, inv.projectId, account, debit.toString(), credit.toString(), inv.currency, inv.id]);
    }
  }

  /**
   * Issues whatever legal documents a Kill Bill invoice is due: a proforma while unpaid, a tax invoice once paid.
   * Safe to call any number of times (unique index on kb_invoice_id + kind).
   */
  async syncKbInvoice(projectId: string, kbInvoiceId: string): Promise<LegalInvoice[]> {
    const p = this.projects[projectId];
    const r = await this.kb.call(p, "GET", `/invoices/${kbInvoiceId}`);
    if (r.status !== 200) throw new Error(`Kill Bill invoice ${kbInvoiceId} not found`);
    const kbInv = r.data;
    const gross = toMinor(kbInv.amount ?? 0);
    if (gross <= 0n) return []; // free plans and trials need no legal document
    const paid = toMinor(kbInv.balance ?? 0) <= 0n;
    const wanted: Kind[] = paid ? ["tax"] : ["proforma"];

    const acc = await this.kb.call(p, "GET", `/accounts/${kbInv.accountId}`);
    const fields = await this.kb.call(p, "GET", `/accounts/${kbInv.accountId}/customFields`);
    const buyerTin = ((fields.data as any[]) ?? []).find((f) => f.name === "TIN")?.value ?? null;
    const rateBp = p.vatRateBp ?? 1500;
    const includeVat = p.pricesIncludeVat ?? true;
    const split = (amount: bigint) => (includeVat ? vatFromGross(amount, rateBp) : vat(amount, rateBp));
    const totals = split(gross);
    const items = ((kbInv.items as any[]) ?? []).filter((i) => (i.amount ?? 0) !== 0);
    const names = await Promise.all(items.map((i) => this.describeLine(projectId, i).catch(() => undefined)));
    const lines: InvoiceLine[] = items.map((i, n) => {
      const net = split(toMinor(Math.abs(i.amount))).net;
      return {
        description: [names[n] ?? i.prettyPlanName ?? i.planName ?? i.description ?? i.itemType, i.startDate && i.endDate ? `${i.startDate} to ${i.endDate}` : i.startDate].filter(Boolean).join(", "),
        netMinor: (i.amount < 0 ? -net : net).toString(),
      };
    });

    const out: LegalInvoice[] = [];
    for (const kind of wanted) {
      const existing = await this.pool.query(`SELECT * FROM legal_invoices WHERE kb_invoice_id = $1 AND kind = $2`, [kbInvoiceId, kind]);
      if (existing.rowCount) { out.push(fromRow(existing.rows[0])); continue; }
      try {
        out.push(await this.tx(async (c) => {
          const n = await this.allocate(c, projectId, kind, new Date().getUTCFullYear());
          const ins = await c.query(
            `INSERT INTO legal_invoices (project_id, series_id, seq, number, kind, kb_invoice_id, kb_account_id, buyer_name, buyer_tin, lines,
               net_minor, vat_minor, total_minor, vat_rate_bp, currency, seller_name, seller_tin)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
            [projectId, n.seriesId, n.seq.toString(), n.number, kind, kbInvoiceId, kbInv.accountId, acc.data?.name ?? "Unknown buyer", buyerTin ? encrypt(buyerTin) : null, JSON.stringify(lines),
              totals.net.toString(), totals.vat.toString(), totals.total.toString(), rateBp, kbInv.currency ?? p.currency, p.sellerName ?? p.name, p.sellerTin ?? "UNSET"]);
          const inv = fromRow(ins.rows[0]);
          if (kind === "tax") await this.ledger(c, { id: inv.id, projectId, net: totals.net, vat: totals.vat, total: totals.total, currency: inv.currency }, false);
          return inv;
        }));
      } catch (e: any) {
        if (e.code !== "23505") throw e; // lost a race with another sync: the other one issued it
        const again = await this.pool.query(`SELECT * FROM legal_invoices WHERE kb_invoice_id = $1 AND kind = $2`, [kbInvoiceId, kind]);
        if (again.rowCount) out.push(fromRow(again.rows[0]));
      }
    }
    return out;
  }

  /** Brings every invoice of one Kill Bill account up to date. */
  async syncAccount(projectId: string, kbAccountId: string) {
    const r = await this.kb.call(this.projects[projectId], "GET", `/accounts/${kbAccountId}/invoices`);
    for (const inv of (r.data as any[]) ?? []) {
      // The list endpoint reports amount 0 unless items are requested, so let syncKbInvoice load and judge each one.
      await this.syncKbInvoice(projectId, inv.invoiceId);
    }
  }

  /** Brings every account of a project up to date (used by the admin "refresh"). */
  async syncProject(projectId: string) {
    const r = await this.kb.call(this.projects[projectId], "GET", "/accounts/pagination?limit=1000");
    for (const a of (r.data as any[]) ?? []) await this.syncAccount(projectId, a.accountId);
  }

  /**
   * Refunds the payment behind a Kill Bill invoice through the payment channel and adjusts the invoice, so the
   * customer does not owe the amount again. Returns the refunded amount, or throws if there is nothing to refund.
   */
  async refund(projectId: string, kbInvoiceId: string, actor: string, atProvider?: (kbPaymentId: string, amountMinor: bigint) => Promise<string>): Promise<number> {
    const p = this.projects[projectId];
    const r = await this.kb.call(p, "GET", `/invoices/${kbInvoiceId}/payments`);
    const pay = ((r.data as any[]) ?? []).find((x) => (x.purchasedAmount ?? 0) - (x.refundedAmount ?? 0) > 0 &&
      (x.transactions ?? []).some((t: any) => t.transactionType === "PURCHASE" && t.status === "SUCCESS"));
    if (!pay) throw Object.assign(new Error("No successful payment left to refund on this invoice"), { status: 409 });
    const amount = Math.round((pay.purchasedAmount - (pay.refundedAmount ?? 0)) * 100) / 100;
    // Kill Bill needs the refund tied to the invoice lines it reverses; otherwise the invoice would be owed again.
    const inv = await this.kb.call(p, "GET", `/invoices/${kbInvoiceId}`);
    const adjustments = ((inv.data?.items as any[]) ?? []).filter((i) => (i.amount ?? 0) > 0).map((i) => ({ invoiceItemId: i.invoiceItemId, amount: i.amount }));
    // The money goes back through the channel it came in on first; only then is the refund recorded in Kill Bill.
    const providerNote = atProvider ? await atProvider(pay.paymentId, BigInt(Math.round(amount * 100))) : undefined;
    const res = await this.kb.call(p, "POST", `/invoicePayments/${pay.paymentId}/refunds`, { amount, isAdjusted: true, adjustments }, actor);
    if (res.status >= 300) throw Object.assign(new Error("The payment channel refused the refund"), { status: 502 });
    await this.pool.query(`INSERT INTO audit_log (actor, action, object, detail) VALUES ($1,'payment.refunded',$2,$3)`,
      [actor, pay.paymentId, JSON.stringify({ kbInvoiceId, amount, providerNote })]);
    return amount;
  }

  /** Full credit note against a tax invoice (refund or correction). The original is never edited. */
  async creditNote(invoiceId: string, reason: string, actor: string): Promise<LegalInvoice> {
    return this.tx(async (c) => {
      const o = await c.query(`SELECT * FROM legal_invoices WHERE id = $1 FOR SHARE`, [invoiceId]);
      if (!o.rowCount) throw Object.assign(new Error("Invoice not found"), { status: 404 });
      const orig = fromRow(o.rows[0]);
      if (orig.kind !== "tax") throw Object.assign(new Error("Only a tax invoice can be credited"), { status: 400 });
      const dup = await c.query(`SELECT 1 FROM legal_invoices WHERE credit_for = $1`, [invoiceId]);
      if (dup.rowCount) throw Object.assign(new Error("This invoice already has a credit note"), { status: 409 });
      const n = await this.allocate(c, orig.projectId, "credit_note", new Date().getUTCFullYear());
      const ins = await c.query(
        `INSERT INTO legal_invoices (project_id, series_id, seq, number, kind, kb_invoice_id, kb_account_id, buyer_name, buyer_tin, lines,
           net_minor, vat_minor, total_minor, vat_rate_bp, currency, seller_name, seller_tin, reason, credit_for)
         VALUES ($1,$2,$3,$4,'credit_note',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
        [orig.projectId, n.seriesId, n.seq.toString(), n.number, orig.kbInvoiceId, orig.kbAccountId, orig.buyerName, orig.buyerTin ? encrypt(orig.buyerTin) : null, JSON.stringify(orig.lines),
          orig.netMinor.toString(), orig.vatMinor.toString(), orig.totalMinor.toString(), orig.vatRateBp, orig.currency, orig.sellerName, orig.sellerTin, reason, orig.id]);
      const cn = fromRow(ins.rows[0]);
      await this.ledger(c, { id: cn.id, projectId: orig.projectId, net: orig.netMinor, vat: orig.vatMinor, total: orig.totalMinor, currency: orig.currency }, true);
      await c.query(`INSERT INTO audit_log (actor, action, object, detail) VALUES ($1,'credit_note.issued',$2,$3)`,
        [actor, cn.number, JSON.stringify({ against: orig.number, reason })]);
      return { ...cn, creditForNumber: orig.number };
    });
  }

  private static readonly SELECT = `SELECT i.*, o.number AS credit_for_number FROM legal_invoices i LEFT JOIN legal_invoices o ON o.id = i.credit_for`;

  async list(projectId: string, limit = 200): Promise<LegalInvoice[]> {
    const r = await this.pool.query(`${InvoiceService.SELECT} WHERE i.project_id = $1 ORDER BY i.issued_at DESC, i.seq DESC LIMIT $2`, [projectId, limit]);
    return r.rows.map(fromRow);
  }
  async get(projectId: string, id: string): Promise<LegalInvoice | undefined> {
    const r = await this.pool.query(`${InvoiceService.SELECT} WHERE i.project_id = $1 AND i.id = $2`, [projectId, id]);
    return r.rowCount ? fromRow(r.rows[0]) : undefined;
  }
  /** Best legal document for a Kill Bill invoice: the tax invoice if there is one, otherwise the proforma. */
  async forKbInvoice(projectId: string, kbInvoiceId: string): Promise<LegalInvoice | undefined> {
    const r = await this.pool.query(`${InvoiceService.SELECT} WHERE i.project_id = $1 AND i.kb_invoice_id = $2 AND i.kind <> 'credit_note' ORDER BY (i.kind = 'tax') DESC LIMIT 1`, [projectId, kbInvoiceId]);
    return r.rowCount ? fromRow(r.rows[0]) : undefined;
  }
  /** Integrity checks used by tests: numbering gaps per series and unbalanced ledger transactions. */
  async integrity() {
    const gaps = await this.pool.query(`SELECT series_id, count(*) AS issued, max(seq) AS highest FROM legal_invoices GROUP BY series_id HAVING count(*) <> max(seq)`);
    const unbalanced = await this.pool.query(`SELECT txn_id FROM ledger_entries GROUP BY txn_id HAVING sum(debit_minor) <> sum(credit_minor)`);
    return { seriesWithGaps: gaps.rowCount, unbalancedLedgerTxns: unbalanced.rowCount };
  }
}
