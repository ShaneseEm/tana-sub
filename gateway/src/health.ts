import { Pool } from "pg";
import nodemailer from "nodemailer";

/**
 * System health (monitoring and alerts).
 *
 * Checks, every minute, by ONE gateway server (a Postgres advisory lock picks it):
 *   database      the platform database answers
 *   killbill      Kill Bill answers and accepts the admin password
 *   kaui_admin    the INSA Kaui site answers              kaui_teams   the product teams' Kaui site answers
 *   webhooks      webhook queue: events waiting too long, too many failed in the last hour
 *   payments      payments the provider has not confirmed after 24 hours
 *   kaui_sync     setting up a team's Kaui sign-in or products failed (kaui.ts fills in Kaui's own forms)
 *   backup        last nightly backup (scripts/backup.sh reports here): missing, failed or older than 26 hours
 *   restore_test  last restore test (scripts/restore-test.sh): failed or older than 8 days
 *   disk          free disk space reported by the backup script: under 10 %
 * A check that fails twice in a row raises an alert (Kaui > INSA > Tasks, and an email to ALERT_EMAIL_TO when
 * SMTP_URL is set); when it is fine again the alert closes and a "back to normal" email goes out.
 *
 * The gateway cannot report itself being down: INSA's monitoring tool polls GET /health/ready (503 when a check fails).
 */
export type Level = "ok" | "warn" | "fail" | "off";
export interface RoundState { fails: Record<string, number>; alerted: string[] }
export interface Check { name: string; label: string; level: Level; detail: string; ms?: number }
export interface HealthDeps {
  pool: Pool; kbUrl: string; kbUser: string; kbPassword: string;
  kauiAdminUrl?: string; kauiTeamsUrl?: string;
  raiseAlert: (kind: string, message: string) => Promise<void>;
  resolveAlert: (kind: string) => Promise<void>;
  log: { warn: (o: any, m?: string) => void; error: (o: any, m?: string) => void; info: (o: any, m?: string) => void };
  /** Backups and restore tests are expected (production): without them the checks only show "not set up yet". */
  expectBackups: boolean;
  /** Runs after each round (team-status.ts: emails product teams about their own webhooks). */
  afterRound?: () => Promise<unknown>;
}

const LABELS: Record<string, string> = {
  database: "Platform database", killbill: "Kill Bill (billing engine)", kaui_admin: "Kaui: admin site", kaui_teams: "Kaui: product teams' site",
  webhooks: "Webhook queue", payments: "Payment confirmations", kaui_sync: "Team sign-ins in Kaui", backup: "Nightly backup",
  restore_test: "Restore test", disk: "Disk space",
};
/** Checks whose failure makes /health/ready answer 503 (the system cannot do its job). */
const CRITICAL = new Set(["database", "killbill", "kaui_admin", "kaui_teams"]);

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> { const s = Date.now(); const v = await fn(); return [v, Date.now() - s]; }
const ago = (d: Date | string) => { const m = Math.round((Date.now() - new Date(d).getTime()) / 60000); return m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

export class HealthService {
  private last: Check[] = [];
  private lastAt?: Date;
  private timer?: NodeJS.Timeout;
  constructor(private d: HealthDeps) {}

  async init() {
    await this.d.pool.query(`CREATE TABLE IF NOT EXISTS ops_heartbeats (
      name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), ok boolean NOT NULL, detail jsonb NOT NULL DEFAULT '{}')`);
    await this.d.pool.query(`ALTER TABLE alerts ALTER COLUMN project_id DROP NOT NULL`); // system alerts belong to no product
  }

  /** Something the gateway itself notices (e.g. a Kaui team sync) records how it went. */
  async beat(name: string, ok: boolean, detail: Record<string, unknown> = {}) {
    await this.d.pool.query(`INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ($1, now(), $2, $3)
      ON CONFLICT (name) DO UPDATE SET at = now(), ok = $2, detail = $3`, [name, ok, JSON.stringify(detail)]).catch(() => undefined);
  }

  async runChecks(): Promise<Check[]> {
    const out: Check[] = [];
    const add = (name: string, level: Level, detail: string, ms?: number) => out.push({ name, label: LABELS[name] ?? name, level, detail, ms });
    const { pool } = this.d;

    let dbOk = false;
    try { const [, ms] = await timed(() => pool.query("SELECT 1")); dbOk = true; add("database", ms > 2000 ? "warn" : "ok", ms > 2000 ? `slow: ${ms} ms` : "answers", ms); }
    catch (e: any) { add("database", "fail", "not reachable: " + e.message); }

    try {
      const [st, ms] = await timed(() => fetch(this.d.kbUrl.replace(/\/$/, "") + "/1.0/kb/security/permissions", {
        headers: { Authorization: "Basic " + Buffer.from(`${this.d.kbUser}:${this.d.kbPassword}`).toString("base64") }, signal: AbortSignal.timeout(10_000) }).then((r) => r.status));
      add("killbill", st === 200 ? (ms > 5000 ? "warn" : "ok") : "fail", st === 200 ? (ms > 5000 ? `slow: ${ms} ms` : "answers") : st === 401 ? "refuses the admin password (KB_ADMIN_PASSWORD)" : `HTTP ${st}`, ms);
    } catch (e: any) { add("killbill", "fail", "not reachable (" + (e.name === "TimeoutError" ? "no answer in 10 s" : e.message) + ")"); }

    for (const [name, url] of [["kaui_admin", this.d.kauiAdminUrl], ["kaui_teams", this.d.kauiTeamsUrl]] as const) {
      if (!url) { add(name, "off", "not configured"); continue; }
      try {
        const [st, ms] = await timed(() => fetch(url.replace(/\/$/, "") + "/users/sign_in", { redirect: "manual", signal: AbortSignal.timeout(10_000) }).then((r) => r.status));
        add(name, st === 200 ? "ok" : "fail", st === 200 ? "sign-in page answers" : `HTTP ${st}`, ms);
      } catch (e: any) { add(name, "fail", "not reachable (" + (e.name === "TimeoutError" ? "no answer in 10 s" : e.message) + ")"); }
    }

    if (dbOk) {
      try {
        // Two different things:
        //  - stuck: webhooks DUE for a try that Tana has not tried for 10+ minutes. That is Tana's own
        //    sending being stopped (worker down): a real outage, every product is affected (teams are told).
        //  - failing: webhooks a product team's OWN server refuses or does not answer. That is the team's problem: the
        //    team gets its own warning (team-status.ts); here only a note for INSA, never an outage.
        const w = (await pool.query(`SELECT
            count(*) FILTER (WHERE e.status = 'pending' AND e.mode = 'webhook' AND e.next_attempt_at < now() - interval '10 minutes')::int AS stuck,
            min(e.next_attempt_at) FILTER (WHERE e.status = 'pending' AND e.mode = 'webhook' AND e.next_attempt_at < now() - interval '10 minutes') AS stuck_since,
            count(*) FILTER (WHERE e.status = 'failed' AND e.created_at > now() - interval '1 hour')::int AS failed1h,
            count(DISTINCT e.integrator_id) FILTER (WHERE e.status = 'failed' AND e.created_at > now() - interval '1 hour')::int AS apps
          FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE i.callback_url IS NOT NULL`)).rows[0];
        if (w.stuck > 0) add("webhooks", w.stuck > 20 ? "fail" : "warn", `Tana is not sending: ${w.stuck} webhook(s) due since ${ago(w.stuck_since)} were not tried (is the gateway's delivery worker running?)`);
        else if (w.failed1h > 0) add("webhooks", "warn", `sending works; ${w.failed1h} webhook(s) to ${w.apps} app(s) failed in the last hour because THEIR server refused or did not answer (each team is warned; see Jobs)`);
        else add("webhooks", "ok", "sending works, nothing stuck");
      } catch (e: any) { add("webhooks", "fail", "the check itself failed: " + e.message); }
      try {
        const p = (await pool.query(`SELECT count(*)::int AS n FROM checkouts WHERE status = 'pending' AND created_at < now() - interval '24 hours'`)).rows[0];
        add("payments", p.n > 20 ? "fail" : p.n > 0 ? "warn" : "ok", p.n ? `${p.n} payment(s) not confirmed by the provider after 24 h (Operations > Jobs)` : "nothing stuck");
      } catch (e: any) { add("payments", "fail", "the check itself failed: " + e.message); }

      const beats = new Map((await pool.query(`SELECT name, at, ok, detail FROM ops_heartbeats`).catch(() => ({ rows: [] as any[] }))).rows.map((r) => [r.name, r]));
      const ks = beats.get("kaui_sync");
      add("kaui_sync", !ks || ks.ok ? "ok" : "fail", !ks ? "no team set up yet" : ks.ok ? "last set-up worked (" + ago(ks.at) + ")"
        : `last set-up FAILED ${ago(ks.at)}: ${ks.detail?.error ?? "?"} (teams may not be able to sign in; check Kaui after an upgrade)`);
      const b = beats.get("backup"), rt = beats.get("restore_test"), disk = beats.get("disk");
      const hours = (x: any) => (Date.now() - new Date(x.at).getTime()) / 3600_000;
      if (!b) add("backup", this.d.expectBackups ? "fail" : "off", "no backup has run yet (scripts/backup.sh, nightly)");
      else add("backup", !b.ok ? "fail" : hours(b) > 26 ? "fail" : "ok", !b.ok ? `last backup FAILED ${ago(b.at)}: ${b.detail?.error ?? ""}` : hours(b) > 26 ? `last backup ${ago(b.at)}: more than a day` : `${ago(b.at)}, ${b.detail?.size ?? "?"}`);
      if (!rt) add("restore_test", this.d.expectBackups ? "warn" : "off", "no restore test has run yet (scripts/restore-test.sh, weekly)");
      else add("restore_test", !rt.ok ? "fail" : hours(rt) > 8 * 24 ? "warn" : "ok", !rt.ok ? `last restore test FAILED ${ago(rt.at)}` : `${ago(rt.at)}, all tables matched`);
      if (!disk) add("disk", "off", "reported by the nightly backup");
      else {
        // Both disks count: the backup disk and the server's own disk (the databases). Unknown values are not guessed.
        const pct = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 100 ? v : null);
        const bk = pct(disk.detail?.freePct), root = pct(disk.detail?.rootFreePct);
        const known = [bk, root].filter((v): v is number => v !== null);
        const low = known.length ? Math.min(...known) : null;
        const text = [bk !== null ? `${bk}% free on the backup disk` : "backup disk: unknown", root !== null ? `${root}% on the server's disk` : "server's disk: unknown"].join(", ");
        add("disk", low === null ? "warn" : low < 10 ? "fail" : low < 20 ? "warn" : "ok", `${text} (${ago(disk.at)})`);
      }
    } else for (const n of ["webhooks", "payments", "kaui_sync", "backup", "restore_test", "disk"]) add(n, "off", "database not reachable");

    this.last = out; this.lastAt = new Date();
    return out;
  }

  /** Last results (the Health page; /health/ready runs fresh ones). */
  snapshot() { return { at: this.lastAt ?? null, checks: this.last }; }
  /** Checks with an open alert now (failed two rounds in a row and not fine since): what teams are told about. */
  async openProblems() { return (await this.loadState()).alerted; }
  static ready(checks: Check[]) { return checks.every((c) => !CRITICAL.has(c.name) || c.level !== "fail"); }

  /**
   * Round state, shared by all gateway servers (kept in ops_heartbeats "health_round"): failures in a row per check
   * and which checks have an open alert. In memory only while the database is down.
   */
  private memState: RoundState = { fails: {}, alerted: [] };
  protected async loadState(): Promise<RoundState> {
    try {
      const r = await this.d.pool.query(`SELECT detail FROM ops_heartbeats WHERE name = 'health_round'`);
      return r.rows[0]?.detail?.fails ? r.rows[0].detail : this.memState;
    } catch { return this.memState; }
  }
  protected async saveState(st: RoundState) {
    this.memState = st;
    await this.beat("health_round", true, st as any);
  }

  /** One round: checks, then alerts on a second failure in a row and "back to normal" when it is fine again. */
  async tick() {
    const checks = await this.runChecks();
    const st = await this.loadState();
    const alerted = new Set(st.alerted);
    for (const c of checks) {
      const kind = "system_" + c.name;
      if (c.level === "fail") {
        const n = (st.fails[c.name] ?? 0) + 1;
        st.fails[c.name] = n;
        if (n >= 2 && !alerted.has(c.name)) {
          alerted.add(c.name);
          await this.alert(kind, `${c.label}: ${c.detail}`, `PROBLEM: ${c.label}`);
        }
      } else {
        st.fails[c.name] = 0;
        if (alerted.has(c.name)) {
          alerted.delete(c.name);
          await this.d.resolveAlert(kind).catch(() => undefined);
          await this.email(`OK again: ${c.label}`, `${c.label} is fine again: ${c.detail}`);
        }
      }
    }
    await this.saveState({ fails: st.fails, alerted: [...alerted] });
    if (this.d.afterRound) await this.d.afterRound().catch((e) => this.d.log.warn(e, "after-round job failed"));
    return checks;
  }

  protected async alert(kind: string, message: string, subject: string) {
    this.d.log.error({ kind }, message);
    try { await this.d.raiseAlert(kind, message); } // stored (Kaui > INSA > Tasks) and emailed
    catch { await this.email(subject, message + "\n\n(The platform database could not store this alert.)"); }
  }
  protected async email(subject: string, text: string) {
    if (!process.env.SMTP_URL || !process.env.ALERT_EMAIL_TO) return;
    await nodemailer.createTransport(process.env.SMTP_URL).sendMail({ from: process.env.ALERT_EMAIL_FROM ?? "tana@localhost", to: process.env.ALERT_EMAIL_TO,
      subject: `[Tana] ${subject}`, text }).catch((e) => this.d.log.warn(e, "could not email the health alert"));
  }

  /** Every minute; with several gateway servers only the one holding the lock checks (others skip that minute). */
  start(everyMs = 60_000) {
    const round = async () => {
      let c;
      try { c = await this.d.pool.connect(); } catch { await this.tick().catch(() => undefined); return; } // database down: still check and email
      try {
        const got = (await c.query(`SELECT pg_try_advisory_lock(hashtext('birtu-bill-health')) AS ok`)).rows[0].ok;
        if (!got) return;
        // Another server already did this minute's round: skip (each round counts once, whoever runs it).
        const recent = await c.query(`SELECT 1 FROM ops_heartbeats WHERE name = 'health_round' AND at > now() - interval '50 seconds'`);
        if (recent.rowCount) { await c.query(`SELECT pg_advisory_unlock(hashtext('birtu-bill-health'))`); return; }
        try { await this.tick(); } finally { await c.query(`SELECT pg_advisory_unlock(hashtext('birtu-bill-health'))`).catch(() => undefined); }
      } catch (e) { this.d.log.warn(e, "health round failed"); }
      finally { c.release(); }
    };
    setTimeout(round, 15_000).unref();
    this.timer = setInterval(round, everyMs); this.timer.unref();
  }
}
