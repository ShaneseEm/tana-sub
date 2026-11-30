import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { Pool } from "pg";
import { KillBill, ProjectCfg } from "./kb";
import { decrypt, encrypt } from "./crypto";

/**
 * Projects (SRS PRJ): one per INSA product. Each project is its own Kill Bill tenant, so its customers, plans,
 * invoices and payments are separate from every other product's. Stored in the platform database (table
 * product_configs, one row per product, the Kill Bill tenant secret encrypted with DATA_KEY). Before 2026-11-24 they
 * lived in config/projects.json: on the first start that file is imported once and renamed.
 */
export const PROJECT_ID = /^[a-z][a-z0-9-]{2,30}$/;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const stored = (p: ProjectCfg) => JSON.stringify({ ...p, kbTenantSecret: encrypt(p.kbTenantSecret) });

/**
 * Loads every product from the database into `into` (the one shared object the whole gateway uses).
 * The first time, products still in the old JSON file are imported and the file is renamed.
 */
export async function loadProjects(pool: Pool, into: Record<string, ProjectCfg>, legacyFile?: string, log?: { info: (o: any, m?: string) => void }) {
  await pool.query(`CREATE TABLE IF NOT EXISTS product_configs (
    id text PRIMARY KEY, cfg jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`);
  const n = (await pool.query(`SELECT count(*)::int AS n FROM product_configs`)).rows[0].n;
  if (!n && legacyFile && existsSync(legacyFile)) {
    // The file holds the tenant secrets encrypted already, as the table does. Its order is kept.
    const raw: Record<string, ProjectCfg> = JSON.parse(readFileSync(legacyFile, "utf8"));
    let i = 0;
    for (const [id, p] of Object.entries(raw)) {
      await pool.query(`INSERT INTO product_configs (id, cfg, created_at) VALUES ($1,$2, now() + $3 * interval '1 millisecond') ON CONFLICT DO NOTHING`, [id, JSON.stringify(p), i++]);
    }
    renameSync(legacyFile, legacyFile + ".imported");
    log?.info({ products: Object.keys(raw).length, file: legacyFile + ".imported" }, "products moved from the JSON file into the database");
  }
  const r = await pool.query(`SELECT id, cfg FROM product_configs ORDER BY created_at, id`);
  for (const k of Object.keys(into)) delete into[k];
  for (const row of r.rows) into[row.id] = { ...row.cfg, kbTenantSecret: decrypt(row.cfg.kbTenantSecret) };
  return into;
}

export class ProjectService {
  constructor(private pool: Pool, private projects: Record<string, ProjectCfg>, private kb: KillBill,
              private overdueFile: string, private afterCreate: (id: string) => Promise<void>) {}

  private async save(id: string, p: ProjectCfg) {
    await this.pool.query(`INSERT INTO product_configs (id, cfg) VALUES ($1,$2) ON CONFLICT (id) DO UPDATE SET cfg = EXCLUDED.cfg, updated_at = now()`, [id, stored(p)]);
  }

  list() {
    return Object.entries(this.projects).map(([id, p]) => ({
      id, name: p.name, currency: p.currency, vatRateBp: p.vatRateBp ?? 1500, pricesIncludeVat: p.pricesIncludeVat ?? true,
      sellerName: p.sellerName ?? p.name, sellerTin: p.sellerTin ?? "", invoiceCode: p.invoiceCode ?? "",
      sellerAddress: p.sellerAddress ?? "", bankDetails: p.bankDetails ?? "", internal: !!p.internal, testOf: p.testOf ?? null,
      allowDuplicateEmails: !!p.allowDuplicateEmails, allowSameSubscription: !!p.allowSameSubscription,
    }));
  }

  /** Settings that can change after creation. Tenant, catalog name and invoice code never change. */
  async updateSettings(id: string, input: { bankDetails?: string; sellerAddress?: string; allowDuplicateEmails?: unknown; allowSameSubscription?: unknown }) {
    const cur = this.projects[id];
    if (!cur) throw fail(404, "Unknown product");
    const p = { ...cur };
    if (input.bankDetails !== undefined) {
      const v = String(input.bankDetails).trim();
      if (v.length > 500) throw fail(400, "Bank details must be at most 500 characters");
      p.bankDetails = v || undefined;
    }
    if (input.sellerAddress !== undefined) p.sellerAddress = String(input.sellerAddress).trim().slice(0, 200) || undefined;
    for (const k of ["allowDuplicateEmails", "allowSameSubscription"] as const) {
      if (input[k] === undefined) continue;
      if (typeof input[k] !== "boolean") throw fail(400, k + " must be true or false");
      p[k] = input[k] as boolean;
    }
    await this.save(id, p);
    Object.assign(cur, p);
    // The product's TEST copy follows the same rules, so the sandbox behaves like the real product.
    for (const [tid, t] of Object.entries(this.projects)) {
      if (t.testOf !== id) continue;
      const tp = { ...t, allowDuplicateEmails: p.allowDuplicateEmails, allowSameSubscription: p.allowSameSubscription };
      await this.save(tid, tp); Object.assign(t, tp);
    }
    return this.list().find((x) => x.id === id);
  }

  /** Creates the Kill Bill tenant, loads the default grace policy, connects its event feed, and saves the project. */
  async create(input: { id?: string; name?: string; invoiceCode?: string; sellerName?: string; sellerTin?: string; vatRateBp?: number; pricesIncludeVat?: boolean; internal?: boolean; testOf?: string }) {
    const id = (input.id ?? "").trim(), name = (input.name ?? "").trim();
    if (!PROJECT_ID.test(id)) throw fail(400, "Product id must be 3 to 31 lowercase letters, digits or dashes, starting with a letter");
    if (name.length < 2 || name.length > 80) throw fail(400, "Product name must be 2 to 80 characters");
    if (this.projects[id]) throw fail(409, "A product with this id already exists");
    const sellerTin = (input.sellerTin ?? "").trim();
    if (!/^[0-9]{6,15}$/.test(sellerTin)) throw fail(400, "Seller TIN must be 6 to 15 digits");
    const vatRateBp = input.vatRateBp ?? 1500;
    if (!Number.isInteger(vatRateBp) || vatRateBp < 0 || vatRateBp > 5000) throw fail(400, "VAT rate must be between 0% and 50%");

    const invoiceCode = (input.invoiceCode ?? id).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10);
    if (invoiceCode.length < 2) throw fail(400, "Invoice code must have at least 2 letters or digits");
    if (Object.values(this.projects).some((p) => (p.invoiceCode ?? "") === invoiceCode)) throw fail(409, "Another product already uses this invoice code");
    const cfg: ProjectCfg = {
      name, currency: "ETB", kbTenantKey: id, kbTenantSecret: randomBytes(24).toString("base64url"), kbCatalogName: id, invoiceCode,
      vatRateBp, pricesIncludeVat: input.pricesIncludeVat ?? true, sellerName: (input.sellerName ?? "").trim() || name, sellerTin,
      ...(input.internal === true ? { internal: true } : {}),
      ...(input.testOf ? { testOf: input.testOf } : {}),
    };
    const status = await this.kb.createTenant(cfg.kbTenantKey, cfg.kbTenantSecret, "admin-portal");
    if (status === 409) throw fail(409, "Kill Bill already has a tenant with this id; choose another product id");
    if (status >= 300) throw fail(502, "Kill Bill could not create the tenant");
    const overdue = await this.kb.xml(cfg, "/overdue/xml", readFileSync(this.overdueFile, "utf8"), "admin-portal");
    if (overdue.status >= 300) throw fail(502, "Kill Bill refused the grace-period configuration");
    const cb = `${process.env.GATEWAY_INTERNAL_URL ?? "http://host.docker.internal:8000"}/internal/kb-events/${id}/${process.env.KB_EVENT_SECRET ?? "dev-event-secret"}`;
    const reg = await this.kb.call(cfg, "POST", `/tenants/registerNotificationCallback?cb=${encodeURIComponent(cb)}`, undefined, "admin-portal");
    if (reg.status >= 300) throw fail(502, "Kill Bill could not register the event feed");

    await this.save(id, cfg);
    this.projects[id] = cfg;
    await this.afterCreate(id);
    return this.list().find((p) => p.id === id);
  }
}
