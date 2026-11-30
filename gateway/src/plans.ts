import { Pool } from "pg";
import { KillBill, ProjectCfg } from "./kb";

/**
 * Plans per project (SRS PLN-1..5). Admins edit plans in the portal; this builds the Kill Bill catalog XML and
 * uploads it as a new catalog version. Kill Bill keeps existing subscribers on the version they bought, so a price
 * change only affects new buyers (PLN-3).
 *
 * Four kinds of plan, all built from standard Kill Bill features (Kill Bill itself is not changed):
 *   flat      one fixed price per period
 *   per_user  price per user per period, at least minQuantity users. The total (price x users) is set on each
 *             subscription as a Kill Bill price override.
 *   addon     an extra bought on top of a plan (e.g. one more videobridge), price per item; a Kill Bill ADD_ON
 *   usage     pay per use: an optional fixed fee plus unitPrice per unit used, billed at the end of the period
 *             (a Kill Bill CONSUMABLE usage, IN_ARREAR)
 * Every plan may carry a feature list (limits and switches) that is handed to the product as it is.
 */
export type Period = "MONTHLY" | "QUARTERLY" | "ANNUAL";
export type Kind = "flat" | "per_user" | "addon" | "usage";
export type Features = Record<string, string | number | boolean>;
export interface Plan {
  planId: string; product: string; billingPeriod: Period; priceMinor: number; trialDays: number; description: string | null; retired: boolean;
  kind: Kind; minQuantity: number; unit: string | null; unitPriceMinor: number | null; features: Features;
}
export interface PlanInput {
  planId: string; product: string; billingPeriod: string; priceMinor: number; trialDays: number; description?: string;
  kind?: string; minQuantity?: number; unit?: string | null; unitPriceMinor?: number | null; features?: unknown;
}
export const PLAN_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const PRODUCT = /^[A-Za-z][A-Za-z0-9 -]{0,39}$/;
export const KINDS: Kind[] = ["flat", "per_user", "addon", "usage"];
const UNIT = /^[a-z][a-z0-9_-]{0,29}$/;
const FEATURE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const PERIODS: Period[] = ["MONTHLY", "QUARTERLY", "ANNUAL"];
const fromRow = (r: any): Plan => ({
  planId: r.plan_id, product: r.product, billingPeriod: r.billing_period, priceMinor: Number(r.price_minor), trialDays: r.trial_days, description: r.description, retired: r.retired,
  kind: r.kind ?? "flat", minQuantity: r.min_quantity ?? 1, unit: r.unit ?? null, unitPriceMinor: r.unit_price_minor == null ? null : Number(r.unit_price_minor), features: r.features ?? {},
});
const money = (minor: number) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
/** Kill Bill names are XML NCNames: no spaces. "Pro Plus" is shown as typed but stored in Kill Bill as "Pro-Plus". */
const xmlName = (s: string) => s.trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

/** Checks a feature list: up to 30 entries, lowercase keys, values a number, true/false or a short text. */
export function checkFeatures(f: unknown): Features {
  if (f === undefined || f === null) return {};
  if (typeof f !== "object" || Array.isArray(f)) throw fail(400, 'features must be an object, for example {"max_users": 50, "recording": true}');
  const entries = Object.entries(f as Record<string, unknown>);
  if (entries.length > 30) throw fail(400, "A plan can have at most 30 features");
  const out: Features = {};
  for (const [k, v] of entries) {
    if (!FEATURE_KEY.test(k)) throw fail(400, `Feature name "${k}" must be lowercase letters, digits or _ (for example max_users)`);
    if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 100)) out[k] = v;
    else throw fail(400, `Feature "${k}" must be a number, true/false or a short text`);
  }
  return out;
}

/**
 * The features a customer has: the base plan's list plus each add-on's list times how many were bought.
 * Numbers add up, true switches a feature on, text replaces.
 */
export function mergeFeatures(items: { features: Features; quantity: number; addon: boolean }[]): Features {
  const out: Features = {};
  for (const it of [...items.filter((i) => !i.addon), ...items.filter((i) => i.addon)]) {
    for (const [k, v] of Object.entries(it.features)) {
      if (typeof v === "number") out[k] = (typeof out[k] === "number" ? (out[k] as number) : 0) + (it.addon ? v * it.quantity : v);
      else if (typeof v === "boolean") out[k] = out[k] === true || v;
      else out[k] = v;
    }
  }
  return out;
}

/** Kill Bill price override for a subscription of this plan with this many users or items (none when it is 1). */
export function priceOverride(plan: Plan, quantity: number) {
  if (quantity === 1 || (plan.kind !== "per_user" && plan.kind !== "addon")) return undefined;
  return [{ phaseType: "EVERGREEN", recurringPrice: (plan.priceMinor * quantity) / 100 }];
}

/** How many to bill: users for per-user plans, items for add-ons, always 1 otherwise. Throws a readable error. */
export function quantityFor(plan: Plan, requested: unknown): number {
  if (plan.kind !== "per_user" && plan.kind !== "addon") {
    if (requested !== undefined && requested !== null && Number(requested) !== 1) throw fail(400, `Plan ${plan.planId} has one fixed price; do not send quantity`);
    return 1;
  }
  const q = requested === undefined || requested === null ? plan.minQuantity : Number(requested);
  if (!Number.isInteger(q) || q < 1 || q > 100000) throw fail(400, "quantity must be a whole number from 1 to 100000");
  if (q < plan.minQuantity) throw fail(400, `Plan ${plan.planId} needs at least ${plan.minQuantity} ${plan.unit ?? "items"}`);
  return q;
}

/** Plan as the API shows it. Fields that do not apply to the plan's type are left out. */
export function planJson(p: Plan, currency: string) {
  return {
    plan: p.planId, type: p.kind, product: p.product, billingPeriod: p.billingPeriod, price: p.priceMinor / 100, currency, trialDays: p.trialDays,
    ...(p.kind === "per_user" ? { pricePer: p.unit ?? "user", minQuantity: p.minQuantity } : {}),
    ...(p.kind === "addon" ? { minQuantity: p.minQuantity } : {}),
    ...(p.kind === "usage" ? { unit: p.unit, unitPrice: (p.unitPriceMinor ?? 0) / 100 } : {}),
    features: p.features, description: p.description, retired: p.retired,
  };
}

export function buildCatalogXml(catalogName: string, currency: string, plans: Plan[], effectiveDate: Date): string {
  const kindOf = (product: string) => (plans.some((p) => p.product === product && p.kind === "addon") ? "ADD_ON" : "BASE");
  const products = [...new Set(plans.map((p) => p.product))];
  const addonProducts = products.filter((n) => kindOf(n) === "ADD_ON");
  const units = [...new Set(plans.filter((p) => p.kind === "usage" && p.unit).map((p) => p.unit as string))];
  const price = (minor: number) => `<price><currency>${currency}</currency><value>${money(minor)}</value></price>`;
  const recurring = (p: Plan) => `
        <recurring>
          <billingPeriod>${p.billingPeriod}</billingPeriod>
          <recurringPrice>${price(p.priceMinor)}</recurringPrice>
        </recurring>`;
  const usage = (p: Plan) => `
        <usages>
          <usage name="${p.planId}-usage" billingMode="IN_ARREAR" usageType="CONSUMABLE">
            <billingPeriod>${p.billingPeriod}</billingPeriod>
            <tiers><tier><blocks><tieredBlock><unit>${p.unit}</unit><size>1</size><prices>${price(p.unitPriceMinor ?? 0)}</prices><max>-1</max></tieredBlock></blocks></tier></tiers>
          </usage>
        </usages>`;
  const plan = (p: Plan) => `    <plan name="${p.planId}">
      <product>${xmlName(p.product)}</product>
      <recurringBillingMode>IN_ADVANCE</recurringBillingMode>${p.trialDays > 0 ? `
      <initialPhases>
        <phase type="TRIAL">
          <duration><unit>DAYS</unit><number>${p.trialDays}</number></duration>
          <fixed type="ONE_TIME"><fixedPrice/></fixed>
        </phase>
      </initialPhases>` : ""}
      <finalPhase type="EVERGREEN">
        <duration><unit>UNLIMITED</unit></duration>${p.kind === "usage" && p.priceMinor === 0 ? "" : recurring(p)}${p.kind === "usage" ? usage(p) : ""}
      </finalPhase>
    </plan>`;
  const productXml = (n: string) => kindOf(n) === "ADD_ON" || !addonProducts.length
    ? `    <product name="${xmlName(n)}"><category>${kindOf(n)}</category></product>`
    : `    <product name="${xmlName(n)}"><category>BASE</category><available>${addonProducts.map((a) => `<addonProduct>${xmlName(a)}</addonProduct>`).join("")}</available></product>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<!-- Generated by Tana from the plans table. Do not edit by hand. -->
<catalog xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="CatalogSchema.xsd">
  <effectiveDate>${effectiveDate.toISOString().replace(/\.\d{3}Z$/, "+00:00")}</effectiveDate>
  <catalogName>${xmlName(catalogName)}</catalogName>
  <currencies><currency>${currency}</currency></currencies>
  ${units.length ? `<units>${units.map((u) => `<unit name="${u}"/>`).join("")}</units>` : "<units/>"}
  <products>
${products.map(productXml).join("\n")}
  </products>
  <rules>
    <changePolicy><changePolicyCase><policy>END_OF_TERM</policy></changePolicyCase></changePolicy>
    <changeAlignment><changeAlignmentCase><alignment>START_OF_BUNDLE</alignment></changeAlignmentCase></changeAlignment>
    <cancelPolicy><cancelPolicyCase><policy>END_OF_TERM</policy></cancelPolicyCase></cancelPolicy>
    <createAlignment><createAlignmentCase><alignment>START_OF_BUNDLE</alignment></createAlignmentCase></createAlignment>
    <billingAlignment><billingAlignmentCase><alignment>ACCOUNT</alignment></billingAlignmentCase></billingAlignment>
    <priceList><priceListCase><toPriceList>DEFAULT</toPriceList></priceListCase></priceList>
  </rules>
  <plans>
${plans.map(plan).join("\n")}
  </plans>
  <priceLists>
    <defaultPriceList name="DEFAULT">
      <plans>
${plans.map((p) => `        <plan>${p.planId}</plan>`).join("\n")}
      </plans>
    </defaultPriceList>
  </priceLists>
</catalog>
`;
}

/** What one Kill Bill subscription is, in Tana terms. */
export interface SubItem { plan: string; type: Kind | null; quantity: number; addonOf: string | null; features: Features; product: string | null; unit: string | null }

export class PlanService {
  private lastPublished = new Map<string, number>();

  constructor(private pool: Pool, private kb: KillBill, private projects: Record<string, ProjectCfg>) {}

  async list(projectId: string, includeRetired = true): Promise<Plan[]> {
    const r = await this.pool.query(`SELECT * FROM plans WHERE project_id = $1 ${includeRetired ? "" : "AND NOT retired"} ORDER BY price_minor, plan_id`, [projectId]);
    return r.rows.map(fromRow);
  }
  async get(projectId: string, planId: string): Promise<Plan | undefined> {
    const r = await this.pool.query(`SELECT * FROM plans WHERE project_id = $1 AND plan_id = $2`, [projectId, planId]);
    return r.rowCount ? fromRow(r.rows[0]) : undefined;
  }
  /** True when new buyers may be put on this plan. */
  async sellable(projectId: string, planId: string) {
    const p = await this.get(projectId, planId);
    return !!p && !p.retired;
  }
  /** The plan if new buyers may be put on it, else a readable 400. */
  async forSale(projectId: string, planId: unknown): Promise<Plan> {
    const p = typeof planId === "string" && PLAN_ID.test(planId) ? await this.get(projectId, planId) : undefined;
    if (!p || p.retired) throw Object.assign(fail(400, `Plan ${String(planId)} does not exist or is no longer sold`), { code: "plan_not_available" });
    return p;
  }

  /** Kill Bill renames a plan whose price was set per subscription (pro-monthly -> pro-monthly-7). Gives back the real plan id. */
  async resolveId(projectId: string, kbPlanName: string): Promise<string> {
    if (!kbPlanName || (await this.get(projectId, kbPlanName))) return kbPlanName;
    const m = /^(.+)-\d+$/.exec(kbPlanName);
    return m && (await this.get(projectId, m[1])) ? m[1] : kbPlanName;
  }
  /** Records which plan and how many users/items a subscription has. */
  async remember(projectId: string, kbSubscriptionId: string, planId: string, quantity: number, addonOf: string | null = null) {
    await this.pool.query(
      `INSERT INTO subscription_items (kb_subscription_id, project_id, plan_id, quantity, addon_of) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (kb_subscription_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, quantity = EXCLUDED.quantity, addon_of = COALESCE(EXCLUDED.addon_of, subscription_items.addon_of), updated_at = now()`,
      [kbSubscriptionId, projectId, planId, quantity, addonOf]);
  }
  /** Plan, type, quantity and features of a Kill Bill subscription. */
  async describe(projectId: string, kbSub: { subscriptionId: string; planName: string; prices?: any[] }): Promise<SubItem> {
    const r = await this.pool.query(`SELECT plan_id, quantity, addon_of FROM subscription_items WHERE kb_subscription_id = $1`, [kbSub.subscriptionId]);
    const planId = r.rowCount ? r.rows[0].plan_id : await this.resolveId(projectId, kbSub.planName);
    const p = await this.get(projectId, planId);
    let quantity = r.rowCount ? r.rows[0].quantity : 1;
    if (!r.rowCount && p && (p.kind === "per_user" || p.kind === "addon") && p.priceMinor > 0) {
      // Not recorded yet (a webhook can be built before the API call has finished): the price Kill Bill holds tells.
      const paid = (kbSub.prices ?? []).filter((x) => x.phaseType === "EVERGREEN" && x.recurringPrice != null).pop()?.recurringPrice;
      if (paid != null) quantity = Math.max(1, Math.round((Number(paid) * 100) / p.priceMinor));
    }
    return { plan: planId, type: p?.kind ?? null, quantity, addonOf: r.rowCount ? r.rows[0].addon_of : null,
      features: p?.features ?? {}, product: p?.product ?? null, unit: p?.unit ?? null };
  }

  /** For a project whose catalog was uploaded by hand: copy its plans into the table once. */
  async importFromKillBill(projectId: string) {
    const have = await this.pool.query(`SELECT 1 FROM plans WHERE project_id = $1 LIMIT 1`, [projectId]);
    if (have.rowCount) return 0;
    const r = await this.kb.call(this.projects[projectId], "GET", "/catalog");
    const versions = Array.isArray(r.data) ? (r.data as any[]) : [];
    const latest = versions[versions.length - 1];
    let n = 0;
    for (const product of latest?.products ?? []) {
      for (const pl of product.plans ?? []) {
        const phases = (pl.phases as any[]) ?? [];
        const trial = phases.find((x) => x.type === "TRIAL");
        const final = phases.find((x) => x.type === "EVERGREEN") ?? phases[phases.length - 1];
        if (!PERIODS.includes(pl.billingPeriod)) continue;
        await this.pool.query(
          `INSERT INTO plans (project_id, plan_id, product, billing_period, price_minor, trial_days) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [projectId, pl.name, product.name, pl.billingPeriod, Math.round((final?.prices?.[0]?.value ?? 0) * 100), trial?.duration?.unit === "DAYS" ? trial.duration.number : 0]);
        n++;
      }
    }
    return n;
  }

  /** Uploads the current plans as a new Kill Bill catalog version. Throws with a readable message if Kill Bill refuses. */
  private async publish(projectId: string, plans: Plan[]) {
    const p = this.projects[projectId];
    // Kill Bill rejects a catalog version whose effective date is not later than the previous one, and dates have
    // one-second precision. Wait out the remainder of the second if two changes arrive back to back.
    const last = this.lastPublished.get(projectId) ?? 0;
    const wait = (Math.floor(last / 1000) + 1) * 1000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait + 50));
    this.lastPublished.set(projectId, Date.now());
    const xml = buildCatalogXml(p.kbCatalogName ?? projectId, p.currency, plans, new Date());
    const r = await this.kb.xml(p, "/catalog/xml", xml);
    if (r.status >= 300) throw fail(502, "Kill Bill refused the new catalog" + (typeof r.data?.message === "string" ? `: ${r.data.message}` : ""));
  }

  /** Applies a change and publishes it; if Kill Bill refuses the catalog the change is rolled back. */
  private async change(projectId: string, apply: (q: (text: string, values: unknown[]) => Promise<unknown>) => Promise<void>) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ["catalog:" + projectId]); // one catalog change at a time
      await apply((text, values) => c.query(text, values as any[]));
      const rows = await c.query(`SELECT * FROM plans WHERE project_id = $1 ORDER BY created_at, plan_id`, [projectId]);
      await this.publish(projectId, rows.rows.map(fromRow));
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }

  async create(projectId: string, input: PlanInput) {
    const kind = (input.kind ?? "flat") as Kind;
    if (!KINDS.includes(kind)) throw fail(400, "type must be flat, per_user, addon or usage");
    if (!PLAN_ID.test(input.planId)) throw fail(400, "Plan id must be 2 to 63 lowercase letters, digits or dashes, for example pro-monthly");
    if (!PRODUCT.test(input.product)) throw fail(400, "Product name must start with a letter and use letters, digits, spaces or dashes");
    if (!PERIODS.includes(input.billingPeriod as Period)) throw fail(400, "Billing period must be MONTHLY, QUARTERLY or ANNUAL");
    if (!Number.isSafeInteger(input.priceMinor) || input.priceMinor < 0 || input.priceMinor > 1e13) throw fail(400, "Price must be zero or more");
    if (!Number.isInteger(input.trialDays) || input.trialDays < 0 || input.trialDays > 365) throw fail(400, "Trial must be 0 to 365 days");
    const features = checkFeatures(input.features);
    let minQuantity = 1, unit: string | null = null, unitPriceMinor: number | null = null;
    if (kind === "per_user" || kind === "addon") {
      minQuantity = input.minQuantity === undefined || input.minQuantity === null ? 1 : Number(input.minQuantity);
      if (!Number.isInteger(minQuantity) || minQuantity < 1 || minQuantity > 100000) throw fail(400, "minQuantity must be a whole number from 1 to 100000");
      if (kind === "per_user") unit = input.unit ? String(input.unit) : "users";
      if (input.priceMinor === 0) throw fail(400, kind === "per_user" ? "Enter the price per user" : "Enter the price of one add-on");
    }
    if (kind === "usage") {
      unit = String(input.unit ?? "");
      if (!UNIT.test(unit)) throw fail(400, "unit is required for pay-per-use plans: one lowercase word, for example scans, sms or gb");
      unitPriceMinor = Number(input.unitPriceMinor);
      if (!Number.isSafeInteger(unitPriceMinor) || unitPriceMinor <= 0 || unitPriceMinor > 1e13) throw fail(400, "unitPrice (the price of one unit) is required and must be more than zero");
    }
    if (unit && !UNIT.test(unit)) throw fail(400, "unit must be one lowercase word, for example users or seats");
    if (await this.get(projectId, input.planId)) throw fail(409, "A plan with this id already exists");
    // Kill Bill keeps add-on products apart from main products: one product name cannot be both.
    const sameProduct = (await this.list(projectId)).filter((p) => p.product.trim().toLowerCase() === input.product.trim().toLowerCase());
    if (sameProduct.some((p) => (p.kind === "addon") !== (kind === "addon"))) {
      throw fail(400, kind === "addon" ? `"${input.product}" is already the name of a main plan. Give the add-on its own name, for example "Extra videobridge"`
        : `"${input.product}" is already the name of an add-on. Give this plan another name`);
    }
    await this.change(projectId, async (q) => {
      await q(`INSERT INTO plans (project_id, plan_id, product, billing_period, price_minor, trial_days, description, kind, min_quantity, unit, unit_price_minor, features)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [projectId, input.planId, input.product.trim(), input.billingPeriod, input.priceMinor, input.trialDays, input.description?.trim() || null,
          kind, minQuantity, unit, unitPriceMinor, JSON.stringify(features)]);
    });
    return this.get(projectId, input.planId);
  }

  /** New price for new buyers. Existing subscribers stay on the price they bought (PLN-3). */
  async setPrice(projectId: string, planId: string, priceMinor: number) {
    if (!Number.isSafeInteger(priceMinor) || priceMinor < 0 || priceMinor > 1e13) throw fail(400, "Price must be zero or more");
    const cur = await this.get(projectId, planId);
    if (!cur) throw fail(404, "Plan not found");
    if (cur.priceMinor === priceMinor) return cur;
    await this.change(projectId, async (q) => {
      await q(`UPDATE plans SET price_minor = $3, updated_at = now() WHERE project_id = $1 AND plan_id = $2`, [projectId, planId, priceMinor]);
    });
    return this.get(projectId, planId);
  }

  /** Features are only handed to the product, they do not change any price, so they can be edited at any time. */
  async setFeatures(projectId: string, planId: string, features: unknown) {
    const f = checkFeatures(features);
    const r = await this.pool.query(`UPDATE plans SET features = $3, updated_at = now() WHERE project_id = $1 AND plan_id = $2 RETURNING *`, [projectId, planId, JSON.stringify(f)]);
    if (!r.rowCount) throw fail(404, "Plan not found");
    return fromRow(r.rows[0]);
  }

  /** Retiring only hides the plan from new buyers; it stays in the catalog so existing subscribers keep renewing. */
  async setRetired(projectId: string, planId: string, retired: boolean) {
    const r = await this.pool.query(`UPDATE plans SET retired = $3, updated_at = now() WHERE project_id = $1 AND plan_id = $2 RETURNING *`, [projectId, planId, retired]);
    if (!r.rowCount) throw fail(404, "Plan not found");
    return fromRow(r.rows[0]);
  }
}
