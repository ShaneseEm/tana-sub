/**
 * MCP server (Model Context Protocol): lets an AI assistant (Claude, VS Code Copilot, Cursor, ...) work with a product
 * team's billing through the public API, with an MCP key the team makes for it (not its server's API key).
 *
 *   POST /mcp            all tools the key's scopes allow
 *   POST /mcp/readonly   only the tools that read (nothing can be changed, even with a full key)
 *
 * Transport: MCP "Streamable HTTP", stateless, JSON answers (no SSE stream, no session). Auth: an MCP key as
 * "Authorization: Bearer <key>" (or X-API-Key). MCP keys (tana_mcp_...) are their own kind of key, made in
 * Developers > AI assistants; API keys are refused here, and MCP keys are refused by the REST API. Every tool call is a /v1 call made inside the gateway
 * (app.inject), so the key check, scopes, IP allow-list, rate limit, idempotency, live/test data and the API log
 * (Kaui > API logs) are exactly those of the REST API. Webhook signing secrets are never given to the assistant.
 * Docs: docs/index.html#mcp.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

type Json = Record<string, unknown>;
type Tool = {
  name: string; title: string; description: string;
  method: "GET" | "POST" | "PUT"; path: string; scope?: string; readOnly: boolean; destructive?: boolean; idempotent?: boolean;
  input: Json; query?: string[]; // fields sent in the query string (GET); path fields are {name} in path; the rest is the body
  testKeysOnly?: boolean; // listed only when the assistant is connected with a TEST key
  showsSecret?: boolean;  // its answer is a new key the user asked for: not hidden
};

const S = (description: string, extra: Json = {}): Json => ({ type: "string", description, ...extra });
const N = (description: string, extra: Json = {}): Json => ({ type: "number", description, ...extra });
const obj = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });
const AT = S('"now" or "period_end" (default period_end)', { enum: ["now", "period_end"] });

export const MCP_TOOLS: Tool[] = [
  // ---- read ----
  { name: "get_account", title: "Account and key", readOnly: true, method: "GET", path: "/v1/me",
    description: "The app this key belongs to: product, live or test data, scopes, rate limit, calls and errors in the last 24 hours, webhook delivery counts and the latest failed webhooks.",
    input: obj({}) },
  { name: "list_plans", title: "List plans", readOnly: true, method: "GET", path: "/v1/plans", scope: "plans:read",
    description: "Every plan the product sells: id, type (flat, per_user, addon, usage), price in ETB (VAT included), billing period, minimum users, unit price and features.",
    input: obj({}) },
  { name: "list_customers", title: "List customers", readOnly: true, method: "GET", path: "/v1/customers", scope: "subscriptions:read",
    description: "Customers this app created, newest first, with the last thing that happened to each (last webhook type and time).",
    input: obj({}) },
  { name: "get_customer_access", title: "Customer access", readOnly: true, method: "GET", path: "/v1/customers/{customerId}/entitlements", scope: "entitlements:read",
    description: "What a customer may use right now: access (full, limited or none), billing stage, the features of the paid plan and add-ons, and their subscriptions.",
    input: obj({ customerId: S("The customer's id (returned by create_customer)") }, ["customerId"]) },
  { name: "get_subscription", title: "Subscription", readOnly: true, method: "GET", path: "/v1/subscriptions/{subscriptionId}", scope: "subscriptions:read",
    description: "One subscription: plan, state, quantity, add-ons and next billing date.",
    input: obj({ subscriptionId: S("The subscription's id") }, ["subscriptionId"]) },
  { name: "get_invoice", title: "Invoice", readOnly: true, method: "GET", path: "/v1/invoices/{invoiceId}", scope: "invoices:read",
    description: "One invoice: number, lines, VAT, totals, amount still due and the buyer's TIN.",
    input: obj({ invoiceId: S("The invoice's id") }, ["invoiceId"]) },
  { name: "get_usage", title: "Usage so far", readOnly: true, method: "GET", path: "/v1/usage/{subscriptionId}", scope: "subscriptions:read", query: ["from", "to"],
    description: "Pay-per-use: the use recorded on a usage subscription and its cost (this month unless from/to are given).",
    input: obj({ subscriptionId: S("The usage subscription's id"), from: S("Start date, YYYY-MM-DD (optional)"), to: S("End date, YYYY-MM-DD (optional)") }, ["subscriptionId"]) },
  { name: "get_webhook", title: "Webhook URL", readOnly: true, method: "GET", path: "/v1/webhook", scope: "events:read",
    description: "Where this app's webhooks are sent. The signing secret is not shown here: it is in Kaui > Developer tools.",
    input: obj({}) },
  { name: "list_webhook_deliveries", title: "Webhook deliveries", readOnly: true, method: "GET", path: "/v1/deliveries", scope: "events:read", query: ["limit"],
    description: "The latest webhooks sent to this app, newest first: type, status (delivered, pending, failed), attempts, last HTTP status and error, and the data sent.",
    input: obj({ limit: N("How many, 1 to 200 (default 50)", { minimum: 1, maximum: 200 }) }) },

  // ---- sell ----
  { name: "create_customer", title: "Create customer", readOnly: false, idempotent: true, method: "POST", path: "/v1/customers", scope: "customers:write",
    description: "Creates a customer, once per user of your product. Safe to repeat: the same externalKey returns the same customer. An email already used by another customer is refused (email_taken).",
    input: obj({ externalKey: S("Your own id for this user, e.g. user-4711"), name: S("Person or company name"), email: S("Billing email"),
      tin: S("Tax id (TIN) for the VAT invoice (optional)"), phone: S("Phone, e.g. +251911000000 (optional)"), locale: S("Invoice language, am or en (optional)") }, ["externalKey", "name", "email"]) },
  { name: "create_subscription", title: "Start subscription", readOnly: false, method: "POST", path: "/v1/subscriptions", scope: "subscriptions:write",
    description: "Starts a subscription for a customer and returns the first invoice and the payment methods (payWith). Access is turned on only when the subscription.activated webhook arrives (after payment). Pass idempotencyKey so a repeated call does not start a second subscription.",
    input: obj({ customerId: S("The customer's id"), planName: S("The plan's id, from list_plans"), quantity: N("Number of users, only for per_user plans", { minimum: 1 }),
      addons: { type: "array", description: "Add-ons on the same invoice (optional)", items: obj({ plan: S("Add-on plan id"), quantity: N("How many", { minimum: 1 }) }, ["plan"]) },
      idempotencyKey: S("A unique value (8-100 letters, digits, . : - _). The same value again returns the first answer instead of acting twice.") }, ["customerId", "planName"]) },
  { name: "create_payment_link", title: "Payment page", readOnly: false, method: "POST", path: "/v1/invoices/{invoiceId}/pay", scope: "subscriptions:write",
    description: "Asks the payment provider for the page where the buyer pays an invoice (telebirr, chapa, ...; the methods are in payWith). Returns redirectUrl to send the buyer to, or status paid.",
    input: obj({ invoiceId: S("The invoice's id"), channel: S("Payment method from payWith, e.g. telebirr or chapa"), returnUrl: S("Your page the buyer comes back to (https://...)") }, ["invoiceId", "channel", "returnUrl"]) },
  { name: "change_plan", title: "Change plan", readOnly: false, method: "POST", path: "/v1/subscriptions/{subscriptionId}/change-plan", scope: "subscriptions:write",
    description: "Moves a subscription to another plan, now or at the end of the period.",
    input: obj({ subscriptionId: S("The subscription's id"), planName: S("The new plan's id"), at: AT }, ["subscriptionId", "planName"]) },
  { name: "change_quantity", title: "Change number of users", readOnly: false, method: "POST", path: "/v1/subscriptions/{subscriptionId}/quantity", scope: "subscriptions:write",
    description: "Changes the number of users of a per_user subscription, now. More users: an invoice for the rest of the period. Fewer: a credit on the next bill. Never below the plan's minimum.",
    input: obj({ subscriptionId: S("The subscription's id"), quantity: N("The new number of users", { minimum: 1 }) }, ["subscriptionId", "quantity"]) },
  { name: "add_addon", title: "Buy add-on", readOnly: false, method: "POST", path: "/v1/subscriptions/{subscriptionId}/addons", scope: "subscriptions:write",
    description: "Adds an add-on to a subscription. Returns an invoice for the rest of the current period.",
    input: obj({ subscriptionId: S("The main subscription's id"), plan: S("The add-on plan's id"), quantity: N("How many (default 1)", { minimum: 1 }) }, ["subscriptionId", "plan"]) },
  { name: "cancel_subscription", title: "Cancel subscription", readOnly: false, destructive: true, method: "POST", path: "/v1/subscriptions/{subscriptionId}/cancel", scope: "subscriptions:write",
    description: "Cancels a subscription (or removes an add-on: pass the add-on's id), now or at the end of the period. Cannot be undone.",
    input: obj({ subscriptionId: S("The subscription's id"), at: AT, reason: S("Why (optional, kept in the audit log)") }, ["subscriptionId"]) },
  { name: "report_usage", title: "Report usage", readOnly: false, idempotent: true, method: "POST", path: "/v1/usage", scope: "subscriptions:write",
    description: "Records use on a pay-per-use subscription. id is your own unique id for the record: sent again, it is counted once. Billed at the end of the month.",
    input: obj({ subscriptionId: S("The usage subscription's id"), amount: N("How much was used, in the plan's unit", { exclusiveMinimum: 0 }),
      id: S("Your unique id for this record, e.g. upload-981"), date: S("When, YYYY-MM-DD (optional, default today)") }, ["subscriptionId", "amount", "id"]) },

  // ---- plans ----
  { name: "create_plan", title: "Add plan", readOnly: false, method: "POST", path: "/v1/plans", scope: "plans:write",
    description: "Adds a plan. type: flat (one price), per_user (price per user, minQuantity), addon (price per item), usage (unit and unitPrice, optional fixed price). Prices in ETB, VAT included.",
    input: obj({ plan: S("Plan id, lower case, e.g. debo-starter-monthly"), product: S("Name shown to buyers, e.g. Business Starter"),
      type: S("flat, per_user, addon or usage (default flat)", { enum: ["flat", "per_user", "addon", "usage"] }),
      billingPeriod: S("MONTHLY, QUARTERLY or ANNUAL (default MONTHLY)", { enum: ["MONTHLY", "QUARTERLY", "ANNUAL"] }),
      price: N("Price in ETB (per user for per_user, per item for addon; optional fixed fee for usage)"), minQuantity: N("per_user: the minimum number of users"),
      unit: S("usage: the unit, one lowercase word, e.g. gb, scans or sms"), unitPrice: N("usage: price per unit in ETB"), trialDays: N("Free trial days (default 0)", { minimum: 0 }),
      description: S("Short description (optional)"), features: { type: "object", description: "What the plan unlocks: numbers, true/false or short text, e.g. {\"max_participants\": 200}" } }, ["plan", "product"]) },
  { name: "update_plan_features", title: "Change plan features", readOnly: false, idempotent: true, method: "PUT", path: "/v1/plans/{plan}/features", scope: "plans:write",
    description: "Replaces the feature list of a plan (what it unlocks). Does not change the price.",
    input: obj({ plan: S("The plan's id"), features: { type: "object", description: "The complete new feature list" } }, ["plan", "features"]) },
  { name: "request_price_change", title: "Change price", readOnly: false, method: "POST", path: "/v1/plans/{plan}/price", scope: "plans:write",
    description: "Changes a plan's price for new buyers (existing subscribers keep theirs). Sends the plan.price_changed webhook.",
    input: obj({ plan: S("The plan's id"), price: N("The new price in ETB, VAT included"), reason: S("Why (kept in the audit log)") }, ["plan", "price"]) },
  { name: "retire_plan", title: "Stop selling plan", readOnly: false, destructive: true, method: "POST", path: "/v1/plans/{plan}/retire", scope: "plans:write",
    description: "Stops selling a plan; existing subscribers keep it. retired: false sells it again.",
    input: obj({ plan: S("The plan's id"), retired: { type: "boolean", description: "true to stop selling (default), false to sell again" } }, ["plan"]) },

  // ---- webhooks ----
  { name: "set_webhook_url", title: "Set webhook URL", readOnly: false, idempotent: true, method: "PUT", path: "/v1/webhook", scope: "webhooks:write",
    description: "Sets the URL Tana sends this app's webhooks to (https, reachable from Tana). Waiting webhooks go out at once. The signing secret is shown in Kaui > Developer tools, not here.",
    input: obj({ url: S("Your webhook endpoint, e.g. https://yourproduct.insa.gov.et/billing-webhooks") }, ["url"]) },
  { name: "send_test_webhook", title: "Send test webhook", readOnly: false, method: "POST", path: "/v1/webhooks/test", scope: "events:read",
    description: "Sends a webhook.test event to the app's webhook URL and reports how the server answered.",
    input: obj({}) },
  { name: "resend_webhook", title: "Resend webhook", readOnly: false, idempotent: true, method: "POST", path: "/v1/deliveries/{deliveryId}/resend", scope: "events:read",
    description: "Sends a failed or waiting webhook again now (same event id, so the server can ignore a duplicate).",
    input: obj({ deliveryId: S("The delivery's id, from list_webhook_deliveries") }, ["deliveryId"]) },
];

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SECRET_FIELDS = new Set(["signingSecret", "webhookSecret", "secret", "key"]);
/** Webhook signing secrets (and any key) never reach the assistant: they would end up in its conversation. */
function redact(v: unknown, depth = 0): unknown {
  if (depth > 12 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, depth + 1));
  const out: Json = {};
  for (const [k, x] of Object.entries(v as Json)) {
    out[k] = SECRET_FIELDS.has(k) && typeof x === "string" ? "(hidden: see Kaui > Developer tools)" : redact(x, depth + 1);
  }
  return out;
}

const rpcError = (id: unknown, code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } });
const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });

export function registerMcp(app: FastifyInstance, opts: { publicUrl: () => string; version: string; internalToken: string;
  resolveKey: (presented: string) => Promise<{ keyId: string } | null> }) {
  const keyOf = (req: FastifyRequest) => {
    const h = req.headers["x-api-key"];
    if (typeof h === "string" && h) return h;
    const a = String(req.headers.authorization ?? "");
    return /^Bearer\s+\S+$/i.test(a) ? a.replace(/^Bearer\s+/i, "") : undefined;
  };
  /** A /v1 call inside the gateway, as the caller: same key, same product header, same IP (for the IP allow-list). */
  // key = the internal key id behind the MCP key (checked in post()); the call carries the in-process token, no secret.
  const v1 = (req: FastifyRequest, key: string, method: string, url: string, body?: unknown, idem?: string) =>
    app.inject({ method: method as any, url, remoteAddress: req.ip,
      headers: { "x-mcp-internal": opts.internalToken, "x-mcp-key-id": key, ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(typeof req.headers["x-project"] === "string" ? { "x-project": req.headers["x-project"] } : {}), ...(idem ? { "idempotency-key": idem } : {}),
        "user-agent": "birtu-mcp " + String(req.headers["user-agent"] ?? "").slice(0, 100) },
      payload: body === undefined ? undefined : JSON.stringify(body) });

  async function callTool(req: FastifyRequest, key: string, tool: Tool, args: Json) {
    const a: Json = { ...(args ?? {}) };
    const required = ((tool.input.required as string[]) ?? []);
    const missing = required.filter((r) => a[r] === undefined || a[r] === null || a[r] === "");
    if (missing.length) return { isError: true, content: [{ type: "text", text: "Missing: " + missing.join(", ") }] };
    let path = tool.path.replace(/\{(\w+)\}/g, (_m, p: string) => { const v = encodeURIComponent(String(a[p])); delete a[p]; return v; });
    const idem = typeof a.idempotencyKey === "string" ? a.idempotencyKey : undefined; delete a.idempotencyKey;
    const q = new URLSearchParams();
    for (const f of tool.query ?? []) { if (a[f] !== undefined && a[f] !== "") q.set(f, String(a[f])); delete a[f]; }
    if ([...q].length) path += "?" + q.toString();
    const known = Object.keys((tool.input.properties as Json) ?? {});
    for (const k of Object.keys(a)) if (!known.includes(k)) delete a[k];
    const r = await v1(req, key, tool.method, path, tool.method === "GET" ? undefined : a, idem);
    let data: unknown = r.body;
    try { data = JSON.parse(r.body); } catch { /* not JSON */ }
    if (!tool.showsSecret) data = redact(data);
    const isError = r.statusCode >= 400;
    const text = `HTTP ${r.statusCode} ${tool.method} ${tool.path}\n` + (typeof data === "string" ? data : JSON.stringify(data, null, 2));
    return { content: [{ type: "text", text }], ...(data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: data } : {}), isError };
  }

  const toolJson = (t: Tool) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.input,
    annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: !!t.destructive, idempotentHint: t.readOnly || !!t.idempotent, openWorldHint: false } });

  async function handle(req: FastifyRequest, readOnly: boolean, key: string, msg: any, scopes: () => Promise<string[] | null>, env: () => Promise<string | null>) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "Invalid request");
    const isNotification = msg.id === undefined;
    if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...: nothing to answer
    const tools = async () => { const s = await scopes(), e = await env();
      return MCP_TOOLS.filter((t) => (!readOnly || t.readOnly) && (!t.scope || !s || s.includes(t.scope)) && (!t.testKeysOnly || e === "sandbox")); };
    switch (msg.method) {
      case "initialize": {
        const asked = String(msg.params?.protocolVersion ?? "");
        return rpcResult(msg.id, {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "tana", title: "Tana" + (readOnly ? " (read only)" : ""), version: opts.version },
          instructions: "Tana is a subscription billing platform. These tools act on one product's billing with the team's API key " +
            "(a birtu_test_ key works on the TEST copy with fake money; a birtu_live_ key on real customers). Money is in ETB, VAT included. " +
            "Access to a product must be turned on only after the subscription.activated webhook. Ask the user before cancelling, changing prices or retiring plans." +
            (readOnly ? " This connection is read only." : ""),
        });
      }
      case "ping": return rpcResult(msg.id, {});
      case "tools/list": return rpcResult(msg.id, { tools: (await tools()).map(toolJson) });
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const tool = (await tools()).find((t) => t.name === name);
        if (!tool) {
          const exists = MCP_TOOLS.some((t) => t.name === name);
          const t = MCP_TOOLS.find((x) => x.name === name);
          return rpcError(msg.id, -32602, !t ? `Unknown tool: ${name}` : readOnly && !t.readOnly ? `${name} changes data: this connection is read only (/mcp/readonly)`
            : t.testKeysOnly ? `${name} works with test keys only: make a new live key in My apps` : `${name} needs a scope this key does not have`);
        }
        return rpcResult(msg.id, await callTool(req, key, tool, msg.params?.arguments ?? {}));
      }
      case "resources/list": return rpcResult(msg.id, { resources: [] });
      case "prompts/list": return rpcResult(msg.id, { prompts: [] });
      default: return rpcError(msg.id, -32601, "Method not found: " + msg.method);
    }
  }

  const post = (readOnly: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    // Streamable HTTP: refuse other web sites' pages (DNS rebinding); MCP clients send no Origin or our own.
    const origin = req.headers.origin;
    if (origin && origin !== new URL(opts.publicUrl()).origin) return reply.code(403).send(rpcError(null, -32000, "Origin not allowed"));
    const presented = keyOf(req);
    const unauthorized = (msg = "Send your Tana MCP key as Authorization: Bearer <key> (or X-API-Key). Make one in Tana > Developers > AI assistants.") =>
      reply.code(401).header("WWW-Authenticate", 'Bearer realm="tana"').send(rpcError(null, -32001, msg));
    if (!presented) return unauthorized();
    if (/^birtu_(live|test)_/.test(presented)) return unauthorized("This is an API key. The MCP server needs an MCP key: make one in Tana > Developers > AI assistants.");
    const found = await opts.resolveKey(presented);
    if (!found) return unauthorized("This MCP key is not valid (wrong, or revoked). Make a new one in Tana > Developers > AI assistants.");
    const key = found.keyId;
    // The key is checked by the /v1 call itself; its scopes decide which tools are listed.
    let me: { status: number; scopes: string[] | null; env: string | null } | undefined;
    const meOnce = async () => {
      if (!me) { const r = await v1(req, key, "GET", "/v1/me"); let s: string[] | null = null, e: string | null = null;
        try { const j = JSON.parse(r.body); s = j?.key?.scopes ?? null; e = j?.key?.env ?? null; } catch { /* */ } me = { status: r.statusCode, scopes: s, env: e }; }
      return me;
    };
    const body = req.body as unknown;
    const batch = Array.isArray(body);
    const msgs = batch ? (body as unknown[]) : [body];
    if (!msgs.length) return reply.code(400).send(rpcError(null, -32600, "Empty batch"));
    if (msgs.some((m: any) => m?.method === "initialize" || m?.method === "tools/list" || m?.method === "tools/call")) {
      const m = await meOnce();
      if (m.status === 401) return unauthorized();
      if (m.status >= 400) return reply.code(m.status === 429 ? 429 : 403).send(rpcError(null, -32002, m.status === 429 ? "Too many requests for this key: wait a minute" : "This key may not be used from here (product or IP not allowed)"));
    }
    const out = [];
    for (const m of msgs) { const r = await handle(req, readOnly, key, m, async () => (await meOnce()).scopes, async () => (await meOnce()).env); if (r) out.push(r); }
    if (!out.length) return reply.code(202).send();
    return reply.type("application/json").send(batch ? out : out[0]);
  };
  const noStream = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header("Allow", "POST").send(rpcError(null, -32000, "This MCP server answers POST requests only (no event stream)"));

  for (const [path, ro] of [["/mcp", false], ["/mcp/readonly", true]] as const) {
    app.post(path, { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } }, post(ro));
    app.get(path, noStream);
    app.delete(path, noStream);
  }
}
