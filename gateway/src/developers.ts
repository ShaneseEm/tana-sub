import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";
import { checkPassword, hashPassword, passwordProblem, Session, can, kauiSecret } from "./staff";
import { decrypt, encrypt } from "./crypto";
import { AuditLog } from "./audit";
import { ProjectCfg } from "./kb";
import { assertSafeUrl } from "./delivery";
import { ensureTeamUser, kauiEnabled, setTeamAccess } from "./kaui";
import { ReportService } from "./reports";
import { InvoiceService, toJson } from "./invoices";
import { PlanService } from "./plans";
import { renderInvoicePdf } from "./pdf";
import { OperationsService, Scope } from "./operations";
import { REPORTS, ReportKind } from "./reports";
import { TeamContacts } from "./team-contacts";

/**
 * Developer accounts and API key requests.
 *
 *  1. A product team creates an account on Kaui's sign-in page ("Create an account") and creates an APP in Kaui
 *     (My product > My apps): it picks its
 *     product (Debo, Erga, ...) or, for a product Tana does not have yet, types it in (name, legal seller
 *     name, TIN). That is a request for a LIVE key (the only kind of key teams get).
 *  2. (INSA can still create products itself in Kaui > INSA > Products.)
 *  3. One INSA admin (keys.manage) approves or rejects it in Kaui (INSA > App requests). Approving a request for a
 *     new product first creates the product (needs products.manage too), then the key.
 *  4. The key is kept encrypted until the developer opens it once; then it is wiped.
 *  5. While the team has an active live key it signs in to KAUI (same email and password) and works there with its
 *     own product only: customers, subscriptions, invoices, payments (see kaui.ts). There is no /dev/ portal any more:
 *     Kaui's server calls /dev/api/... for the team (shared secret + the team's email), see kaui/controllers.
 *
 * Developer API:  /dev/api/...   (Authorization: Bearer <developer session token>)
 * Admin API:      /admin/api/key-requests...
 */
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;
const IDLE_MS = 2 * 60 * 60 * 1000, HARD_MS = 24 * 60 * 60 * 1000, MAX_FAILS = 5, LOCK_MS = 15 * 60 * 1000;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOf = (req: any) => { if (!UUID.test(req.params.id)) throw fail(404, "Request not found"); return req.params.id as string; };
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
/** Integrator names allow letters, digits, spaces, dots and dashes (same rule as the admin's key form). */
const integratorName = (org: string) => org.replace(/[^\w .-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "developer";

export interface Developer { id: string; email: string; name: string; organization: string; }
type IssueKey = (pid: string, payload: any) => Promise<{ result: { keyId: string; prefix: string }; secret: string }>;
type ValidateKey = (pid: string, payload: any) => Promise<void>;

export interface DeveloperDeps {
  pool: Pool; audit: AuditLog; projects: Record<string, ProjectCfg>;
  staffOf: (req: FastifyRequest) => Promise<Session | undefined>;
  keyActive: (keyId: string) => boolean;
  /** Roll key (keys.ts KeyStore.roll): new key for the same app; the old one works for overlapMs more. */
  rollKey: (oldKeyId: string, overlapMs: number) => Promise<{ id: string; prefix: string; full: string; oldUntil: string } | undefined>;
  revokeKey: (keyId: string) => Promise<boolean>;
  /** Monitoring (health.ts): records how a background job went, e.g. a team's Kaui set-up. */
  beat?: (name: string, ok: boolean, detail?: Record<string, unknown>) => Promise<void>;
  /** Monitoring as the team sees it (team-status.ts): platform problems and its own apps' webhook trouble. */
  teamStatus?: (devId: string) => Promise<unknown>;
  /** Sandbox test webhook server (sandbox-receiver.ts). */
  sandbox?: { allowed: (pid: string) => boolean; use: (pid: string, integratorId: string) => Promise<unknown>; state: (integratorId: string) => Promise<unknown>;
    setMode: (integratorId: string, mode: string) => Promise<void>; clear: (integratorId: string) => Promise<void>; isSandbox: (url: string | null) => boolean };
  /** Retry by hand (events.ts): one webhook now, all failed ones, and one webhook's details with every try. */
  retryNow?: (pid: string, eventId: string, by: string, integratorIds?: string[]) => Promise<unknown>;
  retryAll?: (pid: string, by: string, integratorIds?: string[], onlyIntegrator?: string) => Promise<unknown>;
  webhookDetails?: (pid: string, eventId: string, integratorIds?: string[]) => Promise<unknown>;
  /** Saves an app's webhook URL (events.ts configureIntegrator); returns the signing secret. */
  setWebhook?: (pid: string, integratorId: string, url: string) => Promise<{ signingSecret: string } | undefined>;
  /** Notification contacts (team-contacts.ts). */
  contacts?: TeamContacts;
  /** Sandbox: the TEST copy of a product (made on first use, index.ts); returns its id. */
  ensureTestTwin: (pid: string) => Promise<string>;
  issueKey: IssueKey; validateKey: ValidateKey; allScopes: string[];
  listCustomers: (pid: string) => Promise<unknown[]>; listPayments: (pid: string) => Promise<unknown[]>;
  reports: ReportService; invoices: InvoiceService; plans: PlanService; ops: OperationsService;
  /** Creates a product a team asked for; returns its id. */
  createProduct: (input: NewProduct, actor: string) => Promise<string>;
}
export interface NewProduct { name: string; sellerName: string; sellerTin: string; }

export function registerDevelopers(app: FastifyInstance, d: DeveloperDeps) {
  const { pool, audit, projects } = d;
  /** The product teams' Kaui site (its own address and sign-in, apart from the INSA admin site). */
  const kauiUrl = () => (process.env.KAUI_TEAMS_PUBLIC_URL ?? "http://127.0.0.1:9091").replace(/\/$/, "");
  const reqJson = (r: any) => ({
    id: r.id, product: r.product_name, projectId: r.project_id, env: r.env, purpose: r.purpose, webhookUrl: r.webhook_url,
    app: r.app_name, status: r.status, decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.note, keyPrefix: r.key_prefix,
    keyReady: !!r.key_secret_enc, revealedAt: r.revealed_at, createdAt: r.created_at,
    keyActive: r.status === "approved" && !!r.key_id && d.keyActive(r.key_id),
    // Roll key: the previous key and until when it still works (only while that is in the future).
    oldKey: r.old_key_prefix && r.old_key_until && new Date(r.old_key_until) > new Date() ? { prefix: r.old_key_prefix, until: r.old_key_until } : null,
    rolledAt: r.rolled_at ?? null,
    // Sandbox: the app's TEST key for the product's test copy (fake money), given at once without INSA.
    test: r.test_project_id ? {
      projectId: r.test_project_id, prefix: r.test_key_prefix, ready: !!r.test_key_secret_enc, revealedAt: r.test_revealed_at,
      active: !!r.test_key_id && d.keyActive(r.test_key_id),
      oldKey: r.test_old_key_prefix && r.test_old_key_until && new Date(r.test_old_key_until) > new Date() ? { prefix: r.test_old_key_prefix, until: r.test_old_key_until } : null,
    } : null,
    newProduct: r.new_product ?? null,
  });

  const run = (code: number, fn: (req: any, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    try { const out = await fn(req, reply); if (!reply.sent) return reply.code(code).send(out); }
    catch (e: any) {
      const st = e.status ?? e.statusCode;
      if (!st) app.log.error(e);
      return reply.code(st ?? 500).send({ error: { code: "failed", message: st ? e.message : "Something went wrong" } });
    }
  };

  // ------------------------------------------------------------------ developer sessions
  async function newSession(devId: string) {
    const token = randomBytes(32).toString("base64url");
    await pool.query(`INSERT INTO developer_sessions (token_hash, developer_id, idle_until, hard_until) VALUES ($1,$2,$3,$4)`,
      [tokenHash(token), devId, new Date(Date.now() + IDLE_MS), new Date(Date.now() + HARD_MS)]);
    await pool.query(`DELETE FROM developer_sessions WHERE hard_until < now() OR idle_until < now()`);
    return token;
  }
  const devGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    // A team signed in to Kaui: Kaui's server sends the shared secret and the team's email (its Kaui username).
    const kauiGot = String(req.headers["x-kaui-secret"] ?? "");
    if (kauiGot) {
      const same = createHash("sha256").update(kauiGot).digest(), want = createHash("sha256").update(kauiSecret()).digest();
      const email = String(req.headers["x-kaui-user"] ?? "").trim().toLowerCase();
      const k = timingSafeEqual(same, want) && email.includes("@")
        ? await pool.query(`SELECT id, email, name, organization FROM developers WHERE email = $1 AND NOT disabled`, [email]) : { rows: [] as any[] };
      if (!k.rows.length) return reply.code(401).send({ error: { code: "not_signed_in", message: "Please sign in again" } });
      (req as any).developer = k.rows[0] as Developer;
      return;
    }
    // Scripts and tests: a session token from /dev/api/login.
    const t = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const r = t ? await pool.query(
      `UPDATE developer_sessions s SET idle_until = LEAST(now() + $2::interval, s.hard_until) FROM developers d
       WHERE s.token_hash = $1 AND d.id = s.developer_id AND s.idle_until > now() AND s.hard_until > now() AND NOT d.disabled
       RETURNING d.id, d.email, d.name, d.organization`, [tokenHash(t), `${IDLE_MS / 1000} seconds`]) : { rows: [] as any[] };
    if (!r.rows.length) return reply.code(401).send({ error: { code: "not_signed_in", message: "Please sign in again" } });
    (req as any).developer = r.rows[0] as Developer;
  };
  const dev = (req: any) => req.developer as Developer;

  // ------------------------------------------------------------------ Kaui access (kaui.ts)
  /** Products where the team has an approved live key that is still active. */
  const myProducts = async (devId: string) => {
    const r = await pool.query(`SELECT project_id, key_id, status, test_project_id, test_key_id FROM key_requests WHERE developer_id = $1 AND env = 'live'`, [devId]);
    const live = r.rows.filter((x) => x.status === "approved" && !!x.key_id && d.keyActive(x.key_id) && projects[x.project_id]).map((x) => x.project_id as string);
    const test = r.rows.filter((x) => !!x.test_key_id && d.keyActive(x.test_key_id) && projects[x.test_project_id]).map((x) => x.test_project_id as string);
    const ids = [...new Set([...live, ...test])];
    return ids.map((id) => ({ id, name: projects[id].name }));
  };
  /** Brings the team's Kaui access in line with its active keys. Best effort: never fails the caller. */
  // One update at a time per team, each reading the team's products when it runs. Two at once (the test key when the
  // app is created, the live key when it is approved) could otherwise finish in the wrong order and leave the team
  // with the older list: an approved team without its live data.
  const syncing = new Map<string, Promise<void>>();
  const syncTeam = (devId: string, password?: string): Promise<void> => {
    const next = (syncing.get(devId) ?? Promise.resolve()).catch(() => undefined).then(() => syncTeamNow(devId, password));
    syncing.set(devId, next);
    void next.finally(() => { if (syncing.get(devId) === next) syncing.delete(devId); }).catch(() => undefined);
    return next;
  };
  const syncTeamNow = async (devId: string, password?: string) => {
    if (!kauiEnabled()) return;
    const r = await pool.query(`SELECT email, disabled FROM developers WHERE id = $1`, [devId]);
    const u = r.rows[0];
    if (!u) return;
    try {
      if (password) await ensureTeamUser(u.email, password);
      await setTeamAccess(u.email, projects, u.disabled ? [] : (await myProducts(devId)).map((p) => p.id));
      await syncDone(devId, null);
    } catch (e: any) {
      app.log.warn("Kaui access for " + u.email + " not updated (retried every minute): " + e.message);
      await syncDone(devId, e.message);
    }
  };
  /**
   * Teams whose Kaui set-up failed (e.g. Kaui was restarting when INSA approved their app) are remembered and tried
   * again every minute until it works: otherwise such a team would stay locked out of its product's pages.
   * INSA > Health shows "Team sign-ins in Kaui" failed while any team is still waiting (and alerts after 2 minutes).
   */
  const syncDone = async (devId: string, error: string | null) => {
    try {
      const r = await pool.query(`INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ('kaui_sync_pending', now(), true, '{}')
        ON CONFLICT (name) DO UPDATE SET at = now() RETURNING detail`);
      const pending: Record<string, { since: string; error: string; tries: number }> = r.rows[0].detail?.teams ?? {};
      if (error) pending[devId] = { since: pending[devId]?.since ?? new Date().toISOString(), error, tries: (pending[devId]?.tries ?? 0) + 1 };
      else delete pending[devId];
      await pool.query(`UPDATE ops_heartbeats SET detail = $1 WHERE name = 'kaui_sync_pending'`, [JSON.stringify({ teams: pending })]);
      const waiting = Object.keys(pending).length;
      void d.beat?.("kaui_sync", waiting === 0, waiting === 0 ? { team: devId }
        : { error: `${waiting} team(s) not set up in Kaui yet, retried every minute (last error: ${error ?? Object.values(pending)[0].error})`, waiting });
    } catch { void d.beat?.("kaui_sync", !error, error ? { team: devId, error } : { team: devId }); }
  };
  if (kauiEnabled()) {
    const retry = setInterval(async () => {
      const c = await pool.connect().catch(() => null);
      if (!c) return;
      try {
        if (!(await c.query(`SELECT pg_try_advisory_lock(hashtext('birtu-bill-kaui-retry')) AS ok`)).rows[0].ok) return; // one server retries
        try {
          const r = await c.query(`SELECT detail FROM ops_heartbeats WHERE name = 'kaui_sync_pending'`);
          for (const devId of Object.keys(r.rows[0]?.detail?.teams ?? {}).slice(0, 20)) await syncTeam(devId);
        } finally { await c.query(`SELECT pg_advisory_unlock(hashtext('birtu-bill-kaui-retry'))`).catch(() => undefined); }
      } catch (e) { app.log.warn(e, "Kaui retry round failed"); }
      finally { c.release(); }
    }, Number(process.env.KAUI_RETRY_MS ?? 60_000));
    retry.unref();
  }

  // ------------------------------------------------------------------ sign up / sign in
  const limited = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  app.post("/dev/api/signup", limited, run(201, async (req) => {
    const b = req.body ?? {};
    const email = String(b.email ?? "").trim().toLowerCase(), name = String(b.name ?? "").trim(), organization = String(b.organization ?? "").trim();
    const password = String(b.password ?? "");
    if (!EMAIL.test(email)) throw fail(400, "Enter a valid email address");
    if (name.length < 2 || name.length > 100) throw fail(400, "Enter your full name");
    if (organization.length < 2 || organization.length > 60) throw fail(400, "Enter your team or product name (2 to 60 characters)");
    const weak = passwordProblem(password);
    if (weak) throw fail(400, weak);
    const r = await pool.query(`INSERT INTO developers (email, name, organization, password_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id`,
      [email, name, organization, hashPassword(password)]);
    if (!r.rows.length) throw fail(409, "An account with this email already exists. Sign in instead.");
    await audit.write("developer:" + email, "developer.signed_up", "developer:" + r.rows[0].id, { organization });
    await syncTeam(r.rows[0].id, password); // Kaui user with the same password, ready at once (no products until INSA approves)
    return { token: await newSession(r.rows[0].id), developer: { email, name, organization } };
  }));

  app.post("/dev/api/login", limited, run(200, async (req) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase(), password = String(req.body?.password ?? "");
    const r = await pool.query(`SELECT * FROM developers WHERE email = $1`, [email]);
    const u = r.rows[0];
    const wrong = fail(401, "Wrong email or password");
    if (!u) { hashPassword(password); throw wrong; } // same time cost as a real check
    if (u.disabled) throw fail(403, "This account is disabled. Contact your Tana administrator.");
    if (u.locked_until && new Date(u.locked_until) > new Date()) throw fail(429, "Too many wrong attempts. Try again in 15 minutes.");
    if (!checkPassword(password, u.password_hash)) {
      const fails = u.failed_logins + 1;
      await pool.query(`UPDATE developers SET failed_logins = $2, locked_until = $3 WHERE id = $1`,
        [u.id, fails >= MAX_FAILS ? 0 : fails, fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MS) : null]);
      await audit.write("developer:" + email, "developer.login_failed", "developer:" + u.id);
      throw wrong;
    }
    await pool.query(`UPDATE developers SET failed_logins = 0, locked_until = NULL WHERE id = $1`, [u.id]);
    await syncTeam(u.id, password); // makes or updates the Kaui sign-in with this password (teams from the old portal)
    return { token: await newSession(u.id), developer: { email: u.email, name: u.name, organization: u.organization } };
  }));

  app.post("/dev/api/logout", run(200, async (req) => {
    const t = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (t) await pool.query(`DELETE FROM developer_sessions WHERE token_hash = $1`, [tokenHash(t)]);
    return { ok: true };
  }));

  app.get("/dev/api/me", { preHandler: devGuard }, run(200, async (req) => dev(req)));
  /** The status bar on the teams' Kaui pages and the notices on My apps. */
  app.get("/dev/api/status", { preHandler: devGuard }, run(200, async (req) => d.teamStatus ? d.teamStatus(dev(req).id) : { system: [], apps: [] }));

  // ------------------------------------------------------------------ notification contacts (My apps > Notifications)
  const C = () => { if (!d.contacts) throw fail(503, "Notifications are not available"); return d.contacts; };
  const contactLimit = { preHandler: devGuard, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } };
  app.get("/dev/api/contacts", { preHandler: devGuard }, run(200, async (req) => C().list(dev(req).id)));
  app.post("/dev/api/contacts", contactLimit, run(201, async (req) => {
    const out = await C().add(dev(req).id, req.body ?? {});
    await audit.write("developer:" + dev(req).email, "contact.added", "contact:" + out.id, { email: String(req.body?.email ?? "").toLowerCase() });
    return out;
  }));
  app.post("/dev/api/contacts/:id/update", { preHandler: devGuard }, run(200, async (req) => {
    await C().update(dev(req).id, req.params.id, req.body ?? {});
    await audit.write("developer:" + dev(req).email, "contact.changed", "contact:" + req.params.id, req.body ?? {});
    return { ok: true };
  }));
  app.post("/dev/api/contacts/:id/remove", { preHandler: devGuard }, run(200, async (req) => {
    await C().remove(dev(req).id, req.params.id);
    await audit.write("developer:" + dev(req).email, "contact.removed", "contact:" + req.params.id);
    return { ok: true };
  }));
  app.post("/dev/api/contacts/:id/resend", contactLimit, run(200, async (req) => { await C().sendConfirm(dev(req).id, req.params.id); return { sent: true }; }));
  app.post("/dev/api/contacts/:id/test", contactLimit, run(200, async (req) => C().test(dev(req).id, req.params.id)));

  /** Products a developer can ask a key for (names only, nothing secret). */
  app.get("/dev/api/products", run(200, async () => ({
    products: Object.entries(projects).filter(([, p]) => !p.internal && !p.testOf).map(([id, p]) => ({ id, name: p.name })),
    kauiUrl: kauiUrl(),
  })));

  // ------------------------------------------------------------------ apps and keys (developer side)
  // Only LIVE keys: a product team creates an APP under a product INSA made (Debo, Erga, ...). That is a request to
  // INSA; one INSA admin approves or rejects it in Kaui; on approval the live key is shown to the team once.
  const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,39}$/;

  app.get("/dev/api/key-requests", { preHandler: devGuard }, run(200, async (req) => {
    const r = await pool.query(`SELECT * FROM key_requests WHERE developer_id = $1 AND env = 'live' ORDER BY created_at DESC`, [dev(req).id]);
    return { requests: r.rows.map(reqJson) };
  }));

  /** Creates an app = asks INSA for a live key for it. Also used to ask again after a rejection or a revoked key. */
  app.post("/dev/api/apps", { preHandler: devGuard, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, run(201, async (req) => {
    const b = req.body ?? {};
    const name = String(b.name ?? "").trim();
    let pid = String(b.projectId ?? "").trim();
    const purpose = String(b.purpose ?? "").trim();
    if (!APP_NAME.test(name)) throw fail(400, "App name: 2 to 40 letters, digits, spaces, dots or dashes (e.g. Debo website)");
    // A product Tana does not have yet: the team types it in; INSA creates it when approving.
    let np: NewProduct | null = null;
    if (pid === "" || pid === "new") {
      const n = b.newProduct ?? {};
      np = { name: String(n.name ?? "").trim().replace(/\s+/g, " "), sellerName: String(n.sellerName ?? "").trim(), sellerTin: String(n.sellerTin ?? "").trim() };
      if (np.name.length < 2 || np.name.length > 60) throw fail(400, "Product name: 2 to 60 characters (e.g. Serqni)");
      if (np.sellerName.length < 2 || np.sellerName.length > 120) throw fail(400, "Legal seller name: the name printed on VAT invoices (2 to 120 characters)");
      if (!/^[0-9]{6,15}$/.test(np.sellerTin)) throw fail(400, "Seller TIN: 6 to 15 digits");
      const lower = np.name.toLowerCase();
      if (Object.values(projects).some((p) => p.name.toLowerCase() === lower)) throw fail(409, "This product already exists: choose it in the list instead.");
      const waiting = await pool.query(`SELECT developer_id FROM key_requests WHERE status = 'pending' AND project_id IS NULL AND lower(product_name) = $1`, [lower]);
      if (waiting.rows.some((x) => x.developer_id === dev(req).id)) throw fail(409, "You already asked for this product. Please wait for the answer.");
      if (waiting.rowCount) throw fail(409, "Another team already asked for a product with this name. Choose another name.");
      pid = "";
    } else if (!Object.prototype.hasOwnProperty.call(projects, pid) || projects[pid].testOf) throw fail(400, "Choose your product, or pick: My product is new.");
    if (purpose.length < 10 || purpose.length > 500) throw fail(400, "Say in a sentence what the app does (10 to 500 characters)");
    const webhookUrl = String(b.webhookUrl ?? "").trim() || null;
    if (webhookUrl && process.env.ALLOW_INSECURE_WEBHOOKS !== "true") {
      try { await assertSafeUrl(webhookUrl); } catch (e: any) { throw fail(400, "Webhook URL rejected: " + e.message); }
    }
    // The app name is the integrator name inside the product: it must not belong to anyone else.
    const rows = np ? [] : (await pool.query(`SELECT developer_id, status, key_id FROM key_requests WHERE project_id = $1 AND lower(app_name) = lower($2)`, [pid, name])).rows;
    if (rows.some((x) => x.developer_id !== dev(req).id)) throw fail(409, "This app name is already used in this product. Choose another.");
    if (!np && !rows.length && (await pool.query(`SELECT 1 FROM integrators WHERE project_id = $1 AND lower(name) = lower($2)`, [pid, name])).rowCount)
      throw fail(409, "This app name is already used in this product. Choose another.");
    if (rows.some((x) => x.status === "pending")) throw fail(409, "This app is already waiting for approval.");
    if (rows.some((x) => x.status === "approved" && x.key_id && d.keyActive(x.key_id))) throw fail(409, "This app already has a live key.");
    // One key per product per team: no second request while one is waiting or a key is still active.
    // After a rejection or a revoked key the team may ask again.
    const sameProduct = np ? [] : (await pool.query(`SELECT status, key_id FROM key_requests WHERE developer_id = $1 AND project_id = $2 AND env = 'live'`, [dev(req).id, pid])).rows;
    if (sameProduct.some((x) => x.status === "pending")) throw fail(409, "You already asked for a key for this product. Please wait for the answer.");
    if (sameProduct.some((x) => x.status === "approved" && x.key_id && d.keyActive(x.key_id))) throw fail(409, "You already have a key for this product. Only one key per product is allowed.");
    const mine = await pool.query(`SELECT count(*)::int AS n FROM key_requests WHERE developer_id = $1 AND status = 'pending'`, [dev(req).id]);
    if (mine.rows[0].n >= 10) throw fail(429, "You have 10 apps waiting for approval already");
    const r = await pool.query(`INSERT INTO key_requests (developer_id, project_id, product_name, env, purpose, webhook_url, app_name, new_product) VALUES ($1,$2,$3,'live',$4,$5,$6,$7) RETURNING *`,
      [dev(req).id, pid || null, np ? np.name : projects[pid].name, purpose, webhookUrl, name, np ? JSON.stringify(np) : null]);
    await audit.write("developer:" + dev(req).email, "key.requested", "key_request:" + r.rows[0].id, { app: name, env: "live", newProduct: np ?? undefined }, pid || undefined);
    // Sandbox: the test key comes at once (a new product gets it when INSA creates the product). Never fails the request.
    if (pid) await makeTestKey(r.rows[0], dev(req).email).catch((e) => app.log.warn("test key for " + name + " not made: " + e.message));
    return reqJson((await pool.query(`SELECT * FROM key_requests WHERE id = $1`, [r.rows[0].id])).rows[0]);
  }));

  /** The columns of the live key and of the test key (sandbox) of an app. */
  const COLS = {
    live: { id: "key_id", prefix: "key_prefix", secret: "key_secret_enc", shown: "revealed_at", oldIds: "old_key_ids", oldPrefix: "old_key_prefix", oldUntil: "old_key_until" },
    test: { id: "test_key_id", prefix: "test_key_prefix", secret: "test_key_secret_enc", shown: "test_revealed_at", oldIds: "test_old_key_ids", oldPrefix: "test_old_key_prefix", oldUntil: "test_old_key_until" },
  } as const;
  const envOf = (req: any): "live" | "test" => (req.body?.env ?? req.query?.env) === "test" ? "test" : "live";

  /**
   * Sandbox: makes the app's TEST key for the product's test copy (made on first use). Kept encrypted until the team
   * opens it once, like the live key. No INSA approval: it only moves fake money (test wallet) in the test copy.
   */
  async function makeTestKey(k: any, email: string) {
    if (!k.project_id || k.status === "rejected" || (k.test_key_id && d.keyActive(k.test_key_id))) return;
    const tp = await d.ensureTestTwin(k.project_id);
    const payload = { integrator: k.app_name ?? integratorName(k.organization ?? "app"), env: "sandbox", scopes: d.allScopes, ipAllowlist: [] };
    await d.validateKey(tp, payload);
    const out = await d.issueKey(tp, payload);
    // Only one wins if two calls race; a revoked or expired earlier test key stays in the list for the API log.
    const u = await pool.query(`UPDATE key_requests SET test_project_id = $2, test_key_id = $3, test_key_prefix = $4, test_key_secret_enc = $5, test_revealed_at = NULL,
        test_old_key_ids = CASE WHEN test_key_id IS NULL THEN test_old_key_ids ELSE array_append(test_old_key_ids, test_key_id) END
      WHERE id = $1 AND test_key_id IS NOT DISTINCT FROM $6`, [k.id, tp, out.result.keyId, out.result.prefix, encrypt(out.secret), k.test_key_id ?? null]);
    if (!u.rowCount) { await d.revokeKey(out.result.keyId); return; }
    await audit.write("developer:" + email, "key.test_issued", "key:" + out.result.prefix, { app: k.app_name, request: k.id }, tp);
    void syncTeam(k.developer_id); // the team sees the test copy in Kaui
  }

  /** An app made before sandbox existed (or whose test key was revoked): get its test key now. */
  app.post("/dev/api/key-requests/:id/test-key", { preHandler: devGuard, config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, run(200, async (req) => {
    const r = await pool.query(`SELECT * FROM key_requests WHERE id = $1 AND developer_id = $2`, [idOf(req), dev(req).id]);
    const k = r.rows[0];
    if (!k) throw fail(404, "App not found");
    if (k.status === "rejected") throw fail(409, "This app was rejected. Ask again first.");
    if (!k.project_id) throw fail(409, "Your product is new: you get the test key as soon as the product is created.");
    if (k.test_key_id && d.keyActive(k.test_key_id)) throw fail(409, "This app already has a test key. Lost it? Click Get a new test key.");
    await makeTestKey(k, dev(req).email);
    return reqJson((await pool.query(`SELECT * FROM key_requests WHERE id = $1`, [k.id])).rows[0]);
  }));

  /** Shows the key once (live: after INSA approved; test: at once). After this only the prefix is known. */
  app.post("/dev/api/key-requests/:id/reveal", { preHandler: devGuard }, run(200, async (req) => {
    const env = envOf(req), c = COLS[env];
    const r = await pool.query(
      `WITH old AS (SELECT id, ${c.secret} AS secret FROM key_requests WHERE id = $1 AND developer_id = $2 ${env === "live" ? "AND status = 'approved'" : ""} AND ${c.secret} IS NOT NULL FOR UPDATE)
       UPDATE key_requests k SET ${c.secret} = NULL, ${c.shown} = now() FROM old WHERE k.id = old.id RETURNING old.secret`, [idOf(req), dev(req).id]);
    if (!r.rows.length) throw fail(404, `This ${env === "test" ? "test " : ""}key was already shown once. If you lost it, click Get a new ${env === "test" ? "test " : ""}key.`);
    await audit.write("developer:" + dev(req).email, env === "test" ? "key.test_revealed" : "key.revealed", "key_request:" + req.params.id);
    return { key: decrypt(r.rows[0].secret), env };
  }));

  /**
   * Roll key (like Stripe): the team makes a new key for its app itself, no INSA approval (a live key's app already
   * is approved; a test key only moves fake money). The new key is shown once in this reply. The old key keeps working
   * for the overlap the team chose ("now", 1 hour, 24 hours or 7 days) so its website does not break while it swaps.
   * Body: {overlap, env: "live" (default) | "test"}.
   */
  const OVERLAP: Record<string, number> = { now: 0, "1h": 3600_000, "24h": 86400_000, "7d": 7 * 86400_000 };
  app.post("/dev/api/key-requests/:id/roll", { preHandler: devGuard, config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, run(200, async (req) => {
    const overlap = String(req.body?.overlap ?? "24h");
    if (!(overlap in OVERLAP)) throw fail(400, "Choose when the old key stops: now, 1h, 24h or 7d");
    const env = envOf(req), c = COLS[env];
    const r = await pool.query(`SELECT * FROM key_requests WHERE id = $1 AND developer_id = $2`, [idOf(req), dev(req).id]);
    const k = r.rows[0];
    if (!k || (env === "live" && k.status !== "approved") || !k[c.id]) throw fail(404, "App not found");
    if (!d.keyActive(k[c.id])) throw fail(409, env === "test" ? "This app's test key was revoked. Click Get a test key." : "This app's key was revoked or has expired. Ask again in My apps.");
    if (k[c.secret]) throw fail(409, `Your current ${env === "test" ? "test " : ""}key was never shown yet. Click Show my ${env === "test" ? "test " : ""}key first.`);
    const out = await d.rollKey(k[c.id], OVERLAP[overlap]);
    if (!out) throw fail(409, "This app's key is not active");
    // Only one roll wins if the team clicks twice at once; the loser's new key is revoked again.
    const u = await pool.query(`UPDATE key_requests SET ${c.id} = $3, ${c.prefix} = $4, ${c.oldIds} = array_append(${c.oldIds}, $2),
      ${c.oldPrefix} = $5, ${c.oldUntil} = $6, ${env === "live" ? "rolled_at = now(), " : ""}${c.shown} = now() WHERE id = $1 AND ${c.id} = $2`,
      [k.id, k[c.id], out.id, out.prefix, k[c.prefix], out.oldUntil]);
    if (!u.rowCount) { await d.revokeKey(out.id); throw fail(409, "A new key was just made. Reload the page."); }
    await audit.write("developer:" + dev(req).email, "key.rolled", "key:" + out.prefix,
      { app: k.app_name, env, oldKey: k[c.prefix], oldKeyWorksUntil: out.oldUntil, overlap }, env === "test" ? k.test_project_id : k.project_id);
    return { key: out.full, prefix: out.prefix, env, oldKey: { prefix: k[c.prefix], until: out.oldUntil } };
  }));

  /**
   * POST /v1/keys/roll {overlap}: the app makes a new key for itself with its current key (API and MCP), the same as
   * My apps > Get a new key: the old key keeps working for the overlap (now, 1h, 24h or 7d). Only keys of an app made
   * in My apps (keys an admin issued by hand are rolled by the admin). The new key is shown once, in the answer.
   */
  app.post("/v1/keys/roll", { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, run(200, async (req) => {
    const key = (req as any).apiKey as { id: string; env?: string } | undefined;
    if (!key) throw fail(401, "Missing, invalid, expired or revoked API key");
    const overlap = String(req.body?.overlap ?? "24h");
    if (!(overlap in OVERLAP)) throw fail(400, "overlap must be now, 1h, 24h or 7d (how long the old key keeps working)");
    const r = await pool.query(`SELECT * FROM key_requests WHERE key_id = $1 OR test_key_id = $1`, [key.id]);
    const k = r.rows[0];
    if (!k) {
      const m = await pool.query(`SELECT 1 FROM mcp_keys WHERE key_id = $1`, [key.id]);
      throw fail(409, m.rowCount ? "This is an MCP key: make a new one in My apps > AI assistants and revoke this one there"
        : "This key was issued by an admin, not from My apps: ask the admin for a new one");
    }
    const env: "live" | "test" = k.test_key_id === key.id ? "test" : "live", c = COLS[env];
    const out = await d.rollKey(k[c.id], OVERLAP[overlap]);
    if (!out) throw fail(409, "This key is not active");
    const u = await pool.query(`UPDATE key_requests SET ${c.id} = $3, ${c.prefix} = $4, ${c.oldIds} = array_append(${c.oldIds}, $2),
      ${c.oldPrefix} = $5, ${c.oldUntil} = $6, ${env === "live" ? "rolled_at = now(), " : ""}${c.shown} = now(), ${c.secret} = NULL WHERE id = $1 AND ${c.id} = $2`,
      [k.id, k[c.id], out.id, out.prefix, k[c.prefix], out.oldUntil]);
    if (!u.rowCount) { await d.revokeKey(out.id); throw fail(409, "A new key was just made. Use that one."); }
    await audit.write("integrator:" + k.app_name, "key.rolled", "key:" + out.prefix,
      { app: k.app_name, env, oldKey: k[c.prefix], oldKeyWorksUntil: out.oldUntil, overlap, via: "api" }, env === "test" ? k.test_project_id : k.project_id);
    return { key: out.full, prefix: out.prefix, env, oldKey: { prefix: k[c.prefix], worksUntil: out.oldUntil },
      note: "Save the new key now: it is shown only once. The old key " + (overlap === "now" ? "stopped working." : "keeps working until " + new Date(out.oldUntil ?? Date.now()).toISOString() + ".") };
  }));

  /**
   * MCP keys (My apps > AI assistants): a key just for an AI assistant, made with one click, separate from the app's
   * server key so it can be revoked on its own. Same integrator as the app (same customers, webhooks, API logs).
   * env: test (default, fake money) or live (approved apps only). access: read (default: the assistant can only look)
   * or full. At most 5 active MCP keys per app. The key is shown once, in the answer.
   */
  const READ_SCOPES = ["plans:read", "subscriptions:read", "entitlements:read", "invoices:read", "events:read"];
  const mcpJson = (m: any, apps: Record<string, string>) => ({ id: String(m.id), appId: m.key_request_id, app: apps[m.key_request_id] ?? "", name: m.name, env: m.env, access: m.access,
    prefix: m.mcp_prefix ?? m.prefix, createdAt: m.created_at, active: !m.revoked_at && !!m.mcp_hash && d.keyActive(m.key_id), revokedAt: m.revoked_at });
  /** MCP keys made before they were their own kind of key were plain API keys: switched off (once, quietly). */
  const retireOldMcpKeys = async () => {
    const r = await pool.query(`UPDATE mcp_keys SET revoked_at = now() WHERE mcp_hash IS NULL AND revoked_at IS NULL RETURNING key_id`).catch(() => ({ rows: [] as any[] }));
    for (const x of r.rows) await d.revokeKey(x.key_id).catch(() => undefined);
  };
  app.get("/dev/api/mcp-keys", { preHandler: devGuard }, run(200, async (req) => {
    await retireOldMcpKeys();
    const r = await pool.query(`SELECT m.*, k.app_name FROM mcp_keys m JOIN key_requests k ON k.id = m.key_request_id WHERE m.developer_id = $1 ORDER BY m.created_at DESC LIMIT 50`, [dev(req).id]);
    const names = Object.fromEntries(r.rows.map((x) => [x.key_request_id, x.app_name]));
    return { keys: r.rows.map((m) => mcpJson(m, names)) };
  }));
  app.post("/dev/api/mcp-keys", { preHandler: devGuard, config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, run(201, async (req) => {
    const b = req.body ?? {};
    const env: "test" | "live" = b.env === "live" ? "live" : "test";
    const access: "read" | "full" = b.access === "full" ? "full" : "read";
    const name = String(b.name ?? "").trim().slice(0, 60) || "AI assistant";
    const r = await pool.query(`SELECT * FROM key_requests WHERE id = $1 AND developer_id = $2`, [String(b.appId ?? ""), dev(req).id]).catch(() => ({ rows: [] as any[] }));
    const k = r.rows[0];
    if (!k) throw fail(404, "Choose one of your apps");
    if (!k.project_id) throw fail(409, "Your product is new: MCP keys can be made once the product is created");
    if (env === "live" && k.status !== "approved") throw fail(409, "This app is not approved yet: make a test MCP key, or wait for the approval");
    const active = await pool.query(`SELECT key_id FROM mcp_keys WHERE key_request_id = $1 AND revoked_at IS NULL`, [k.id]);
    if (active.rows.filter((x) => d.keyActive(x.key_id)).length >= 5) throw fail(409, "This app has 5 active MCP keys: revoke one you no longer use first");
    const pid = env === "test" ? await d.ensureTestTwin(k.project_id) : k.project_id;
    const payload = { integrator: k.app_name ?? integratorName(k.organization ?? "app"), env: env === "test" ? "sandbox" : "live", scopes: access === "full" ? d.allScopes : READ_SCOPES, ipAllowlist: [] };
    await d.validateKey(pid, payload);
    // The internal API key gives the assistant its app, data and scopes; its secret is never shown or kept.
    const out = await d.issueKey(pid, payload);
    // The MCP key: its own kind of key, only for the MCP server. Shown once; only its hash is kept.
    const mcpPrefix = "tana_mcp_" + randomBytes(6).toString("hex");
    const mcpKey = mcpPrefix + "." + randomBytes(24).toString("base64url");
    const ins = await pool.query(`INSERT INTO mcp_keys (key_request_id, developer_id, env, access, name, key_id, prefix, mcp_prefix, mcp_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [k.id, dev(req).id, env, access, name, out.result.keyId, out.result.prefix, mcpPrefix, createHash("sha256").update(mcpKey).digest("hex")]);
    await audit.write("developer:" + dev(req).email, "key.mcp_issued", "key:" + out.result.prefix, { app: k.app_name, env, access, name }, pid);
    if (env === "test") void syncTeam(k.developer_id);
    return { ...mcpJson(ins.rows[0], { [k.id]: k.app_name }), key: mcpKey, note: "Save this MCP key now: it is shown only once. It works only with the MCP server, not with the API." };
  }));
  app.post("/dev/api/mcp-keys/:id/revoke", { preHandler: devGuard }, run(200, async (req) => {
    const id = String(req.params.id ?? "");
    if (!/^\d{1,18}$/.test(id)) throw fail(404, "MCP key not found");
    const r = await pool.query(`UPDATE mcp_keys SET revoked_at = now() WHERE id = $1 AND developer_id = $2 AND revoked_at IS NULL RETURNING *`, [id, dev(req).id]);
    if (!r.rows.length) throw fail(404, "MCP key not found or already revoked");
    await d.revokeKey(r.rows[0].key_id);
    await audit.write("developer:" + dev(req).email, "key.mcp_revoked", "key:" + r.rows[0].prefix, { name: r.rows[0].name });
    return { revoked: true };
  }));

  // ------------------------------------------------------------------ "My product" pages inside Kaui (read only)
  // Kaui's server (kaui/controllers/team_controller.rb) calls /team/api/... with the shared secret, the Kaui username
  // (= the team's email) and the product chosen in Kaui. Answered only while the team has an active key for it.
  const teamGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers;
    const got = String(h["x-kaui-secret"] ?? ""), email = String(h["x-kaui-user"] ?? "").trim().toLowerCase(), tenant = String(h["x-kaui-tenant"] ?? "");
    const same = createHash("sha256").update(got).digest(), want = createHash("sha256").update(kauiSecret()).digest();
    if (!got || !timingSafeEqual(same, want)) return reply.code(401).send({ error: { code: "not_signed_in", message: "Open this page from Kaui" } });
    const r = await pool.query(`SELECT id, email, organization FROM developers WHERE email = $1 AND NOT disabled`, [email]);
    const pid = Object.keys(projects).find((id) => tenant && projects[id].kbTenantKey === tenant);
    if (!r.rows.length || !pid || !(await myProducts(r.rows[0].id)).some((p) => p.id === pid))
      return reply.code(403).send({ error: { code: "forbidden", message: "Your team has no active key for this product" } });
    (req as any).team = { pid, org: r.rows[0].organization, email, devId: r.rows[0].id };
  };
  const T = (req: any) => req.team as { pid: string; org: string; email: string; devId: string };
  const publicUrl = () => (process.env.PUBLIC_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "");
  app.get("/team/api/me", { preHandler: teamGuard }, run(200, async (req) => {
    const { pid, devId } = T(req);
    // "Getting started" for a new product: which of the first steps are done.
    const hook = await pool.query(`SELECT 1 FROM key_requests k JOIN integrators i ON i.project_id = $2 AND lower(i.name) = lower(k.app_name)
      WHERE k.developer_id = $1 AND ((k.project_id = $2 AND k.status = 'approved') OR k.test_project_id = $2) AND i.callback_url IS NOT NULL LIMIT 1`, [devId, pid]);
    const plans = (await d.plans.list(pid, true)).filter((p: any) => !p.retired).length;
    const buyers = (await d.listCustomers(pid)).length;
    const paid = await pool.query(`SELECT 1 FROM legal_invoices WHERE project_id = $1 AND kind = 'tax' LIMIT 1`, [pid]);
    return {
      product: projects[pid].name, projectId: pid, currency: projects[pid].currency, test: !!projects[pid].testOf, team: T(req).org, email: T(req).email,
      portalUrl: "/team/apps", docsUrl: publicUrl() + "/docs/",
      start: { webhook: !!hook.rowCount, plans: plans > 0, buyer: buyers > 0, paid: !!paid.rowCount },
    };
  }));
  app.get("/team/api/overview", { preHandler: teamGuard }, run(200, async (req) => d.reports.dashboard(T(req).pid)));
  app.get("/team/api/customers", { preHandler: teamGuard }, run(200, async (req) => ({ customers: await d.listCustomers(T(req).pid) })));
  app.get("/team/api/payments", { preHandler: teamGuard }, run(200, async (req) => ({ payments: await d.listPayments(T(req).pid) })));
  app.get("/team/api/plans", { preHandler: teamGuard }, run(200, async (req) => ({ plans: await d.plans.list(T(req).pid, true) })));
  app.get("/team/api/invoices", { preHandler: teamGuard }, run(200, async (req) => ({ invoices: (await d.invoices.list(T(req).pid)).map(toJson) })));
  app.get("/team/api/invoices/:id/pdf", { preHandler: teamGuard }, run(200, async (req, reply) => {
    if (!UUID.test(req.params.id)) throw fail(404, "Invoice not found");
    const inv = await d.invoices.get(T(req).pid, req.params.id);
    if (!inv) throw fail(404, "Invoice not found");
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `inline; filename="${inv.number}.pdf"`).send(await renderInvoicePdf(inv));
  }));

  // ------------------------------------------------------------------ operations for the team (its own apps only)
  /** The team's apps in this product: their integrators (webhooks) and API keys (API logs). */
  const teamScope = async (devId: string, pid: string): Promise<Scope> => {
    const r = await pool.query(`SELECT k.project_id, k.key_id, k.old_key_ids, k.test_key_id, k.test_old_key_ids, i.id AS integ FROM key_requests k
      LEFT JOIN integrators i ON i.project_id = $2 AND lower(i.name) = lower(k.app_name)
      WHERE k.developer_id = $1 AND ((k.project_id = $2 AND k.status = 'approved') OR k.test_project_id = $2)`, [devId, pid]);
    const ids = (x: any) => x.project_id === pid ? [x.key_id, ...(x.old_key_ids ?? [])] : [x.test_key_id, ...(x.test_old_key_ids ?? [])];
    const mcpIds = (await pool.query(`SELECT key_id FROM mcp_keys WHERE developer_id = $1`, [devId]).catch(() => ({ rows: [] as any[] }))).rows.map((x) => x.key_id);
    return { teamKeyIds: [...r.rows.flatMap(ids), ...mcpIds].filter(Boolean), teamIntegratorIds: r.rows.map((x) => x.integ).filter(Boolean), teamId: devId };
  };
  /**
   * The same product's OTHER data (the TEST copy when looking at live, live when looking at test): what needs looking at
   * there, so a page that looks empty can say "your failed webhooks are in your test data".
   */
  const otherData = async (devId: string, pid: string) => {
    const other = projects[pid]?.testOf ?? Object.keys(projects).find((id) => projects[id].testOf === pid);
    if (!other || !projects[other]) return null;
    const c = await d.ops.counts(other, await teamScope(devId, other));
    return { env: projects[other].testOf ? "test" : "live", product: projects[other].name, ...c };
  };
  const actor = (req: any) => "developer:" + T(req).email;
  app.get("/team/api/tasks", { preHandler: teamGuard }, run(200, async (req) => ({
    ...(await d.ops.tasks(T(req).pid, await teamScope(T(req).devId, T(req).pid), "team")), env: projects[T(req).pid].testOf ? "test" : "live",
    otherData: await otherData(T(req).devId, T(req).pid) })));
  app.post("/team/api/tasks", { preHandler: teamGuard }, run(201, async (req) => {
    const out = await d.ops.addTask(T(req).pid, "team", req.body?.text, T(req).email, T(req).devId);
    await audit.write(actor(req), "task.added", "task:" + out.id, undefined, T(req).pid);
    return out;
  }));
  app.post("/team/api/tasks/:id/done", { preHandler: teamGuard }, run(200, async (req) => {
    await d.ops.doneTask(T(req).pid, "team", req.params.id, T(req).email, T(req).devId);
    return { done: true };
  }));
  app.get("/team/api/jobs", { preHandler: teamGuard }, run(200, async (req) => {
    const scope = await teamScope(T(req).devId, T(req).pid);
    // The team's apps in this data, with their webhook URL (an app without one gets a "set it here" box on Jobs).
    const apps = (await pool.query(`SELECT id, name, callback_url FROM integrators WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY name`,
      [T(req).pid, scope.teamIntegratorIds ?? []])).rows.map((x) => ({ id: x.id, name: x.name, webhookUrl: x.callback_url, sandbox: !!d.sandbox?.isSandbox(x.callback_url) }));
    return { ...(await d.ops.jobs(T(req).pid, scope)), apps, env: projects[T(req).pid].testOf ? "test" : "live", otherData: await otherData(T(req).devId, T(req).pid) };
  }));
  // ---- Sandbox: Tana's own test webhook server for one of the team's apps (Jobs page)
  const sbxApp = async (req: any) => {
    const scope = await teamScope(T(req).devId, T(req).pid);
    const id = String(req.body?.appId ?? req.query?.appId ?? "");
    if (!d.sandbox || !(scope.teamIntegratorIds ?? []).includes(id)) throw fail(404, "App not found");
    return id;
  };
  app.get("/team/api/sandbox", { preHandler: teamGuard }, run(200, async (req) => {
    const id = await sbxApp(req);
    return { allowed: d.sandbox!.allowed(T(req).pid), env: projects[T(req).pid].testOf ? "test" : "live", ...((await d.sandbox!.state(id)) ?? { active: false }) };
  }));
  app.post("/team/api/sandbox/use", { preHandler: teamGuard, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, run(200, async (req) => {
    const id = await sbxApp(req);
    if (!d.sandbox!.allowed(T(req).pid)) throw fail(409, "The test receiver is for TEST data only, so real customers' webhooks never land in a test inbox. Switch to test data (My product > Switch to test data) and use it there.");
    const out = await d.sandbox!.use(T(req).pid, id);
    await audit.write(actor(req), "sandbox.used", "integrator:" + id, undefined, T(req).pid);
    return out;
  }));
  app.post("/team/api/sandbox/mode", { preHandler: teamGuard }, run(200, async (req) => {
    const id = await sbxApp(req);
    await d.sandbox!.setMode(id, String(req.body?.mode ?? ""));
    return d.sandbox!.state(id);
  }));
  app.post("/team/api/sandbox/clear", { preHandler: teamGuard }, run(200, async (req) => {
    const id = await sbxApp(req); await d.sandbox!.clear(id); return d.sandbox!.state(id);
  }));

  /** Jobs page: the team sets its app's webhook URL right there (its Kaui sign-in is enough, no API key needed). */
  app.post("/team/api/webhook-url", { preHandler: teamGuard, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, run(200, async (req) => {
    const { pid } = T(req);
    const scope = await teamScope(T(req).devId, pid);
    const id = String(req.body?.appId ?? "");
    if (!d.setWebhook || !(scope.teamIntegratorIds ?? []).includes(id)) throw fail(404, "App not found");
    const url = String(req.body?.url ?? "").trim();
    if (!/^https?:\/\/\S+$/.test(url)) throw fail(400, "Enter the full address of your server, e.g. https://your-product.insa.gov.et/billing/webhooks");
    if (process.env.ALLOW_INSECURE_WEBHOOKS !== "true") {
      try { await assertSafeUrl(url); } catch (e: any) { throw fail(400, "Webhook URL rejected: " + e.message + " (it must be https and reachable from the internet)"); }
    }
    const out = await d.setWebhook(pid, id, url);
    if (!out) throw fail(404, "App not found");
    await audit.write(actor(req), "integrator.webhook_set", "integrator:" + id, { url }, pid);
    return { url, signingSecret: out.signingSecret, note: "Saved. The waiting webhooks are being sent now." };
  }));
  // Retry: sends the webhook NOW and answers with the result (delivered / HTTP status / error / time), like Stripe's Resend.
  app.post("/team/api/webhooks/retry-all", { preHandler: teamGuard, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, run(200, async (req) => {
    const scope = await teamScope(T(req).devId, T(req).pid);
    const only = req.body?.appId ? String(req.body.appId) : undefined;
    if (only && !(scope.teamIntegratorIds ?? []).includes(only)) throw fail(404, "App not found");
    const out = await d.retryAll!(T(req).pid, actor(req), scope.teamIntegratorIds ?? [], only);
    await audit.write(actor(req), "delivery.replayed_all", "integrator:" + (only ?? "all"), out as any, T(req).pid);
    return out;
  }));
  app.post("/team/api/webhooks/:id/retry", { preHandler: teamGuard, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, run(200, async (req) => {
    if (!UUID.test(req.params.id)) throw fail(404, "Webhook not found");
    const out = await d.retryNow!(T(req).pid, req.params.id, actor(req), (await teamScope(T(req).devId, T(req).pid)).teamIntegratorIds ?? []);
    if (!out) throw fail(404, "Webhook not found or already delivered");
    await audit.write(actor(req), "delivery.replayed", "event:" + req.params.id, out as any, T(req).pid);
    return out;
  }));
  app.get("/team/api/webhooks/:id", { preHandler: teamGuard }, run(200, async (req) => {
    if (!UUID.test(req.params.id)) throw fail(404, "Webhook not found");
    const out = await d.webhookDetails!(T(req).pid, req.params.id, (await teamScope(T(req).devId, T(req).pid)).teamIntegratorIds ?? []);
    if (!out) throw fail(404, "Webhook not found");
    return out;
  }));
  app.get("/team/api/api-logs", { preHandler: teamGuard }, run(200, async (req) => ({
    ...(await d.ops.apiLogs(T(req).pid, await teamScope(T(req).devId, T(req).pid), { errors: req.query?.errors === "1", app: req.query?.app || undefined })),
    env: projects[T(req).pid].testOf ? "test" : "live", otherData: await otherData(T(req).devId, T(req).pid) })));
  app.get("/team/api/reports", { preHandler: teamGuard }, run(200, async (req) => req.query?.with === "env"
    ? { reports: REPORTS, env: projects[T(req).pid].testOf ? "test" : "live", product: projects[T(req).pid].name, otherData: await otherData(T(req).devId, T(req).pid) }
    : REPORTS));
  app.get("/team/api/reports/:kind", { preHandler: teamGuard }, run(200, async (req, reply) => {
    const kind = req.params.kind as ReportKind;
    if (!(kind in REPORTS)) throw fail(404, "Unknown report");
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const to = iso.test(req.query?.to ?? "") ? req.query.to : new Date().toISOString().slice(0, 10);
    const from = iso.test(req.query?.from ?? "") ? req.query.from : to.slice(0, 8) + "01";
    const pid = T(req).pid;
    const table = await d.reports.build(pid, kind, from, to);
    await audit.write(actor(req), "report.exported", "report:" + kind, { from, to, format: req.query?.format ?? "json" }, pid);
    const name = `${pid}-${kind}-${from}-to-${to}`;
    if (req.query?.format === "csv") return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="${name}.csv"`).send(d.reports.toCsv(table));
    if (req.query?.format === "pdf") return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `inline; filename="${name}.pdf"`).send(await d.reports.toPdf(table, projects[pid].name, from, to));
    return { ...table, from, to };
  }));

  // ------------------------------------------------------------------ the team's work happens in Kaui
  // Kaui shows the team's own product only, and only while INSA approved a live key for it that is still active.
  app.get("/dev/api/kaui", { preHandler: devGuard }, run(200, async (req) => ({
    url: kauiUrl(), username: dev(req).email, products: await myProducts(dev(req).id),
  })));

  // ------------------------------------------------------------------ admin side
  const staffGuard = (perm: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    let s: Session | undefined;
    try { s = await d.staffOf(req); } catch (e: any) { return reply.code(e.status ?? 403).send({ error: { code: "forbidden", message: e.message } }); }
    if (!s) return reply.code(401).send({ error: { code: "not_signed_in", message: "Sign in required" } });
    if (!can(s.role, perm)) return reply.code(403).send({ error: { code: "forbidden", message: "Your role does not allow this" } });
    (req as any).staff = s;
  };

  app.get("/admin/api/key-requests", { preHandler: staffGuard("view") }, run(200, async (req) => {
    const status = ["pending", "approved", "rejected"].includes(req.query?.status) ? req.query.status : null;
    const r = await pool.query(
      `SELECT k.*, d.email, d.name, d.organization FROM key_requests k JOIN developers d ON d.id = k.developer_id
       WHERE ($1::text IS NULL OR k.status = $1) ORDER BY (k.status = 'pending') DESC, k.created_at DESC LIMIT 200`, [status]);
    return { requests: r.rows.map((x) => ({ ...reqJson(x), developer: { email: x.email, name: x.name, organization: x.organization } })) };
  }));

  app.post("/admin/api/key-requests/:id/approve", { preHandler: staffGuard("keys.manage") }, run(200, async (req) => {
    const staff = (req as any).staff as Session;
    const r = await pool.query(`SELECT k.*, d.organization, d.email FROM key_requests k JOIN developers d ON d.id = k.developer_id WHERE k.id = $1`, [idOf(req)]);
    const k = r.rows[0];
    if (!k) throw fail(404, "Request not found");
    if (k.status !== "pending") throw fail(409, "This request was already decided");
    let pid = String(req.body?.projectId ?? k.project_id ?? "");
    const makeProduct = !pid && !!k.new_product;
    if (makeProduct && !can(staff.role, "products.manage")) throw fail(403, "Creating a product needs a super admin");
    if (!makeProduct && !Object.prototype.hasOwnProperty.call(projects, pid)) throw fail(400, "Choose the product this key is for (create it in Products first if it is new)");
    const scopes = Array.isArray(req.body?.scopes) && req.body.scopes.length ? req.body.scopes : d.allScopes;
    const payload = { integrator: k.app_name ?? integratorName(k.organization), env: k.env, scopes, ipAllowlist: [], callbackUrl: k.webhook_url ?? undefined };
    if (!makeProduct) await d.validateKey(pid, payload);
    // Claim the request first so two admins clicking at once cannot make two keys (or two products).
    const claim = await pool.query(`UPDATE key_requests SET status = 'approved', decided_by = $2, decided_at = now(), project_id = $3, note = $4
      WHERE id = $1 AND status = 'pending'`, [k.id, staff.username, pid || null, String(req.body?.note ?? "").slice(0, 300) || null]);
    if (!claim.rowCount) throw fail(409, "This request was already decided");
    let out;
    try {
      if (makeProduct) {
        pid = await d.createProduct(k.new_product as NewProduct, staff.username);
        // From here on the request points at the new product, also if the key step below fails and INSA retries.
        await pool.query(`UPDATE key_requests SET project_id = $2, product_name = $3 WHERE id = $1`, [k.id, pid, projects[pid].name]);
        await d.validateKey(pid, payload);
      }
      out = await d.issueKey(pid, payload);
    }
    catch (e) { await pool.query(`UPDATE key_requests SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = $1`, [k.id]); throw e; }
    await pool.query(`UPDATE key_requests SET key_id = $2, key_prefix = $3, key_secret_enc = $4, product_name = $5 WHERE id = $1`,
      [k.id, out.result.keyId, out.result.prefix, encrypt(out.secret), projects[pid].name]);
    await audit.write(staff.username, "key.request_approved", "key:" + out.result.prefix, { request: k.id, developer: k.email, env: k.env }, pid);
    void syncTeam(k.developer_id); // the team now sees this product in Kaui
    if (!k.test_key_id) await makeTestKey({ ...k, project_id: pid, status: "approved" }, k.email).catch((e) => app.log.warn("test key not made on approval: " + e.message));
    return { approved: true, keyPrefix: out.result.prefix, projectId: pid, productCreated: makeProduct };
  }));

  app.post("/admin/api/key-requests/:id/reject", { preHandler: staffGuard("keys.manage") }, run(200, async (req) => {
    const staff = (req as any).staff as Session;
    const note = String(req.body?.note ?? "").trim().slice(0, 300);
    if (note.length < 3) throw fail(400, "Tell the developer why (at least a few words)");
    const r = await pool.query(`UPDATE key_requests SET status = 'rejected', decided_by = $2, decided_at = now(), note = $3 WHERE id = $1 AND status = 'pending' RETURNING project_id, test_key_id, developer_id`,
      [idOf(req), staff.username, note]);
    if (!r.rowCount) throw fail(409, "Request not found or already decided");
    // A rejected app keeps no test key either (asking again gives a new one).
    if (r.rows[0].test_key_id) { await d.revokeKey(r.rows[0].test_key_id); void syncTeam(r.rows[0].developer_id); }
    await audit.write(staff.username, "key.request_rejected", "key_request:" + req.params.id, { note }, r.rows[0].project_id ?? undefined);
    return { rejected: true };
  }));

  return {
    /** A key was revoked: its team loses that product in Kaui. */
    keyRevoked: async (keyId: string) => {
      const r = await pool.query(`SELECT developer_id, key_id, old_key_ids, test_old_key_ids FROM key_requests WHERE key_id = $1 OR test_key_id = $1`, [keyId]);
      // INSA revoked the app's key: an old key of the same kind still in its roll-over time stops too.
      for (const x of r.rows) for (const old of (x.key_id === keyId ? x.old_key_ids : x.test_old_key_ids) ?? []) await d.revokeKey(old);
      for (const id of new Set(r.rows.map((x) => x.developer_id))) await syncTeam(id);
    },
    /** At startup: every team's Kaui access matches its active keys (expired keys, products added meanwhile). */
    syncAllTeams: async () => {
      const r = await pool.query(`SELECT DISTINCT developer_id FROM key_requests WHERE status = 'approved' AND env = 'live'`);
      for (const x of r.rows) await syncTeam(x.developer_id);
    },
  };
}
