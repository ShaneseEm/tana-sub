import { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { sign } from "./delivery";
import { decrypt } from "./crypto";

/**
 * SANDBOX WEBHOOK RECEIVER: a test webhook server inside Tana (like Svix Play or webhook.site), so a product team
 * can try webhooks, Jobs, Retry and the warnings without a server of its own.
 *
 *  - "Use Tana's test receiver" (Jobs page) gives the app the URL  <PUBLIC_URL>/sandbox/hooks/<token>.
 *  - The team chooses how it answers: accept (checks the signature, answers 200), fail (HTTP 500),
 *    slow (no answer for 15 s: Tana gives up after 10), offline (closes the connection).
 *  - Every webhook it gets is kept (last 200): time, event, signature correct or not, the answer it gave.
 *  - Only for TEST data (the product's test copy), so real customers' webhooks never land in a test inbox. A practice
 *    server (ALLOW_INSECURE_WEBHOOKS=true) also allows it for live data.
 * Tana delivers to it through its own local address (sandboxTarget), as a real HTTP call: real answers, real timeouts.
 */
export type Mode = "accept" | "fail" | "slow" | "offline";
export const MODES: Record<Mode, string> = { accept: "Accepts (HTTP 200)", fail: "Fails (HTTP 500)", slow: "No answer (timeout)", offline: "Offline (connection closed)" };
const PATH = "/sandbox/hooks/";

let localBase = "http://127.0.0.1:8000", publicBase = "";
/** Where Tana really sends a webhook: its own sandbox is reached through the local address. */
export function sandboxTarget(url: string): { url: string; local: boolean } {
  const i = url.indexOf(PATH);
  if (i < 0) return { url, local: false };
  const base = url.slice(0, i);
  if (base !== publicBase && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) return { url, local: false };
  return { url: localBase + url.slice(i), local: true };
}
export const isSandboxUrl = (url: string | null | undefined) => !!url && url.includes(PATH) && sandboxTarget(url).local;

export class SandboxReceiver {
  constructor(private pool: Pool, publicUrl: string, port: number) {
    publicBase = publicUrl.replace(/\/$/, "");
    localBase = `http://127.0.0.1:${port}`;
  }

  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS sandbox_inboxes (
      token text PRIMARY KEY, integrator_id uuid NOT NULL UNIQUE REFERENCES integrators(id), mode text NOT NULL DEFAULT 'accept',
      created_at timestamptz NOT NULL DEFAULT now())`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS sandbox_received (
      id bigserial PRIMARY KEY, token text NOT NULL REFERENCES sandbox_inboxes(token) ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now(),
      event_id text, type text, signature_ok boolean, answer text NOT NULL, body jsonb)`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS sandbox_received_token ON sandbox_received (token, id DESC)`);
  }

  url(token: string) { return `${publicBase}${PATH}${token}`; }

  /** Turns the sandbox on for an app (keeps its inbox and mode if it had one) and points its webhook URL there. */
  async use(integratorId: string) {
    const r = await this.pool.query(`INSERT INTO sandbox_inboxes (token, integrator_id) VALUES ($1, $2)
      ON CONFLICT (integrator_id) DO UPDATE SET integrator_id = EXCLUDED.integrator_id RETURNING token, mode`, ["sbx_" + randomBytes(18).toString("base64url"), integratorId]);
    return { token: r.rows[0].token as string, mode: r.rows[0].mode as Mode, url: this.url(r.rows[0].token) };
  }
  async setMode(integratorId: string, mode: string) {
    if (!(mode in MODES)) throw Object.assign(new Error("Mode must be accept, fail, slow or offline"), { status: 400 });
    const r = await this.pool.query(`UPDATE sandbox_inboxes SET mode = $2 WHERE integrator_id = $1`, [integratorId, mode]);
    if (!r.rowCount) throw Object.assign(new Error("This app is not using the test receiver"), { status: 404 });
  }
  async state(integratorId: string) {
    const r = await this.pool.query(`SELECT s.token, s.mode, i.callback_url FROM sandbox_inboxes s JOIN integrators i ON i.id = s.integrator_id WHERE s.integrator_id = $1`, [integratorId]);
    const x = r.rows[0];
    if (!x) return null;
    const got = await this.pool.query(`SELECT at, event_id, type, signature_ok, answer, body FROM sandbox_received WHERE token = $1 ORDER BY id DESC LIMIT 50`, [x.token]);
    return { url: this.url(x.token), active: x.callback_url === this.url(x.token), mode: x.mode as Mode, modes: MODES,
      received: got.rows.map((g) => ({ at: g.at, eventId: g.event_id, type: g.type, signatureOk: g.signature_ok, answer: g.answer, data: g.body?.data ?? null })) };
  }
  async clear(integratorId: string) {
    await this.pool.query(`DELETE FROM sandbox_received WHERE token IN (SELECT token FROM sandbox_inboxes WHERE integrator_id = $1)`, [integratorId]);
  }

  /** The receiver itself: answers like the mode says, checks the signature, keeps what it got. */
  register(app: FastifyInstance) {
    app.post<{ Params: { token: string } }>(PATH + ":token", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (req, reply) => {
      const tok = String(req.params.token);
      const r = /^sbx_[A-Za-z0-9_-]{10,40}$/.test(tok)
        ? await this.pool.query(`SELECT s.mode, i.webhook_secret FROM sandbox_inboxes s JOIN integrators i ON i.id = s.integrator_id WHERE s.token = $1`, [tok]) : { rows: [] as any[] };
      if (!r.rows[0]) return reply.code(404).send({ error: "no such test receiver" });
      const mode = r.rows[0].mode as Mode;
      const raw = typeof (req as any).rawBody === "string" ? (req as any).rawBody : JSON.stringify(req.body ?? {});
      const body: any = req.body ?? {};
      let sigOk: boolean | null = null;
      try {
        const ts = Number(req.headers["x-timestamp"]);
        const given = Buffer.from(String(req.headers["x-signature"] ?? "").replace(/^sha256=/, ""), "hex");
        const want = Buffer.from(sign(decrypt(r.rows[0].webhook_secret), ts, raw), "hex");
        sigOk = given.length === want.length && timingSafeEqual(given, want);
      } catch { sigOk = false; }
      const keep = (answer: string) => this.pool.query(`INSERT INTO sandbox_received (token, event_id, type, signature_ok, answer, body) VALUES ($1,$2,$3,$4,$5,$6)`,
        [tok, body.id ?? null, body.type ?? null, sigOk, answer, JSON.stringify(body)]).then(() => this.pool.query(
          `DELETE FROM sandbox_received WHERE token = $1 AND id < (SELECT min(id) FROM (SELECT id FROM sandbox_received WHERE token = $1 ORDER BY id DESC LIMIT 200) x)`, [tok])).catch(() => undefined);
      if (mode === "offline") { await keep("connection closed (offline)"); reply.hijack(); req.raw.socket.destroy(); return; }
      if (mode === "fail") { await keep("HTTP 500 (set to fail)"); return reply.code(500).send({ error: "test receiver set to fail" }); }
      if (mode === "slow") { await keep("no answer for 15 s (Tana waits 10)"); await new Promise((res) => setTimeout(res, 15_000)); return reply.code(200).send({ ok: true, late: true }); }
      if (!sigOk) { await keep("HTTP 401 (signature does not match)"); return reply.code(401).send({ error: "bad signature" }); }
      await keep("HTTP 200 (accepted)");
      return reply.code(200).send({ ok: true });
    });
  }
}
