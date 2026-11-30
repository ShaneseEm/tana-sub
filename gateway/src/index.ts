import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { parse as parseQuery } from "node:querystring";
import { KeyStore, ApiKeyRecord } from "./keys";
import { KillBill, ProjectCfg } from "./kb";
import { registerAdmin, ALL_SCOPES, staffFrom } from "./admin";
import { Pool } from "pg";
import { join } from "node:path";
import { InvoiceService, toJson } from "./invoices";
import { renderInvoicePdf } from "./pdf";
import { EventService, Integrator } from "./events";
import { usingDevKey } from "./crypto";
import { PlanService, Plan, planJson, priceOverride, quantityFor, mergeFeatures } from "./plans";
import { loadProjects, ProjectService } from "./projects";
import { AuditLog } from "./audit";
import { StaffService, kauiSecret } from "./staff";
import { ApprovalService } from "./approvals";
import { PaymentService } from "./payments";
import { GraceService } from "./grace";
import { ReportService } from "./reports";
import { registerProviders } from "./providers";
import { registerDevelopers } from "./developers";
import { OperationsService } from "./operations";
import { kauiEnabled, syncKauiTenants } from "./kaui";
import { verifySignature, assertSafeUrl } from "./delivery";
import { killBillTestModeProblem, productionProblems } from "./production";
import { HealthService } from "./health";
import { TeamStatus } from "./team-status";
import { TeamContacts, notifyPage } from "./team-contacts";
import { SandboxReceiver, isSandboxUrl } from "./sandbox-receiver";
import { registerMcp } from "./mcp";
import { RateLimiter, rateLimitHook } from "./rate-limit";

// Products and API keys live in the platform database (loaded at start, see the start-up below). The old JSON files
// are only read once, to move their contents into the database.
const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:platform@127.0.0.1:5433/platform" });
// A database restart (or a dropped connection) closes the pool's idle connections. Without this handler that error
// crashes the whole gateway; with it the pool drops the dead connection and opens a new one on the next query.
// While the database is down, requests fail and the health checks raise the "Platform database" alert.
pool.on("error", (e) => console.error(JSON.stringify({ level: 50, time: Date.now(), msg: "database connection lost (reconnects on next use): " + e.message })));
const projects: Record<string, ProjectCfg> = {};
const keys = new KeyStore(pool, process.env.KEYS_FILE ?? "config/keys.json");
const kb = new KillBill(process.env.KB_URL ?? "http://localhost:8080", process.env.KB_ADMIN_USER ?? "admin", process.env.KB_ADMIN_PASSWORD ?? "password");
const port = Number(process.env.PORT ?? 8000);
const publicUrl = (process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, "");

declare module "fastify" {
  interface FastifyRequest {
    apiKey?: ApiKeyRecord;
    project?: ProjectCfg;
    integrator?: Integrator;
    rawBody?: string;
    idem?: { keyId: string; idemKey: string };
  }
}

/** Marks the MCP server's own /v1 calls (made inside this process, mcp.ts). Random at every start; never sent out. */
const MCP_INTERNAL = randomBytes(32).toString("hex");
const app = Fastify({ logger: { redact: ["req.headers.authorization", "req.headers.x-api-key"] }, trustProxy: process.env.TRUST_PROXY === "true" });

// Keep the raw body: provider notifications and signed integrator requests are verified over the exact bytes.
app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
  (req as FastifyRequest).rawBody = body as string;
  if (!body) return done(null, undefined);
  try { done(null, JSON.parse(body as string)); } catch { done(Object.assign(new Error("Body is not valid JSON"), { statusCode: 400 }), undefined); }
});
app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => done(null, parseQuery(body as string)));

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message } });

// The integrator API and the MCP server always answer errors as {error: {code, message}} (docs: API reference > Errors),
// also for errors raised before a route runs (rate limit, a body that is not JSON, a body too large).
app.setErrorHandler((e: any, req, reply) => {
  const status = Number(e.statusCode) >= 400 && Number(e.statusCode) < 600 ? Number(e.statusCode) : 500;
  if (!req.url.startsWith("/v1/") && !req.url.startsWith("/mcp")) return reply.send(e);
  if (status >= 500) req.log.error(e);
  const code = status === 429 ? "rate_limited" : status === 413 ? "body_too_large" : status === 400 ? "bad_request" : status >= 500 ? "server_error" : String(e.code ?? "error").toLowerCase();
  return reply.code(status).send({ error: { code, message: status >= 500 ? "Something went wrong on our side. Please try again." : String(e.message) } });
});

// Security headers on every API answer (SEC-8). No CORS headers are sent, so browsers on other sites cannot call us.
app.addHook("onSend", async (req, reply, payload) => {
  reply.header("X-Content-Type-Options", "nosniff");
  if (!reply.getHeader("X-Frame-Options")) reply.header("X-Frame-Options", "DENY");
  if (req.url.startsWith("/v1/") || req.url.startsWith("/admin/api") || req.url.startsWith("/dev/api") || req.url.startsWith("/team/api")) reply.header("Cache-Control", "no-store");
  // API log: keep the error message of a failed /v1 call (shown in Kaui > API logs).
  if (req.apiKey && reply.statusCode >= 400 && typeof payload === "string") {
    try {
      const j = JSON.parse(payload); // ours: {error: {code, message}}; the web server's own (e.g. no such route): {message, error}
      (req as any).apiError = String(j?.error?.message ?? j?.message ?? (typeof j?.error === "string" ? j.error : "")).slice(0, 300) || null;
    } catch { /* not JSON */ }
  }
  return payload;
});

const audit = new AuditLog(pool);
const invoices = new InvoiceService(pool, kb, projects);
const projectIdOf = (cfg: ProjectCfg) => Object.keys(projects).find((id) => projects[id] === cfg)!;
const events = new EventService(pool, kb, projects, invoices, app.log);
const integratorOf = async (req: FastifyRequest) => req.integrator ?? (req.integrator = await events.ensureIntegrator(projectIdOf(req.project!), req.apiKey!.integrator));
const plans = new PlanService(pool, kb, projects);
events.describeSub = (projectId, sub) => plans.describe(projectId, sub);
invoices.describeLine = async (projectId, item) => {
  if (item.itemType === "REPAIR_ADJ") return "Credit for the earlier price (rest of the period)";
  if (!item.subscriptionId || !item.planName) return undefined;
  const d = await plans.describe(projectId, { subscriptionId: item.subscriptionId, planName: item.planName });
  if (!d.product) return undefined;
  if (item.itemType === "USAGE") return `${d.product}: use (${d.unit ?? "units"})`;
  return d.quantity > 1 ? `${d.product} x ${d.quantity}${d.unit ? " " + d.unit : ""}` : d.product;
};
const projectService = new ProjectService(pool, projects, kb,
  process.env.OVERDUE_FILE ?? join(__dirname, "..", "..", "killbill", "overdue.xml"), async (id) => {
    await invoices.registerProject(id);
    // A brand-new server could not check Kill Bill's test mode before it had a product: check now.
    const tm = await kbTestMode(projects[id]).catch(() => null);
    if (tm) { app.log.error("production setting: " + tm); void events.raiseAlert(id, "kill_bill_test_mode", "kill-bill", tm).catch(() => undefined); }
    // A new product also appears in Kaui (the INSA admin console). Not awaited: Kaui being down must not block it.
    if (kauiEnabled()) syncKauiTenants(projects, [id]).catch((e) => app.log.warn("could not add " + id + " to Kaui: " + e.message));
  });
const staff = new StaffService(pool, (actor, action, object, detail) => audit.write(actor, action, object, detail));
const approvals = new ApprovalService(pool, audit);
const payments = new PaymentService(pool, kb, projects, audit, (p, k, r, m) => events.raiseAlert(p, k, r, m), publicUrl, app.log);
const grace = new GraceService(pool, kb, projects, audit);
const reports = new ReportService(pool, kb, projects);
const ops = new OperationsService(pool, keys, reports);
events.stageNotify = (p, stage) => grace.notifyIntegrator(p, stage);
payments.resolveAlert = (kind, ref) => events.resolveAlert(kind, ref);
// Monitoring (health.ts): checks every minute, alerts on a second failure in a row, /health/ready for INSA's monitor.
const kauiOff = process.env.KAUI_URL === "off";
const health: HealthService = new HealthService({ pool, kbUrl: process.env.KB_URL ?? "http://localhost:8080", kbUser: process.env.KB_ADMIN_USER ?? "admin",
  kbPassword: process.env.KB_ADMIN_PASSWORD ?? "password",
  kauiAdminUrl: kauiOff ? undefined : process.env.KAUI_URL ?? "http://127.0.0.1:9090",
  kauiTeamsUrl: kauiOff ? undefined : process.env.KAUI_TEAMS_URL ?? "http://127.0.0.1:9091",
  raiseAlert: (kind, message) => events.raiseAlert(null, kind, "system", message), resolveAlert: (kind) => events.resolveAlert(kind, "system"),
  log: app.log, expectBackups: process.env.NODE_ENV === "production", afterRound: (): Promise<unknown> => teamStatus.notify() });
// What product teams see of it: platform problems in plain words, and their own apps' webhook trouble (+ email).
// Sandbox: a test webhook server inside Tana (Jobs page > "Use Tana's test receiver").
const sandbox = new SandboxReceiver(pool, publicUrl, port);
sandbox.register(app);
// MCP server for AI assistants (mcp.ts): /mcp and /mcp/readonly, with the team's API key; each tool is a /v1 call.
registerMcp(app, { publicUrl: () => publicUrl, version: "0.1.0", internalToken: MCP_INTERNAL, resolveKey: async (presented) => {
  // MCP keys only (tana_mcp_<12 hex>.<secret>; keys made before the rename start tawa_mcp_): its row, not revoked, hash equal, and the internal key still active.
  const m = /^(ta[nw]a_mcp_[0-9a-f]{12})\.[A-Za-z0-9_-]{20,100}$/.exec(presented);
  if (!m) return null;
  const r = await pool.query(`SELECT key_id, mcp_hash FROM mcp_keys WHERE mcp_prefix = $1 AND revoked_at IS NULL`, [m[1]]);
  const row = r.rows[0];
  if (!row?.mcp_hash) return null;
  const a = createHash("sha256").update(presented).digest(), b = Buffer.from(row.mcp_hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const k = keys.get(row.key_id);
  return k && !k.revokedAt ? { keyId: row.key_id as string } : null;
} });
// Each team's notification contacts (sign-in email + confirmed extra addresses), like Stripe's or GitHub's.
const teamContacts = new TeamContacts(pool, publicUrl, (process.env.KAUI_TEAMS_PUBLIC_URL ?? "http://127.0.0.1:9091").replace(/\/$/, ""));
const teamStatus: TeamStatus = new TeamStatus(pool, projects, (): Promise<string[]> => health.openProblems(), app.log, teamContacts);
/** Links in team emails (signed, no sign-in): confirm an address, unsubscribe from one kind of email. */
app.get<{ Querystring: Record<string, string> }>("/notify/confirm", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
  const email = await teamContacts.confirm(req.query.c, req.query.k, req.query.t);
  reply.type("text/html").header("Cache-Control", "no-store");
  return email ? notifyPage("Address confirmed", `${email} now gets this team's Tana notifications. The team can change what it gets in Kaui > My apps > Notifications.`)
    : notifyPage("Link not valid", "This confirmation link is not valid. Ask the team to send a new one from My apps > Notifications.");
});
// Unsubscribe: the link opens a page with a button (mail programs open links by themselves, which must not unsubscribe);
// the button, or a mail program's own one-click unsubscribe (List-Unsubscribe-Post), POSTs.
app.get<{ Querystring: Record<string, string> }>("/notify/unsubscribe", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
  const { c, k, t } = req.query;
  reply.type("text/html").header("Cache-Control", "no-store");
  if (!teamContacts.checkLink("unsubscribe", String(c), String(k), String(t))) return notifyPage("Link not valid", "This unsubscribe link is not valid.");
  return notifyPage("Stop these emails?", `This address will no longer get emails about ${k === "incidents" ? "Tana outages" : "webhook trouble in the team's live apps"}. Other kinds of emails are not changed.`,
    { action: `/notify/unsubscribe?c=${encodeURIComponent(c)}&k=${encodeURIComponent(k)}&t=${encodeURIComponent(t)}`, button: "Unsubscribe" });
});
app.post<{ Querystring: Record<string, string> }>("/notify/unsubscribe", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
  const r = await teamContacts.unsubscribe(String(req.query.c), String(req.query.k), String(req.query.t));
  reply.type("text/html").header("Cache-Control", "no-store");
  return r ? notifyPage("Unsubscribed", `${r.email} no longer gets emails about ${r.what}. The team can turn them on again in Kaui > My apps > Notifications.`)
    : notifyPage("Link not valid", "This unsubscribe link is not valid.");
});
// Tana never emails or texts buyers: each product hears every event by webhook and tells its own buyers.

/** Auth: X-API-Key -> verified record; project resolved from X-Project (must be in the key's allowed list). */
app.addHook("preHandler", async (req, reply) => {
  if (!req.url.startsWith("/v1/")) return; // only the integrator API uses API keys; portals have their own sign-in
  const presented = req.headers["x-api-key"];
  // The MCP server's own calls (mcp.ts, made inside this process): the MCP key was checked there; the internal key id
  // comes with a token that only this process knows.
  const viaMcp = req.headers["x-mcp-internal"], viaMcpKey = req.headers["x-mcp-key-id"];
  if (typeof presented === "string" && /^ta[nw]a_mcp_/.test(presented))
    return err(reply, 401, "mcp_key_not_for_api", "This is an MCP key: it works only with the MCP server (/mcp). Your server uses its API key (My apps)");
  let rec = typeof presented === "string" ? await keys.verify(presented) : undefined;
  if (!rec && typeof viaMcp === "string" && typeof viaMcpKey === "string" && viaMcp.length === MCP_INTERNAL.length && timingSafeEqual(Buffer.from(viaMcp), Buffer.from(MCP_INTERNAL))) {
    const k = keys.get(viaMcpKey) as ApiKeyRecord | undefined;
    if (k && !k.revokedAt && !(k.expiresAt && new Date(k.expiresAt) < new Date())) rec = k;
  }
  if (!rec) return err(reply, 401, "invalid_api_key", "Missing, invalid, expired or revoked API key");
  if (rec.ipAllowlist?.length && !rec.ipAllowlist.includes(req.ip)) return err(reply, 403, "ip_not_allowed", "Source IP not allowed");
  const projectId = (req.headers["x-project"] as string) ?? rec.projects[0];
  if (!rec.projects.includes(projectId) || !projects[projectId]) return err(reply, 403, "project_forbidden", "Key not allowed for this project");
  req.apiKey = rec;
  req.project = projects[projectId];
  // INT-6: integrators marked high-trust must sign every request: X-Signature = sha256=HMAC(secret, "<X-Timestamp>.<body>").
  const integ = await integratorOf(req);
  if (integ.requireSignature) {
    const ts = Number(req.headers["x-timestamp"]);
    const sig = String(req.headers["x-signature"] ?? "").replace(/^sha256=/, "");
    if (!Number.isFinite(ts) || !/^[0-9a-f]{64}$/.test(sig) || !verifySignature(integ.webhookSecret, ts, req.rawBody ?? "", sig)) {
      return err(reply, 401, "bad_signature", "This integrator must sign requests (X-Timestamp and X-Signature); the signature is missing, wrong or older than 5 minutes");
    }
  }
  req.log.info({ keyId: rec.id, path: req.url, method: req.method }, "api_call"); // INT-5: never log the secret
});
// Request limits (rate-limit.ts): per API key on /v1, and per caller on routes with config.rateLimit. After the key check.
app.addHook("preHandler", rateLimitHook(new RateLimiter(), kauiSecret));

/** Idempotency-Key on writes (SRS 5.1): the same key and body returns the first answer instead of acting twice. */
app.addHook("preHandler", async (req, reply) => {
  if (!req.apiKey || req.method !== "POST") return;
  const idemKey = req.headers["idempotency-key"];
  if (idemKey === undefined) return;
  if (typeof idemKey !== "string" || !/^[\w.:-]{8,100}$/.test(idemKey)) return err(reply, 400, "bad_idempotency_key", "Idempotency-Key must be 8 to 100 letters, digits, dots, colons, dashes or underscores");
  const hash = createHash("sha256").update(req.method + " " + req.url + " " + (req.rawBody ?? "")).digest("hex");
  const ins = await pool.query(`INSERT INTO idempotency_keys (key_id, idem_key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1`, [req.apiKey.id, idemKey, hash]);
  if (ins.rowCount) { req.idem = { keyId: req.apiKey.id, idemKey }; return; }
  const prev = await pool.query(`SELECT * FROM idempotency_keys WHERE key_id = $1 AND idem_key = $2`, [req.apiKey.id, idemKey]);
  const row = prev.rows[0];
  if (row.request_hash !== hash) return err(reply, 422, "idempotency_key_reused", "This Idempotency-Key was used for a different request");
  if (row.status === null) return err(reply, 409, "request_in_progress", "The first request with this Idempotency-Key is still running");
  return reply.code(row.status).header("Idempotent-Replayed", "true").send(row.response);
});
app.addHook("onSend", async (req, reply, payload) => {
  if (!req.idem) return payload;
  const { keyId, idemKey } = req.idem;
  if (reply.statusCode >= 500) await pool.query(`DELETE FROM idempotency_keys WHERE key_id = $1 AND idem_key = $2`, [keyId, idemKey]); // let the client retry
  else {
    let body: unknown = null;
    try { body = typeof payload === "string" ? JSON.parse(payload) : null; } catch { body = null; }
    await pool.query(`UPDATE idempotency_keys SET status = $3, response = $4 WHERE key_id = $1 AND idem_key = $2`, [keyId, idemKey, reply.statusCode, JSON.stringify(body)]);
  }
  return payload;
});
/** INT-5: every integrator call is logged (key id, route, result, time). Never the key or the body. */
app.addHook("onResponse", async (req, reply) => {
  if (!req.apiKey) return;
  pool.query(`INSERT INTO api_calls (key_id, project_id, method, route, status, duration_ms, error) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [req.apiKey.id, projectIdOf(req.project!), req.method, req.routeOptions?.url ?? req.url.split("?")[0], reply.statusCode, Math.round(reply.elapsedTime), (req as any).apiError ?? null])
    .catch((e) => req.log.error(e, "could not log the API call"));
});

const need = (scope: string) => async (req: FastifyRequest, reply: FastifyReply) => {
  if (!req.apiKey!.scopes.includes(scope)) return err(reply, 403, "scope_missing", `Requires scope ${scope}`);
};

app.get("/health", async () => ({ ok: true }));

/**
 * PRACTICE ONLY (ALLOW_TEST_CLOCK=true, refused on a real server, and only from this computer): moves Kill Bill's
 * clock, to see what happens when a subscription period ends: the renewal invoice, then, unpaid, past due (1 day),
 * limited (7), suspended (14), cancelled (30), each as a webhook. Kill Bill's clock is ONE for all products.
 *   GET  /dev/api/test-clock               -> { today }
 *   POST /dev/api/test-clock {days: 1-400} -> moves forward;   {reset: true} -> back to the real date
 * (scripts/demo backend: the time machine on its page.)
 */
if (process.env.ALLOW_TEST_CLOCK === "true") {
  const local = (ip: string) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(ip);
  const anyTenant = () => Object.values(projects).find((p) => !p.internal) ?? Object.values(projects)[0];
  const today = async () => String((await kb.call(anyTenant(), "GET", "/test/clock")).data?.localDate ?? "?");
  app.get("/dev/api/test-clock", async (req, reply) => local(req.ip) ? { today: await today() } : reply.code(404).send());
  app.post<{ Body: { days?: number; reset?: boolean } }>("/dev/api/test-clock", async (req, reply) => {
    if (!local(req.ip)) return reply.code(404).send();
    const days = Number(req.body?.days);
    // Kill Bill works through every day it skips (renewals, late stages, for every customer): give it up to 3 minutes.
    if (req.body?.reset) await kb.call(anyTenant(), "POST", "/test/clock?timeoutSec=120", undefined, "test-clock", 180_000);
    else if (Number.isInteger(days) && days >= 1 && days <= 400) await kb.call(anyTenant(), "PUT", `/test/clock?days=${days}&timeoutSec=120`, undefined, "test-clock", 180_000);
    else return err(reply, 400, "bad_request", "Send {days: 1 to 400} or {reset: true}");
    app.log.warn({ days: req.body?.reset ? "reset" : days }, "PRACTICE: Kill Bill clock moved");
    return { today: await today() };
  });
}
/**
 * For INSA's monitoring tool: runs every check now. 503 when a critical part (database, Kill Bill, a Kaui site) is
 * down. Only names and levels without HEALTH_TOKEN; with "Authorization: Bearer <HEALTH_TOKEN>" also the details.
 */
app.get("/health/ready", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
  const checks = await health.runChecks();
  const token = process.env.HEALTH_TOKEN ?? "";
  const full = !!token && (req.headers.authorization ?? "") === "Bearer " + token;
  const ok = HealthService.ready(checks);
  return reply.code(ok ? 200 : 503).send({ ok, checks: Object.fromEntries(checks.map((c) => [c.name, full ? { level: c.level, detail: c.detail, ms: c.ms } : c.level])) });
});

const adminKeys = registerAdmin(app, { pool, kb, projects, keys, invoices, events, plans, projectService, staff, audit, approvals, payments, grace, reports, ops, health,
  onKeyRevoked: (keyId) => { teams.keyRevoked(keyId).catch((e) => app.log.warn(e, "Kaui access not updated after revoke")); } });
const teams = registerDevelopers(app, { pool, audit, projects, staffOf: staffFrom(staff),
  keyActive: (id) => { const k = keys.get(id); return !!k && !k.revokedAt && !(k.expiresAt && new Date(k.expiresAt) < new Date()); },
  beat: (name, ok, detail) => health.beat(name, ok, detail),
  teamStatus: (devId) => teamStatus.forDeveloper(devId), contacts: teamContacts,
  retryNow: (pid, id, by, ids) => events.retryNow(pid, id, by, ids), retryAll: (pid, by, ids, only) => events.retryAllFailed(pid, by, ids, only),
  webhookDetails: (pid, id, ids) => events.webhookDetails(pid, id, ids),
  sandbox: {
    // Real customers' webhooks never go to a test inbox: TEST data only (a practice server also allows live data).
    allowed: (pid) => !!projects[pid]?.testOf || process.env.ALLOW_INSECURE_WEBHOOKS === "true",
    use: async (pid, id) => { const s = await sandbox.use(id); await events.configureIntegrator(pid, id, s.url); return sandbox.state(id); },
    state: (id) => sandbox.state(id), setMode: (id, mode) => sandbox.setMode(id, mode), clear: (id) => sandbox.clear(id),
    isSandbox: (url) => isSandboxUrl(url),
  },
  setWebhook: async (pid, id, url) => { const i = await events.configureIntegrator(pid, id, url); return i ? { signingSecret: i.webhookSecret } : undefined; },
  rollKey: (id, ms) => keys.roll(id, ms), revokeKey: (id) => keys.revoke(id), ensureTestTwin: (pid) => ensureTestTwin(pid),
  issueKey: adminKeys.issueKey, validateKey: adminKeys.validateKey, allScopes: ALL_SCOPES,
  listCustomers: adminKeys.listCustomers, listPayments: adminKeys.listPayments, reports, invoices, plans, ops,
  // A product a team asked for: id and invoice code made from its name (unique), VAT settings as for any product.
  createProduct: async (np, actor) => {
    let base = np.name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
    if (!/^[a-z]/.test(base)) base = ("product-" + base).replace(/-+$/, "").slice(0, 24);
    if (base.length < 3) base = "product";
    let id = base;
    for (let n = 2; projects[id]; n++) id = `${base}-${n}`;
    const code0 = id.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    let code = code0;
    for (let n = 2; Object.values(projects).some((p) => p.invoiceCode === code); n++) code = code0.slice(0, 7) + n;
    const out = await projectService.create({ id, name: np.name, sellerName: np.sellerName, sellerTin: np.sellerTin, invoiceCode: code });
    await audit.write(actor, "product.created", "product:" + id, { ...out, askedByTeam: true }, id);
    return id;
  } });
registerProviders(app, payments);

/**
 * Sandbox: the TEST copy of a product, made the first time a team gets a test key for it. Its own Kill Bill tenant
 * ("<name> TEST"), invoice numbers with a TEST code, seller "TEST - ...", and a copy of the product's current plans
 * (afterwards the team can change test plans freely with its test key). Test keys only ever touch this copy.
 */
const twinMaking = new Map<string, Promise<string>>();
function ensureTestTwin(pid: string): Promise<string> {
  const live = projects[pid];
  if (!live || live.testOf || live.internal) return Promise.reject(Object.assign(new Error("No test copy for this product"), { status: 400 }));
  const have = Object.keys(projects).find((id) => projects[id].testOf === pid);
  if (have) return Promise.resolve(have);
  if (!twinMaking.has(pid)) {
    const job = (async () => {
      let id = pid.slice(0, 26) + "-test";
      for (let n = 2; projects[id]; n++) id = pid.slice(0, 24) + "-test" + n;
      const code0 = ("TEST" + (live.invoiceCode ?? pid).toUpperCase().replace(/[^A-Z0-9]/g, "")).slice(0, 10);
      let code = code0;
      for (let n = 2; Object.values(projects).some((p) => p.invoiceCode === code); n++) code = code0.slice(0, 9) + n;
      await projectService.create({ id, name: live.name + " TEST", invoiceCode: code, sellerName: "TEST - " + (live.sellerName ?? live.name),
        sellerTin: /^[0-9]{6,15}$/.test(live.sellerTin ?? "") ? live.sellerTin : "0000000000", vatRateBp: live.vatRateBp, pricesIncludeVat: live.pricesIncludeVat, testOf: pid });
      // Same plans as the real product: main plans first, then add-ons.
      const list = (await plans.list(pid, false)).filter((p) => !p.retired).sort((a, b) => Number(a.kind === "addon") - Number(b.kind === "addon"));
      for (const p of list) {
        await plans.create(id, { planId: p.planId, product: p.product, billingPeriod: p.billingPeriod, priceMinor: p.priceMinor, trialDays: p.trialDays,
          description: p.description ?? undefined, kind: p.kind, minQuantity: p.minQuantity, unit: p.unit, unitPriceMinor: p.unitPriceMinor, features: p.features })
          .catch((e) => app.log.warn("test copy of " + pid + ": plan " + p.planId + " not copied: " + e.message));
      }
      await audit.write("system", "product.test_copy_created", "product:" + id, { of: pid, plans: list.length }, id);
      return id;
    })().finally(() => twinMaking.delete(pid));
    twinMaking.set(pid, job);
  }
  return twinMaking.get(pid)!;
}

/** INT-7: an integrator's own view of its key, usage, errors and deliveries. */
app.get("/v1/me", async (req) => {
  const integ = await integratorOf(req);
  const k = req.apiKey!;
  const [usage, errors, del] = await Promise.all([
    pool.query(`SELECT count(*)::int AS calls, count(*) FILTER (WHERE status >= 400)::int AS errors FROM api_calls WHERE key_id = $1 AND at > now() - interval '24 hours'`, [k.id]),
    pool.query(`SELECT method, route, status, at FROM api_calls WHERE key_id = $1 AND status >= 400 ORDER BY id DESC LIMIT 20`, [k.id]),
    pool.query(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending, count(*) FILTER (WHERE status = 'failed')::int AS failed, count(*) FILTER (WHERE status = 'acked')::int AS delivered FROM events WHERE integrator_id = $1`, [integ.id]),
  ]);
  const failedEvents = await pool.query(`SELECT id, type, attempts, last_status, last_error, created_at FROM events WHERE integrator_id = $1 AND status = 'failed' ORDER BY seq DESC LIMIT 20`, [integ.id]);
  return {
    integrator: integ.name, project: projectIdOf(req.project!), deliveryMode: integ.deliveryMode, callbackUrl: integ.callbackUrl, requestSigningRequired: !!integ.requireSignature,
    key: { prefix: k.prefix, env: k.env, scopes: k.scopes, expiresAt: k.expiresAt ?? null, rateLimitPerMin: k.rateLimitPerMin ?? 120, ipAllowlist: k.ipAllowlist ?? [] },
    last24h: usage.rows[0], recentErrors: errors.rows, deliveries: del.rows[0], failedEvents: failedEvents.rows,
  };
});

app.post("/v1/webhooks/test", { preHandler: need("events:read") }, async (req) => events.sendTest(await integratorOf(req)));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = (reply: FastifyReply, what: string) => err(reply, 404, "not_found", `${what} not found`);
/**
 * Isolation between integrators (PRJ-3): a key may only touch customers its own integrator created.
 * Anything else is answered exactly like an id that does not exist, so ids cannot be probed.
 */
const owns = async (req: FastifyRequest, accountId: unknown) =>
  typeof accountId === "string" && UUID.test(accountId) && events.isOwner((await integratorOf(req)).id, accountId);
const ownedSubscription = async (req: FastifyRequest, id: string) => {
  if (!UUID.test(id)) return undefined;
  const r = await kb.call(req.project!, "GET", `/subscriptions/${id}`);
  return r.status === 200 && (await owns(req, r.data.accountId)) ? r.data : undefined;
};
/** The legal document for a Kill Bill invoice, only if it belongs to one of the caller's customers. */
const ownedInvoice = async (req: FastifyRequest, kbInvoiceId: string) => {
  if (!UUID.test(kbInvoiceId)) return undefined;
  const pid = projectIdOf(req.project!);
  const r = await kb.call(req.project!, "GET", `/invoices/${kbInvoiceId}`);
  if (r.status !== 200 || !(await owns(req, r.data.accountId))) return undefined;
  await invoices.syncKbInvoice(pid, kbInvoiceId).catch(() => undefined);
  return invoices.forKbInvoice(pid, kbInvoiceId);
};

/** Legal invoice for a Kill Bill invoice id: the tax invoice once paid, the proforma before. */
app.get<{ Params: { id: string } }>("/v1/invoices/:id", { preHandler: need("invoices:read") }, async (req, reply) => {
  const inv = await ownedInvoice(req, req.params.id);
  if (!inv) return notFound(reply, "Invoice");
  const owing = await kb.call(req.project!, "GET", `/invoices/${req.params.id}`);
  const amountDue = Math.max(0, owing.data?.balance ?? 0);
  return { ...toJson(inv), amountDue, payWith: amountDue > 0 ? (await payments.channelsFor(inv.kbAccountId)).map((c) => c.id) : [] };
});

/**
 * Paying an invoice. Tana has no pages for buyers: the product's server calls this, gets the payment provider's
 * page (telebirr, Chapa, ... or the test wallet for test keys) and sends its buyer there. When the provider confirms,
 * the product receives payment.succeeded / subscription.activated by webhook. returnUrl is the product's own page
 * the buyer comes back to.
 */
const RETURN_URL = /^https?:\/\/[^\s"'<>]{3,490}$/;
app.post<{ Params: { id: string }; Body: { channel?: string; returnUrl?: string } }>("/v1/invoices/:id/pay", { preHandler: need("subscriptions:write") }, async (req, reply) => {
  try {
    const returnUrl = String(req.body?.returnUrl ?? "").trim();
    if (!RETURN_URL.test(returnUrl)) return err(reply, 400, "bad_request", "returnUrl must be the address of your page the buyer comes back to (https://...)");
    if (req.apiKey!.env === "live" && !returnUrl.startsWith("https://")) return err(reply, 400, "bad_request", "returnUrl must use https with a live key");
    if (!UUID.test(req.params.id)) return notFound(reply, "Invoice");
    const k = await kb.call(req.project!, "GET", `/invoices/${req.params.id}`);
    if (k.status !== 200 || !(await owns(req, k.data.accountId))) return notFound(reply, "Invoice");
    if ((k.data.balance ?? 0) <= 0) return reply.send({ status: "paid" });
    const pid = projectIdOf(req.project!);
    const c = await payments.checkoutFor(pid, req.params.id);
    const acc = await kb.call(req.project!, "GET", `/accounts/${k.data.accountId}`);
    const out = await payments.start(c.token, String(req.body?.channel ?? ""), { name: acc.data?.name ?? "Customer", email: acc.data?.email ?? "customer@example.et" }, returnUrl);
    return reply.send(out.status === "paid" ? { status: "paid" } : { status: "redirect", redirectUrl: (out as any).redirectUrl, amountDue: Number(c.amountMinor) / 100, currency: c.currency });
  } catch (e) { return apiFail(reply, e); }
});
/** Bank transfer: the product uploads the buyer's receipt; INSA finance checks it and confirms (Kaui > INSA > Payments). */
app.post<{ Params: { id: string }; Body: Record<string, string> }>("/v1/invoices/:id/bank-transfer", { preHandler: need("subscriptions:write"), bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
  try {
    if (!UUID.test(req.params.id)) return notFound(reply, "Invoice");
    const k = await kb.call(req.project!, "GET", `/invoices/${req.params.id}`);
    if (k.status !== 200 || !(await owns(req, k.data.accountId))) return notFound(reply, "Invoice");
    const c = await payments.checkoutFor(projectIdOf(req.project!), req.params.id);
    return reply.code(201).send(await payments.submitBankTransfer(c.token, req.body ?? {}));
  } catch (e) { return apiFail(reply, e); }
});
app.get<{ Params: { id: string } }>("/v1/invoices/:id/pdf", { preHandler: need("invoices:read") }, async (req, reply) => {
  const inv = await ownedInvoice(req, req.params.id);
  if (!inv) return notFound(reply, "Invoice");
  return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `inline; filename="${inv.number}.pdf"`).send(await renderInvoicePdf(inv));
});

/**
 * Kill Bill push notifications (registered per tenant by scripts/spike.sh). Any invoice or payment event
 * re-syncs that account's legal invoices, so a tax invoice appears as soon as a payment is confirmed.
 * The path secret stops anyone else from triggering it.
 */
const eventSecret = process.env.KB_EVENT_SECRET ?? "dev-event-secret";
const accountQueues = new Map<string, Promise<unknown>>();
app.post<{ Params: { project: string; secret: string }; Body: { eventType?: string; accountId?: string; objectId?: string } }>("/internal/kb-events/:project/:secret", async (req, reply) => {
  if (req.params.secret !== eventSecret || !projects[req.params.project]) return reply.code(404).send();
  const { eventType = "", accountId } = req.body ?? {};
  if (accountId) {
    // One account's notifications are handled in arrival order; different accounts run in parallel.
    const project = req.params.project, body = req.body;
    const run = (accountQueues.get(accountId) ?? Promise.resolve()).then(async () => {
      if (/^(INVOICE|PAYMENT)/.test(eventType)) await invoices.syncAccount(project, accountId);
      await events.handleKbEvent(project, body);
    }).catch((e) => req.log.error({ err: e, eventType }, "event handling failed"));
    accountQueues.set(accountId, run);
    run.finally(() => { if (accountQueues.get(accountId) === run) accountQueues.delete(accountId); });
  }
  return { ok: true };
});

/** Plans this product currently sells. Retired plans are left out (PLN-5). */
app.get("/v1/plans", { preHandler: need("plans:read") }, async (req) => {
  const list = await plans.list(projectIdOf(req.project!), false);
  return { plans: list.map((p) => planJson(p, req.project!.currency)) };
});

// ---- the product team manages its own plans (scope plans:write) ----
/** API error reply. Errors without a status are unexpected: they are logged in full (the caller only sees "Something went wrong"). */
const apiFail = (reply: FastifyReply, e: any) => { if (!e?.status) reply.request.log.error(e, "unexpected error in " + reply.request.method + " " + reply.request.url); else if (e.status >= 500) reply.request.log.warn(e.message); return apiFail0(reply, e); };
const apiFail0 = (reply: FastifyReply, e: any) => err(reply, e.status ?? 500, e.code ?? (e.status === 409 ? "conflict" : e.status === 404 ? "not_found" : e.status ? "bad_request" : "failed"), e.status ? e.message : "Something went wrong");
const minor = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : NaN);

/**
 * Adds a plan to this product. It is published to the billing engine at once and can be sold right away.
 * type: flat (default) | per_user (price per user, minQuantity) | addon (extra on top of a plan) | usage (unit, unitPrice)
 */
app.post<{ Body: Record<string, any> }>("/v1/plans", { preHandler: need("plans:write") }, async (req, reply) => {
  const b = req.body ?? {};
  const pid = projectIdOf(req.project!);
  const type = b.type ?? "flat";
  if (type !== "usage" && (typeof b.price !== "number" || !Number.isFinite(b.price))) return err(reply, 400, "bad_request", "price is required, in ETB, e.g. 1500 or 1500.50");
  try {
    const p = await plans.create(pid, { planId: String(b.plan ?? ""), product: String(b.product ?? ""), billingPeriod: String(b.billingPeriod ?? "MONTHLY"),
      priceMinor: type === "usage" && b.price === undefined ? 0 : minor(b.price), trialDays: Number(b.trialDays ?? 0), description: b.description,
      kind: type, minQuantity: b.minQuantity, unit: b.unit ?? b.pricePer, unitPriceMinor: minor(b.unitPrice), features: b.features });
    await audit.write("integrator:" + req.apiKey!.integrator, "plan.created", "plan:" + b.plan, b, pid);
    return reply.code(201).send(planJson(p!, req.project!.currency));
  } catch (e) { return apiFail(reply, e); }
});

/** Replaces a plan's feature list. Features never change a price, so this needs no approval. */
app.put<{ Params: { plan: string }; Body: { features?: unknown } }>("/v1/plans/:plan/features", { preHandler: need("plans:write") }, async (req, reply) => {
  const pid = projectIdOf(req.project!);
  try {
    const p = await plans.setFeatures(pid, req.params.plan, req.body?.features);
    await audit.write("integrator:" + req.apiKey!.integrator, "plan.features_changed", "plan:" + req.params.plan, p.features, pid);
    return planJson(p, req.project!.currency);
  } catch (e) { return apiFail(reply, e); }
});

/** A price change is done at once for new buyers (existing subscribers keep their price); a plan.price_changed webhook follows. */
app.post<{ Params: { plan: string }; Body: { price?: number; reason?: string } }>("/v1/plans/:plan/price", { preHandler: need("plans:write") }, async (req, reply) => {
  const pid = projectIdOf(req.project!);
  const priceMinor = Math.round(Number(req.body?.price) * 100);
  const plan = await plans.get(pid, req.params.plan);
  if (!plan) return notFound(reply, "Plan");
  try {
    await approvals.run(pid, "price_change", { planId: plan.planId, priceMinor, integrator: req.apiKey!.integrator },
      `Change price of ${plan.planId} from ${(plan.priceMinor / 100).toFixed(2)} to ${(priceMinor / 100).toFixed(2)} ${req.project!.currency} (by ${req.apiKey!.integrator})`,
      String(req.body?.reason ?? ""), { username: "integrator:" + req.apiKey!.integrator });
    return reply.code(200).send({ status: "changed", plan: plan.planId, priceMinor, note: "New buyers pay the new price. Existing subscribers keep theirs. A plan.price_changed webhook follows." });
  } catch (e) { return apiFail(reply, e); }
});

/** Stop selling a plan. Existing subscribers keep it. */
app.post<{ Params: { plan: string }; Body: { retired?: boolean } }>("/v1/plans/:plan/retire", { preHandler: need("plans:write") }, async (req, reply) => {
  const pid = projectIdOf(req.project!);
  try {
    const p = await plans.setRetired(pid, req.params.plan, req.body?.retired !== false);
    await audit.write("integrator:" + req.apiKey!.integrator, req.body?.retired !== false ? "plan.retired" : "plan.unretired", "plan:" + req.params.plan, undefined, pid);
    return planJson(p, req.project!.currency);
  } catch (e) { return apiFail(reply, e); }
});

// ---- the product team registers its own webhook (scope webhooks:write) ----
app.get("/v1/webhook", { preHandler: need("events:read") }, async (req) => {
  const i = await integratorOf(req);
  return { mode: i.deliveryMode, url: i.callbackUrl, signingSecret: i.webhookSecret };
});
app.put<{ Body: { url?: string } }>("/v1/webhook", { preHandler: need("webhooks:write") }, async (req, reply) => {
  const url = String(req.body?.url ?? "").trim();
  if (!url) return err(reply, 400, "bad_request", "url is required");
  if (process.env.ALLOW_INSECURE_WEBHOOKS !== "true") {
    try { await assertSafeUrl(url); } catch (e: any) { return err(reply, 400, "bad_url", "Webhook URL rejected: " + e.message + " (it must be https and reachable from the internet)"); }
  }
  const i = await integratorOf(req);
  const out = await events.configureIntegrator(i.projectId, i.id, url);
  req.integrator = out;
  await audit.write("integrator:" + i.name, "integrator.webhook_set", "integrator:" + i.id, { url }, i.projectId);
  return { mode: "webhook", url, signingSecret: out!.webhookSecret, note: "Verify every request with this secret. Then call POST /v1/webhooks/test." };
});

// ---- the integrator's own deliveries and customers (also Kaui > Developer tools) ----
/** The latest webhooks sent to this integrator, newest first, with their payload and delivery state. */
app.get<{ Querystring: { limit?: string } }>("/v1/deliveries", { preHandler: need("events:read") }, async (req) => {
  const integ = await integratorOf(req);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const r = await pool.query(
    `SELECT id, type, status, attempts, last_status, last_error, created_at, acked_at, next_attempt_at, payload
     FROM events WHERE integrator_id = $1 ORDER BY seq DESC LIMIT $2`, [integ.id, limit]);
  return { deliveries: r.rows.map((e) => ({ id: e.id, type: e.type, status: e.status === "acked" ? "delivered" : e.status, attempts: e.attempts,
    lastHttpStatus: e.last_status, lastError: e.last_error, createdAt: e.created_at, deliveredAt: e.acked_at, nextAttemptAt: e.status === "pending" ? e.next_attempt_at : null, data: e.payload })) };
});
/** Sends a failed or waiting webhook again, now. */
app.post<{ Params: { id: string } }>("/v1/deliveries/:id/resend", { preHandler: need("events:read") }, async (req, reply) => {
  if (!UUID.test(req.params.id)) return notFound(reply, "Delivery");
  const integ = await integratorOf(req);
  const r = await pool.query(`UPDATE events SET status = 'pending', next_attempt_at = now() WHERE integrator_id = $1 AND id = $2 AND status <> 'acked'`, [integ.id, req.params.id]);
  if (!r.rowCount) return err(reply, 409, "not_resendable", "Delivery not found or already delivered");
  return { queued: true };
});
/** Customers this integrator created, with the last thing that happened to each. */
app.get("/v1/customers", { preHandler: need("subscriptions:read") }, async (req) => {
  const integ = await integratorOf(req);
  const r = await pool.query(
    `SELECT c.payload->>'customerId' AS id, c.payload->>'externalKey' AS external_key, c.payload->>'name' AS name, c.created_at, l.type AS last_event, l.created_at AS last_event_at
     FROM events c
     LEFT JOIN LATERAL (SELECT type, created_at FROM events e WHERE e.integrator_id = c.integrator_id AND e.payload->>'customerId' = c.payload->>'customerId'
                        AND e.type <> 'customer.created' ORDER BY e.seq DESC LIMIT 1) l ON true
     WHERE c.integrator_id = $1 AND c.type = 'customer.created' ORDER BY c.seq DESC LIMIT 100`, [integ.id]);
  return { customers: r.rows.map((c) => ({ id: c.id, externalKey: c.external_key, name: c.name, createdAt: c.created_at, lastEvent: c.last_event, lastEventAt: c.last_event_at })) };
});

/** Emails being turned into a customer right now (a double click sends two requests at once). */
const creatingCustomer = new Set<string>();
/** This app's customer with this email (Kill Bill's account search, then exact email and owner), if any. */
async function customerWithEmail(req: FastifyRequest, integratorId: string, email: string) {
  const r = await kb.call(req.project!, "GET", `/accounts/search/${encodeURIComponent(email)}?offset=0&limit=100`);
  for (const a of ((r.status === 200 ? r.data : []) as any[]) ?? []) {
    if (String(a.email ?? "").trim().toLowerCase() === email && (await events.isOwner(integratorId, a.accountId))) return { id: a.accountId as string, externalKey: a.externalKey as string };
  }
  return undefined;
}

const PLAN = /^[A-Za-z0-9_-]{1,64}$/;
const text =(v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

app.post<{ Body: { externalKey?: string; name?: string; email?: string; tin?: string; locale?: string; phone?: string } }>(
  "/v1/customers",
  { preHandler: need("customers:write") },
  async (req, reply) => {
    const b = req.body ?? {};
    if (!text(b.externalKey, 100) || !text(b.name, 200) || !text(b.email, 200) || (b.tin !== undefined && !/^[0-9]{6,15}$/.test(b.tin)) || (b.phone !== undefined && !/^\+?[0-9]{9,15}$/.test(b.phone))) {
      return err(reply, 400, "bad_request", "externalKey, name and email are required; tin, if given, must be 6 to 15 digits; phone 9 to 15 digits");
    }
    const integ = await integratorOf(req);
    const existing = await kb.call(req.project!, "GET", `/accounts?externalKey=${encodeURIComponent(b.externalKey!)}`);
    if (existing.status === 200) {
      // Create-or-lookup, but only for the integrator's own customer. Someone else's key is simply "taken".
      return (await events.isOwner(integ.id, existing.data.accountId)) ? { id: existing.data.accountId, existing: true } : err(reply, 409, "external_key_taken", "This externalKey is already in use");
    }
    // One customer per email in an app (default): the same person signing up twice would get two accounts, two
    // subscriptions and two bills. (The same externalKey again is not an error: it returns that customer, above.)
    // An admin can allow it for a product (Products > Settings: "Allow several customers with the same email").
    const email = b.email!.trim().toLowerCase();
    const oneEmailOneCustomer = !req.project!.allowDuplicateEmails;
    const lockKey = integ.id + ":" + email;
    if (oneEmailOneCustomer && creatingCustomer.has(lockKey)) return err(reply, 409, "email_taken", "A customer with this email is being created right now");
    if (oneEmailOneCustomer) creatingCustomer.add(lockKey);
    let r;
    try {
      const same = oneEmailOneCustomer ? await customerWithEmail(req, integ.id, email) : null;
      if (same) return reply.code(409).send({ error: { code: "email_taken", message: `This app already has a customer with the email ${email} (externalKey ${same.externalKey}). Use that customer, or another email.`,
        customerId: same.id, externalKey: same.externalKey } });
      r = await kb.call(req.project!, "POST", "/accounts", {
        externalKey: b.externalKey, name: b.name, email: b.email!.trim(), currency: req.project!.currency, locale: b.locale ?? "en_US",
      });
    } finally { if (oneEmailOneCustomer) creatingCustomer.delete(lockKey); }
    if (r.status >= 300) return err(reply, 502, "billing_error", "Could not create customer");
    const id = r.location!.split("/").pop()!;
    if (b.tin) await kb.call(req.project!, "POST", `/accounts/${id}/customFields`, [{ name: "TIN", value: b.tin }]);
    const lang = (b.locale ?? "").startsWith("am") ? "am" : "en";
    await pool.query(`INSERT INTO customer_profiles (kb_account_id, project_id, phone, language) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [id, integ.projectId, b.phone ?? null, lang]);
    await events.setOwner(integ.projectId, id, integ.id, req.apiKey!.env !== "live");
    await events.emit(integ, "customer.created", `customer.created:${id}`, { customerId: id, externalKey: b.externalKey, name: b.name, email: b.email!.trim() });
    return reply.code(201).send({ id });
  },
);

/** The newest unpaid invoice of a customer, as the API shows it, with its pay link. Both null when nothing is owed. */
/** Ids of all of a customer's invoices, to notice the one a change creates. */
const invoiceIds = async (req: FastifyRequest, customerId: string) =>
  new Set((((await kb.call(req.project!, "GET", `/accounts/${customerId}/invoices`)).data as any[]) ?? []).map((i) => i.invoiceId as string));
/**
 * The newest unpaid invoice of a customer, as the API shows it, with its pay link. Both null when nothing is owed.
 * before: invoice ids from just before a change. Kill Bill writes the invoice for a change a moment later, so wait briefly for it.
 */
const latestInvoice = async (req: FastifyRequest, customerId: string, before?: Set<string>) => {
  const pid = projectIdOf(req.project!);
  if (before) for (const end = Date.now() + 4000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
    if ([...(await invoiceIds(req, customerId))].some((id) => !before.has(id))) break;
  }
  const unpaid = await kb.call(req.project!, "GET", `/accounts/${customerId}/invoices?unpaidInvoicesOnly=true`);
  const first = ((unpaid.data as any[]) ?? []).filter((i) => (i.balance ?? 0) > 0).sort((x, y) => Number(y.invoiceNumber ?? 0) - Number(x.invoiceNumber ?? 0))[0];
  if (!first) return { invoice: null, payWith: [] };
  const docs = await invoices.syncKbInvoice(pid, first.invoiceId).catch(() => []);
  return { invoice: { id: first.invoiceId, number: docs[0]?.number ?? null, amountDue: first.balance, currency: first.currency },
    payWith: (await payments.channelsFor(customerId)).map((c) => c.id) };
};
/**
 * One active subscription per plan per customer (default; an admin can allow more for a product: Products > Settings).
 * The customer's subscription to this plan that is not cancelled yet, if any.
 */
const startingSubscription = new Set<string>(); // customer + plan being started right now (two requests at the same time)
async function activeSubscriptionTo(req: FastifyRequest, customerId: string, planId: string) {
  const pid = projectIdOf(req.project!);
  const r = await kb.call(req.project!, "GET", `/accounts/${customerId}/bundles`);
  for (const bundle of ((r.data as any[]) ?? [])) for (const sub of (bundle.subscriptions ?? [])) {
    if (sub.productCategory !== "BASE" || sub.state === "CANCELLED" || sub.state === "EXPIRED") continue;
    if ((await plans.resolveId(pid, sub.planName)) === planId) return { id: sub.subscriptionId as string, state: sub.state as string, endsOn: (sub.cancelledDate as string | null) ?? null };
  }
  return null;
}
const addonPlan = (p: Plan) => {
  if (p.kind !== "addon") throw Object.assign(new Error(`Plan ${p.planId} is not an add-on`), { status: 400 });
  return p;
};

/**
 * PRV-1: creates the subscription and returns its first invoice and a checkout URL (null for trials and free plans).
 * quantity: number of users for per-user plans. addons: extras bought together, all on the same invoice.
 */
app.post<{ Body: { customerId?: string; planName?: string; plan?: string; quantity?: number; addons?: { plan?: string; quantity?: number }[] } }>(
  "/v1/subscriptions",
  { preHandler: need("subscriptions:write") },
  async (req, reply) => {
    const { customerId } = req.body ?? {};
    const planName = req.body?.planName ?? req.body?.plan;
    if (typeof planName !== "string" || !PLAN.test(planName)) return err(reply, 400, "bad_request", "planName is required");
    if (!(await owns(req, customerId))) return notFound(reply, "Customer");
    const pid = projectIdOf(req.project!);
    try {
      const plan = await plans.forSale(pid, planName);
      if (plan.kind === "addon") return err(reply, 400, "bad_request", `${plan.planId} is an add-on. Start a main plan first, then add it with POST /v1/subscriptions/{id}/addons`);
      const quantity = quantityFor(plan, req.body?.quantity);
      const wanted = Array.isArray(req.body?.addons) ? req.body!.addons! : [];
      if (wanted.length > 20) return err(reply, 400, "bad_request", "At most 20 add-ons at once");
      const extras: { plan: Plan; quantity: number }[] = [];
      for (const a of wanted) {
        const ap = addonPlan(await plans.forSale(pid, a?.plan));
        if (extras.some((x) => x.plan.planId === ap.planId)) return err(reply, 400, "bad_request", `List ${ap.planId} once and set its quantity`);
        extras.push({ plan: ap, quantity: quantityFor(ap, a?.quantity) });
      }
      const line = (p: Plan, q: number) => ({ accountId: customerId, planName: p.planId, ...(priceOverride(p, q) ? { priceOverrides: priceOverride(p, q) } : {}) });
      const onePerPlan = !req.project!.allowSameSubscription;
      const startKey = pid + ":" + customerId + ":" + plan.planId;
      if (onePerPlan) {
        // Taken before anything is awaited, so a second request at the same moment sees it.
        if (startingSubscription.has(startKey)) return err(reply, 409, "already_subscribed", `A subscription to ${plan.planId} is being started for this customer right now`);
        startingSubscription.add(startKey);
      }
      try {
      if (onePerPlan) {
        const has = await activeSubscriptionTo(req, customerId!, plan.planId);
        if (has) return reply.code(409).send({ error: { code: "already_subscribed", subscriptionId: has.id,
          message: `This customer already has a subscription to ${plan.planId} (${has.id}${has.endsOn ? ", ending " + String(has.endsOn).slice(0, 10) : ""}). Change it with change-plan or quantity instead of buying it again.` } });
      }
      let id: string, addons: { id: string; plan: string; quantity: number }[] = [];
      if (!extras.length) {
        const r = await kb.call(req.project!, "POST", "/subscriptions?callCompletion=true&callTimeoutSec=10", line(plan, quantity));
        if (r.status >= 300) { req.log.warn({ kbStatus: r.status, kb: r.data }, "Kill Bill refused the subscription"); return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Could not create subscription"); }
        id = r.location!.split("/").pop()!;
      } else {
        // One call, so the plan and its add-ons start together and land on one invoice.
        const r = await kb.call(req.project!, "POST", "/subscriptions/createSubscriptionWithAddOns?callCompletion=true&callTimeoutSec=10",
          [line(plan, quantity), ...extras.map((x) => line(x.plan, x.quantity))]);
        if (r.status >= 300) { req.log.warn({ kbStatus: r.status, kb: r.data }, "Kill Bill refused the subscription"); return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Could not create subscription"); }
        const bundle = await kb.call(req.project!, "GET", `/bundles/${r.location!.split("/").pop()}`);
        const subs = ((bundle.data?.subscriptions as any[]) ?? []);
        id = subs.find((s) => s.productCategory === "BASE").subscriptionId;
        for (const s of subs.filter((s) => s.productCategory === "ADD_ON")) {
          const planId = await plans.resolveId(pid, s.planName);
          const x = extras.find((e) => e.plan.planId === planId);
          if (x) { addons.push({ id: s.subscriptionId, plan: planId, quantity: x.quantity }); await plans.remember(pid, s.subscriptionId, planId, x.quantity, id); }
        }
      }
      await plans.remember(pid, id, plan.planId, quantity);
      return reply.code(201).send({ id, plan: plan.planId, quantity, addons, ...(await latestInvoice(req, customerId!)) });
      } finally { if (onePerPlan) startingSubscription.delete(startKey); }
    } catch (e) { return apiFail(reply, e); }
  },
);

app.get<{ Params: { id: string } }>("/v1/subscriptions/:id", { preHandler: need("subscriptions:read") }, async (req, reply) => {
  const sub = await ownedSubscription(req, req.params.id);
  if (!sub) return notFound(reply, "Subscription");
  const o = await kb.call(req.project!, "GET", `/accounts/${sub.accountId}/overdue`);
  const raw: string = o.data?.name ?? "CLEAR";
  const item = await plans.describe(projectIdOf(req.project!), sub);
  return { ...sub, planId: item.plan, type: item.type, quantity: item.quantity, addonOf: item.addonOf, features: item.features,
    nextBillingDate: sub.chargedThroughDate ?? null, graceStage: raw.includes("CLEAR") ? "CLEAR" : raw, graceExtendedUntil: (await grace.activeExtension(sub.accountId))?.until ?? null };
});

/** PLN-6: upgrade or downgrade, now (prorated by Kill Bill) or at the end of the paid period. */
app.post<{ Params: { id: string }; Body: { planName?: string; plan?: string; quantity?: number; at?: "now" | "period_end" } }>(
  "/v1/subscriptions/:id/change-plan",
  { preHandler: need("subscriptions:write") },
  async (req, reply) => {
    const planName = req.body?.planName ?? req.body?.plan;
    if (typeof planName !== "string" || !PLAN.test(planName)) return err(reply, 400, "bad_request", "planName is required");
    const sub = await ownedSubscription(req, req.params.id);
    if (!sub) return notFound(reply, "Subscription");
    const pid = projectIdOf(req.project!);
    try {
      const cur = await plans.describe(pid, sub);
      const target = await plans.forSale(pid, planName);
      if (cur.plan === target.planId) return err(reply, 409, "same_plan", "The subscription is already on this plan. To change the number of users use POST /v1/subscriptions/{id}/quantity");
      if (target.kind === "addon" || cur.type === "addon") return err(reply, 400, "bad_request", "Add-ons cannot be swapped with main plans");
      const keep = target.kind === "per_user" && cur.type === "per_user" ? Math.max(cur.quantity, target.minQuantity) : undefined;
      const quantity = quantityFor(target, req.body?.quantity ?? keep);
      const policy = req.body?.at === "period_end" ? "END_OF_TERM" : "IMMEDIATE";
      const ov = priceOverride(target, quantity);
      const before = await invoiceIds(req, sub.accountId);
      const r = await kb.call(req.project!, "PUT", `/subscriptions/${req.params.id}?billingPolicy=${policy}&callCompletion=true&callTimeoutSec=10`, { planName: target.planId, ...(ov ? { priceOverrides: ov } : {}) });
      if (r.status >= 300) return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Plan change failed (an unpaid invoice can block changes)");
      await plans.remember(pid, req.params.id, target.planId, quantity);
      return { changed: true, planName: target.planId, quantity, policy, ...(await latestInvoice(req, sub.accountId, policy === "IMMEDIATE" ? before : undefined)) };
    } catch (e) { return apiFail(reply, e); }
  },
);

/** More or fewer users (per-user plans) or items (add-ons). Takes effect now; Kill Bill charges or credits the difference. */
app.post<{ Params: { id: string }; Body: { quantity?: number } }>("/v1/subscriptions/:id/quantity", { preHandler: need("subscriptions:write") }, async (req, reply) => {
  const sub = await ownedSubscription(req, req.params.id);
  if (!sub) return notFound(reply, "Subscription");
  const pid = projectIdOf(req.project!);
  try {
    const cur = await plans.describe(pid, sub);
    const plan = await plans.get(pid, cur.plan);
    if (!plan || (plan.kind !== "per_user" && plan.kind !== "addon")) return err(reply, 400, "bad_request", "Only per-user plans and add-ons have a quantity");
    const quantity = quantityFor(plan, req.body?.quantity ?? NaN);
    if (quantity === cur.quantity) return err(reply, 409, "same_quantity", `The subscription already has ${quantity}`);
    const ov = priceOverride(plan, quantity);
    const before = await invoiceIds(req, sub.accountId);
    const r = await kb.call(req.project!, "PUT", `/subscriptions/${req.params.id}?billingPolicy=IMMEDIATE&callCompletion=true&callTimeoutSec=10`, { planName: plan.planId, ...(ov ? { priceOverrides: ov } : {}) });
    if (r.status >= 300) return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Could not change the quantity (an unpaid invoice can block changes)");
    await plans.remember(pid, req.params.id, plan.planId, quantity);
    return { changed: true, plan: plan.planId, quantity, previousQuantity: cur.quantity, ...(await latestInvoice(req, sub.accountId, before)) };
  } catch (e) { return apiFail(reply, e); }
});

/** Buys an add-on on top of a running subscription. The first invoice covers the rest of the current period. */
app.post<{ Params: { id: string }; Body: { plan?: string; quantity?: number } }>("/v1/subscriptions/:id/addons", { preHandler: need("subscriptions:write") }, async (req, reply) => {
  const sub = await ownedSubscription(req, req.params.id);
  if (!sub) return notFound(reply, "Subscription");
  if (sub.productCategory !== "BASE" || sub.state !== "ACTIVE") return err(reply, 400, "bad_request", "Add-ons can only be added to an active main subscription");
  const pid = projectIdOf(req.project!);
  try {
    const ap = addonPlan(await plans.forSale(pid, req.body?.plan));
    const quantity = quantityFor(ap, req.body?.quantity);
    const ov = priceOverride(ap, quantity);
    const before = await invoiceIds(req, sub.accountId);
    const r = await kb.call(req.project!, "POST", "/subscriptions?callCompletion=true&callTimeoutSec=10",
      { accountId: sub.accountId, bundleId: sub.bundleId, planName: ap.planId, ...(ov ? { priceOverrides: ov } : {}) });
    if (r.status >= 300) return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Could not add the add-on");
    const id = r.location!.split("/").pop()!;
    await plans.remember(pid, id, ap.planId, quantity, sub.subscriptionId);
    return reply.code(201).send({ id, plan: ap.planId, quantity, addonOf: sub.subscriptionId, ...(await latestInvoice(req, sub.accountId, before)) });
  } catch (e) { return apiFail(reply, e); }
});

app.post<{ Params: { id: string }; Body: { at?: "now" | "period_end"; reason?: string } }>(
  "/v1/subscriptions/:id/cancel",
  { preHandler: need("subscriptions:write") },
  async (req, reply) => {
    const sub = await ownedSubscription(req, req.params.id);
    if (!sub) return notFound(reply, "Subscription");
    const policy = req.body?.at === "now" ? "IMMEDIATE" : "END_OF_TERM";
    const reason = typeof req.body?.reason === "string" && req.body.reason.trim() ? req.body.reason.trim().slice(0, 300) : "not given";
    await pool.query(`INSERT INTO cancellations (project_id, kb_subscription_id, kb_account_id, policy, reason, by_whom) VALUES ($1,$2,$3,$4,$5,$6)`,
      [projectIdOf(req.project!), sub.subscriptionId, sub.accountId, policy, reason, "integrator:" + req.apiKey!.integrator]);
    const r = await kb.call(req.project!, "DELETE", `/subscriptions/${req.params.id}?entitlementPolicy=${policy}&billingPolicy=${policy}`);
    return r.status < 300 ? { cancelled: true, policy } : err(reply, 502, "billing_error", "Cancel failed");
  },
);

// ---- pay per use ----
const RECORD_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const usagePlanOf = async (req: FastifyRequest, sub: any) => {
  const item = await plans.describe(projectIdOf(req.project!), sub);
  const plan = await plans.get(projectIdOf(req.project!), item.plan);
  return plan?.kind === "usage" ? plan : undefined;
};

/**
 * Reports use on a pay-per-use subscription (e.g. 37 scans). Billed at the end of the period.
 * id is your own unique id for this record: sending the same id again is counted once.
 */
app.post<{ Body: { subscriptionId?: string; amount?: number; id?: string; date?: string } }>("/v1/usage", { preHandler: need("subscriptions:write") }, async (req, reply) => {
  const b = req.body ?? {};
  if (typeof b.amount !== "number" || !(b.amount > 0) || b.amount > 1e9) return err(reply, 400, "bad_request", "amount must be a number above 0, for example 37");
  if (typeof b.id !== "string" || !RECORD_ID.test(b.id)) return err(reply, 400, "bad_request", "id is required: your own unique id for this record (letters, digits, . _ : -), so a retry is not counted twice");
  if (b.date !== undefined && (typeof b.date !== "string" || !DAY.test(b.date))) return err(reply, 400, "bad_request", "date must look like 2026-11-13");
  const sub = await ownedSubscription(req, String(b.subscriptionId ?? ""));
  if (!sub) return notFound(reply, "Subscription");
  const plan = await usagePlanOf(req, sub);
  if (!plan) return err(reply, 400, "bad_request", "This subscription is not on a pay-per-use plan");
  if (sub.state !== "ACTIVE") return err(reply, 400, "bad_request", "The subscription is not active");
  const r = await kb.call(req.project!, "POST", "/usages", { subscriptionId: sub.subscriptionId, trackingId: b.id,
    unitUsageRecords: [{ unitType: plan.unit, usageRecords: [{ recordDate: b.date ?? today(), amount: b.amount }] }] });
  if (r.status === 400 && /already exists/i.test(String(r.data?.message ?? ""))) return { recorded: true, duplicate: true, id: b.id };
  if (r.status >= 300) return err(reply, r.status === 400 ? 400 : 502, "billing_error", "Could not record the use" + (r.data?.message ? ": " + r.data.message : ""));
  return reply.code(201).send({ recorded: true, duplicate: false, id: b.id, unit: plan.unit, amount: b.amount });
});

/** Total use so far (this month unless from/to are given) and what it costs at the plan's unit price. */
app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>("/v1/usage/:id", { preHandler: need("subscriptions:read") }, async (req, reply) => {
  const sub = await ownedSubscription(req, req.params.id);
  if (!sub) return notFound(reply, "Subscription");
  const plan = await usagePlanOf(req, sub);
  if (!plan) return err(reply, 400, "bad_request", "This subscription is not on a pay-per-use plan");
  const from = DAY.test(req.query.from ?? "") ? req.query.from! : today().slice(0, 8) + "01";
  const to = DAY.test(req.query.to ?? "") ? req.query.to! : new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const r = await kb.call(req.project!, "GET", `/usages/${sub.subscriptionId}?unitType=${encodeURIComponent(plan.unit!)}&startDate=${from}&endDate=${to}`);
  const total = Number(((r.data?.rolledUpUnits as any[]) ?? []).find((u) => u.unitType === plan.unit)?.amount ?? 0);
  const unitPrice = (plan.unitPriceMinor ?? 0) / 100;
  return { subscriptionId: sub.subscriptionId, plan: plan.planId, unit: plan.unit, from, to, total, unitPrice, cost: Math.round(total * unitPrice * 100) / 100, currency: req.project!.currency };
});

/**
 * PRV-5: entitlement = subscription state combined with the account's overdue (grace) state.
 * features: what the customer may use now, from the paid plan plus add-ons (numbers add up). Empty when access is none.
 */
app.get<{ Params: { id: string } }>("/v1/customers/:id/entitlements", { preHandler: need("entitlements:read") }, async (req, reply) => {
  if (!(await owns(req, req.params.id))) return notFound(reply, "Customer");
  const [bundles, overdue] = await Promise.all([
    kb.call(req.project!, "GET", `/accounts/${req.params.id}/bundles`),
    kb.call(req.project!, "GET", `/accounts/${req.params.id}/overdue`),
  ]);
  if (bundles.status !== 200) return notFound(reply, "Customer");
  const raw: string = overdue.data?.name ?? "CLEAR";
  const stage = raw.includes("CLEAR") ? "CLEAR" : raw; // Kill Bill's clear state is "__KILLBILL__CLEAR__OVERDUE_STATE__"
  const level = stage === "SUSPENDED" || stage === "CANCELLED" ? "none" : stage === "LIMITED" ? "limited" : "full";
  const pid = projectIdOf(req.project!);
  const kbSubs = (bundles.data as any[]).flatMap((b) => b.subscriptions ?? []);
  const started = kbSubs.length
    ? new Set((await pool.query(`SELECT kb_subscription_id::text AS id FROM subscription_state WHERE activated AND kb_subscription_id = ANY($1::uuid[])`, [kbSubs.map((s) => s.subscriptionId)])).rows.map((r) => r.id))
    : new Set<string>();
  const subs = [];
  const using: { features: Record<string, any>; quantity: number; addon: boolean }[] = [];
  for (const s of kbSubs) {
    const item = await plans.describe(pid, s);
    // "active": paid (or in a trial / free), not ended. Only these unlock features.
    const active = s.state === "ACTIVE" && started.has(s.subscriptionId);
    subs.push({ id: s.subscriptionId, plan: item.plan, type: item.type, quantity: item.quantity, state: s.state, active, ...(s.productCategory === "ADD_ON" ? { addonOf: item.addonOf } : {}) });
    if (active) using.push({ features: item.features, quantity: item.quantity, addon: s.productCategory === "ADD_ON" });
  }
  return { customerId: req.params.id, billingStage: stage, access: level, features: level === "none" ? {} : mergeFeatures(using), subscriptions: subs };
});

const problems = productionProblems();
if (problems.length) {
  for (const m of problems) app.log.error("production setting: " + m);
  app.log.error("refusing to start in production with unsafe settings (see .env.production.example)");
  process.exit(1);
}

/**
 * Database set-up at start (tables, one-off moves of old files). Several gateway servers starting at the same moment
 * take turns (a Postgres advisory lock), so they never create the same table at once.
 */
let tinsEncrypted = 0;
async function prepareDatabase() {
  const c = await pool.connect();
  try {
    await c.query(`SELECT pg_advisory_lock(hashtext('birtu-bill-startup'))`);
    await loadProjects(pool, projects, process.env.PROJECTS_FILE ?? "config/projects.json", app.log);
    await keys.init(app.log);
    // invoices.init applies the schema files; under the same lock so two servers never apply them at once.
    tinsEncrypted = await invoices.init(process.env.SCHEMA_FILE ?? join(__dirname, "..", "..", "platform", "schema.sql"));
    await health.init();
    await sandbox.init();
  } finally {
    await c.query(`SELECT pg_advisory_unlock(hashtext('birtu-bill-startup'))`).catch(() => undefined);
    c.release();
  }
}
/** Kill Bill test mode check (production only), with any product's tenant; see production.ts. */
const kbTestMode = (cfg?: ProjectCfg) => killBillTestModeProblem(process.env.KB_URL ?? "http://localhost:8080", process.env.KB_ADMIN_USER ?? "admin",
  process.env.KB_ADMIN_PASSWORD ?? "password", cfg ? { key: cfg.kbTenantKey, secret: cfg.kbTenantSecret } : undefined);
kbTestMode()
  .then((problem) => { if (problem) { app.log.error("production setting: " + problem); process.exit(1); } })
  .then(() => prepareDatabase())
  .then(() => kbTestMode(Object.values(projects)[0]))
  .then((problem) => { if (problem) { app.log.error("production setting: " + problem); process.exit(1); } })
  .then(async () => {
    const encryptedTins = tinsEncrypted;
    keys.startRefresh();
    if (encryptedTins) app.log.info({ encryptedTins }, "encrypted buyer TINs that were stored in plain text");
    for (const id of Object.keys(projects)) await plans.importFromKillBill(id).catch((e) => app.log.error(e, "could not import plans for " + id));
    const converted = await events.encryptLegacySecrets();
    if (converted) app.log.info({ converted }, "encrypted signing secrets that were stored in plain text");
    if (usingDevKey) app.log.warn("DATA_KEY is not set: secrets are encrypted with the public development key. Set DATA_KEY before real use.");
    await staff.bootstrap(app.log);
    await pool.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
    events.start();
    if (kauiEnabled()) syncKauiTenants(projects)
      .then((added) => { if (added.length) app.log.info({ added }, "products synced to Kaui"); return teams.syncAllTeams(); })
      .catch((e) => { app.log.warn("Kaui not reachable, products not synced to it yet: " + e.message); void health.beat("kaui_sync", false, { error: "products not added to Kaui: " + e.message }); });
    payments.startWorker();
    grace.start(app.log);
    health.start();
    return app.listen({ host: process.env.HOST ?? "0.0.0.0", port });
  })
  .catch((e) => { app.log.error(e, "startup failed (is platform-db running?)"); process.exit(1); });
