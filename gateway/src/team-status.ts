import { Pool } from "pg";
import { ProjectCfg } from "./kb";
import { TeamContacts } from "./team-contacts";

/**
 * What a PRODUCT TEAM sees of the monitoring (health.ts is the INSA side):
 *
 *  - system   a platform part that is down (an open health alert, so after two failed minutes in a row), told in
 *             plain words: no internal details. Shown as a bar on every page of the teams' Kaui site and on My apps.
 *  - apps     each of the team's OWN apps (live and test) whose webhooks have trouble: not delivered (gave up),
 *             failing and being retried, or waiting because the app has no webhook URL.
 *  - email    to the team's notification contacts (team-contacts.ts: sign-in email + confirmed extra addresses,
 *             each choosing what it gets):
 *               webhooks   a LIVE app's webhook trouble lasting over an hour (TEAM_NOTICE_AFTER_MIN, default 60),
 *                          once, then "works again". Test apps are only shown, never emailed.
 *               incidents  a Tana outage teams feel (the list above), once, then "resolved"; to every team
 *                          with a live app.
 *             Runs after each health round (one gateway server); state in ops_heartbeats "team_notices".
 */
export interface SystemNotice { part: string; message: string; since: string | null }
export interface AppNotice {
  integratorId: string; app: string; productId: string; product: string; test: boolean;
  failed: number; retrying: number; waitingUrl: number; since: string | null; lastError: string | null; message: string;
}

/** Only parts a team feels, in the team's words. (Backups, disk, the INSA site: INSA's business.) */
const TEAM_MESSAGES: Record<string, string> = {
  database: "Tana is having a problem: API calls, sign-ins and webhooks may fail.",
  killbill: "The billing engine is having a problem: new subscriptions, invoices and payments may fail.",
  payments: "Payment confirmations from the payment provider are delayed. Payments are confirmed as soon as the provider answers.",
  webhooks: "Tana is not sending webhooks right now (for every product). Nothing is lost: they are sent as soon as this is fixed.",
};


export class TeamStatus {
  constructor(private pool: Pool, private projects: Record<string, ProjectCfg>,
    private openProblems: () => Promise<string[]>,
    private log: { warn: (o: any, m?: string) => void }, private contacts: TeamContacts) {}

  async system(): Promise<SystemNotice[]> {
    const parts = (await this.openProblems()).filter((p) => TEAM_MESSAGES[p]);
    if (!parts.length) return [];
    const since = new Map((await this.pool.query(`SELECT kind, min(created_at) AS at FROM alerts WHERE project_id IS NULL AND resolved_at IS NULL
      AND kind = ANY($1) GROUP BY kind`, [parts.map((p) => "system_" + p)]).catch(() => ({ rows: [] as any[] }))).rows.map((r) => [r.kind, r.at]));
    return parts.map((p) => ({ part: p, message: TEAM_MESSAGES[p], since: since.get("system_" + p) ?? null }));
  }

  /** Webhook trouble per app; devId limits it to that team's apps (live and test). */
  async apps(devId?: string): Promise<(AppNotice & { devs: string[] })[]> {
    const r = await this.pool.query(`
      WITH owned AS (
        SELECT DISTINCT i.id, i.name, i.project_id, i.callback_url IS NULL AS no_url, (i.project_id = k.test_project_id) AS test, d.id AS dev
        FROM key_requests k JOIN developers d ON d.id = k.developer_id AND NOT d.disabled
        JOIN integrators i ON lower(i.name) = lower(k.app_name)
          AND ((i.project_id = k.project_id AND k.status = 'approved') OR i.project_id = k.test_project_id)
        WHERE k.env = 'live' AND ($1::uuid IS NULL OR k.developer_id = $1))
      SELECT o.id, o.name, o.project_id, o.test, array_agg(DISTINCT o.dev) AS devs,
        count(DISTINCT e.seq) FILTER (WHERE e.status = 'failed')::int AS failed,
        count(DISTINCT e.seq) FILTER (WHERE e.status = 'pending' AND e.attempts > 0 AND NOT o.no_url)::int AS retrying,
        count(DISTINCT e.seq) FILTER (WHERE e.status = 'pending' AND o.no_url)::int AS waiting_url,
        min(e.created_at) AS since,
        (array_agg(e.last_error ORDER BY e.seq DESC) FILTER (WHERE e.last_error IS NOT NULL))[1] AS last_error
      FROM owned o JOIN events e ON e.integrator_id = o.id AND (
        (e.status = 'failed' AND e.created_at > now() - interval '7 days') OR (e.status = 'pending' AND (e.attempts > 0 OR o.no_url)))
      GROUP BY o.id, o.name, o.project_id, o.test ORDER BY min(e.created_at)`, [devId ?? null]);
    return r.rows.map((x) => {
      const p = this.projects[x.project_id];
      const bits = [
        x.failed ? `${x.failed} webhook(s) were not delivered (Tana gave up)` : "",
        x.retrying ? `${x.retrying} webhook(s) are failing and being retried` : "",
        x.waiting_url ? `${x.waiting_url} event(s) are waiting because the app has no webhook URL` : "",
      ].filter(Boolean);
      return { integratorId: x.id, app: x.name, productId: x.project_id, product: p?.name ?? x.project_id, test: x.test,
        failed: x.failed, retrying: x.retrying, waitingUrl: x.waiting_url, since: x.since, lastError: x.last_error, devs: x.devs,
        message: bits.join("; ") + "." };
    });
  }

  /** For the team's pages (no emails in the answer). */
  async forDeveloper(devId: string) {
    const [system, apps] = await Promise.all([this.system(), this.apps(devId)]);
    return { system, apps: apps.map(({ devs, ...a }) => a) };
  }

  /**
   * After each health round: emails the teams' contacts about (1) LIVE app webhook trouble lasting over an hour, then
   * "works again"; (2) Tana outages, then "resolved". One email per problem, never one per webhook.
   */
  async notify(stateName = "team_notices") {
    const afterMs = Number(process.env.TEAM_NOTICE_AFTER_MIN ?? 60) * 60_000;
    const st = await this.pool.query(`SELECT detail FROM ops_heartbeats WHERE name = $1`, [stateName]);
    const open: Record<string, { app: string; product: string; devs: string[]; at: string; emailed: boolean }> = st.rows[0]?.detail?.open ?? {};
    const incidents: Record<string, { at: string; message: string }> = st.rows[0]?.detail?.incidents ?? {};

    // (1) webhook trouble per live app
    const now = (await this.apps()).filter((a) => !a.test);
    const seen = new Set<string>();
    for (const a of now) {
      seen.add(a.integratorId);
      // Already emailed for this trouble: wait for "works again". Not emailed yet (nobody reachable, or sending failed): try again.
      if (open[a.integratorId]?.emailed || !a.since || Date.now() - new Date(a.since).getTime() < afterMs) continue;
      const text = `Hello ${a.product} team,

Your app "${a.app}" (${a.product}, live) has webhook trouble since ${new Date(a.since).toUTCString()}:
${a.message}
` +
        (a.lastError ? `Last answer from your endpoint: ${a.lastError}
` : "") +
        `
Your backend is not hearing about some payments, renewals or cancellations, so customers may not get (or keep) the access they paid for.
` +
        `What to do: check that your webhook URL answers HTTP 2xx, then press "Send again" in Kaui > Developer tools > Webhook log (or My product > Tasks).
` +
        `Nothing is lost: waiting webhooks are kept and sent when your endpoint works.

You get one more email when it works again.

Tana`;
      const n = await this.contacts.notify(a.devs, "webhooks", `[Tana] Webhooks for ${a.app} are failing`, text);
      open[a.integratorId] = { app: a.app, product: a.product, devs: a.devs, at: open[a.integratorId]?.at ?? new Date().toISOString(), emailed: n > 0 };
    }
    for (const [id, o] of Object.entries(open)) {
      if (seen.has(id)) continue;
      if (o.emailed) await this.contacts.notify(o.devs ?? [], "webhooks", `[Tana] Webhooks for ${o.app} work again`,
        `Hello ${o.product} team,

Webhooks for your app "${o.app}" (${o.product}, live) are delivered again. Nothing more to do.

Tana`);
      delete open[id];
    }

    // (2) Tana outages, to every team with a live app
    const sys = await this.system();
    const teams = async () => (await this.pool.query(`SELECT DISTINCT developer_id FROM key_requests WHERE env = 'live' AND status = 'approved'`)).rows.map((r) => r.developer_id as string);
    for (const x of sys) {
      if (incidents[x.part]) continue;
      incidents[x.part] = { at: x.since ?? new Date().toISOString(), message: x.message };
      await this.contacts.notify(await teams(), "incidents", `[Tana] Incident: ${x.message.split(":")[0]}`,
        `Hello,

${x.message}
Started: ${new Date(incidents[x.part].at).toUTCString()}

Our team has been told and is working on it. ` +
        `You get one more email when it is resolved. Kaui (teams site) shows a red bar while it lasts.

Tana`);
    }
    for (const [part, x] of Object.entries(incidents)) {
      if (sys.some((s) => s.part === part)) continue;
      const mins = Math.max(1, Math.round((Date.now() - new Date(x.at).getTime()) / 60000));
      await this.contacts.notify(await teams(), "incidents", `[Tana] Resolved: ${x.message.split(":")[0]}`,
        `Hello,

Resolved: ${x.message}
It lasted about ${mins} minute(s). Everything works again.
` +
        `Webhooks that waited during the problem are being sent now; nothing is lost.

Tana`);
      delete incidents[part];
    }

    await this.pool.query(`INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ($2, now(), true, $1)
      ON CONFLICT (name) DO UPDATE SET at = now(), detail = EXCLUDED.detail`, [JSON.stringify({ open, incidents }), stateName]);
    return { open, incidents };
  }
}
