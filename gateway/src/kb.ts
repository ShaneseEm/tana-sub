/** Thin Kill Bill REST client. One Kill Bill tenant per INSA project gives database-level isolation (PRJ-3). */
export interface ProjectCfg {
  name: string;
  currency: string;
  kbTenantKey: string;
  kbTenantSecret: string;
  /** Invoice settings (SRS INV-3). */
  vatRateBp?: number; // basis points, default 1500 = 15%
  pricesIncludeVat?: boolean; // default true: catalog prices are the amount the customer pays
  sellerName?: string;
  sellerTin?: string;
  sellerAddress?: string;
  /** Name inside the Kill Bill catalog. Must never change for a tenant. Defaults to the project id. */
  kbCatalogName?: string;
  /** Short code placed in this product's invoice numbers (INV-<code>-2026-000001) so numbers never collide across products. */
  invoiceCode?: string;
  /** Shown to customers who pay by bank transfer (bank, account name and number). */
  bankDetails?: string;
  /** Off (default): one customer per email in each app (POST /v1/customers answers 409 email_taken). On: allowed. */
  allowDuplicateEmails?: boolean;
  /** Off (default): a customer cannot hold two active subscriptions to the same plan (409 already_subscribed). On: allowed. */
  allowSameSubscription?: boolean;
  /** Used only by INSA's automatic tests: not shown in Kaui or to product teams. */
  internal?: boolean;
  /**
   * Sandbox: this product is the TEST copy of another product (its id). Product teams' test keys write here, so test
   * buyers, invoices (TEST... numbers) and payments (test wallet only) never mix with the real product.
   */
  testOf?: string;
}

export class KillBill {
  constructor(
    private base: string,
    private user: string,
    private password: string,
  ) {}

  async call(p: ProjectCfg, method: string, path: string, body?: unknown, actor = "gateway", timeoutMs?: number) {
    // Reads give up after 10 s. Writes (a sale makes the subscription and its first invoice in one call) get 30 s.
    // A write that times out may still have been done by Kill Bill: the caller says so instead of retrying blindly.
    // (timeoutMs: for the rare slow call, e.g. moving the practice clock, which makes Kill Bill work through every day.)
    const limit = timeoutMs ?? (method === "GET" ? 10_000 : 30_000);
    let res: Response;
    try {
      res = await fetch(`${this.base}/1.0/kb${path}`, {
      method,
      redirect: "manual",
      headers: {
        Authorization: "Basic " + Buffer.from(`${this.user}:${this.password}`).toString("base64"),
        "X-Killbill-ApiKey": p.kbTenantKey,
        "X-Killbill-ApiSecret": p.kbTenantSecret,
        "X-Killbill-CreatedBy": actor,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    } catch (e: any) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw Object.assign(new Error(method === "GET"
          ? "The billing engine did not answer in time. Please try again."
          : "The billing engine did not answer in time. The change may still have been made: check before trying again (send the same Idempotency-Key to be safe)."),
          { status: 504, code: "billing_timeout" });
      }
      throw Object.assign(new Error("The billing engine is not reachable. Please try again shortly."), { status: 503, code: "billing_unavailable", cause: e });
    }
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get("location") ?? undefined,
      data: text ? safeJson(text) : undefined,
    };
  }

  private auth() {
    return "Basic " + Buffer.from(`${this.user}:${this.password}`).toString("base64");
  }

  /** Uploads an XML document (catalog, overdue config) for one tenant. */
  async xml(p: ProjectCfg, path: string, xml: string, actor = "gateway") {
    const res = await fetch(`${this.base}/1.0/kb${path}`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(20_000), body: xml,
      headers: { Authorization: this.auth(), "X-Killbill-ApiKey": p.kbTenantKey, "X-Killbill-ApiSecret": p.kbTenantSecret, "X-Killbill-CreatedBy": actor, "Content-Type": "text/xml", Accept: "application/json" },
    });
    const text = await res.text();
    return { status: res.status, data: text ? safeJson(text) : undefined };
  }

  /** Creates the Kill Bill tenant behind a new project. 409 means it already exists. */
  async createTenant(apiKey: string, apiSecret: string, actor = "gateway") {
    const res = await fetch(`${this.base}/1.0/kb/tenants`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(20_000), body: JSON.stringify({ apiKey, apiSecret }),
      headers: { Authorization: this.auth(), "X-Killbill-CreatedBy": actor, "Content-Type": "application/json", Accept: "application/json" },
    });
    await res.text();
    return res.status;
  }
}

const safeJson = (t: string) => {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};
