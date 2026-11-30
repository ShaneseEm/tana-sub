import { Pool } from "pg";
import nodemailer from "nodemailer";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Notification contacts of a product team (like Stripe's or GitHub's notification settings).
 *
 *  - The team's sign-in email is always a contact (confirmed, cannot be removed; its choices can be changed).
 *  - The team can add up to MAX more addresses (e.g. its on-call mailbox). Each must click the confirmation link
 *    emailed to it before it gets anything, so nobody can sign someone else's inbox up.
 *  - Each contact chooses what it gets:   webhooks   webhook trouble in the team's LIVE apps (and "works again")
 *                                         incidents  Tana outages that affect teams (and "resolved")
 *  - Every email says why it was sent, links to My apps, and has a one-click unsubscribe link for that kind
 *    (plus the List-Unsubscribe header mail programs show as a button).
 *  - Every email sent is logged (team_notifications) and shown on My apps > Notifications.
 * Links are signed with NOTIFY_SECRET (default: DATA_KEY), so they cannot be guessed or changed.
 */
export type Kind = "webhooks" | "incidents" | "test" | "confirm";
export interface Contact { id: string; email: string; label: string | null; isAccount: boolean; webhooks: boolean; incidents: boolean; confirmed: boolean; createdAt: string }
type Mailer = (to: string, subject: string, text: string, headers: Record<string, string>) => Promise<void>;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;
const MAX = 10;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const KIND_TEXT: Record<string, string> = {
  webhooks: "webhook trouble in your live apps", incidents: "Tana outages",
};

const smtpMailer: Mailer = async (to, subject, text, headers) => {
  if (!process.env.SMTP_URL) throw new Error("no mail server set up (SMTP_URL)");
  await nodemailer.createTransport(process.env.SMTP_URL).sendMail({ from: process.env.ALERT_EMAIL_FROM ?? "tana@localhost", to, subject, text, headers });
};

export class TeamContacts {
  constructor(private pool: Pool, private publicUrl: string, private teamsUrl: string, private mail: Mailer = smtpMailer) {}

  private secret() { return process.env.NOTIFY_SECRET ?? process.env.DATA_KEY ?? "dev-notify-secret"; }
  private sign(...parts: string[]) { return createHmac("sha256", this.secret()).update(parts.join(":")).digest("base64url").slice(0, 32); }
  private signed(t: string, ...parts: string[]) {
    const a = Buffer.from(String(t)), b = Buffer.from(this.sign(...parts));
    return a.length === b.length && timingSafeEqual(a, b);
  }
  private link(path: string, id: string, kind: string) {
    return `${this.publicUrl}/notify/${path}?c=${id}&k=${kind}&t=${this.sign(path, id, kind)}`;
  }

  /** Every team account has its sign-in email as a contact. */
  private async ensureAccount(devId?: string) {
    await this.pool.query(`INSERT INTO team_contacts (developer_id, email, is_account, verified_at)
      SELECT d.id, d.email, true, now() FROM developers d WHERE ($1::uuid IS NULL OR d.id = $1)
        AND NOT EXISTS (SELECT 1 FROM team_contacts c WHERE c.developer_id = d.id AND c.email = d.email)
      ON CONFLICT (developer_id, email) DO NOTHING`, [devId ?? null]); // only missing ones: no id used up every minute
  }

  async list(devId: string) {
    await this.ensureAccount(devId);
    const c = await this.pool.query(`SELECT * FROM team_contacts WHERE developer_id = $1 ORDER BY is_account DESC, id`, [devId]);
    const h = await this.pool.query(`SELECT contact_email, kind, subject, sent, error, at FROM team_notifications WHERE developer_id = $1 ORDER BY id DESC LIMIT 20`, [devId]);
    return {
      contacts: c.rows.map((r): Contact => ({ id: String(r.id), email: r.email, label: r.label, isAccount: r.is_account, webhooks: r.webhooks, incidents: r.incidents,
        confirmed: !!r.verified_at, createdAt: r.created_at })),
      history: h.rows.map((r) => ({ to: r.contact_email, kind: r.kind, subject: r.subject, sent: r.sent, error: r.error, at: r.at })),
      mailReady: !!process.env.SMTP_URL, max: MAX,
    };
  }

  async add(devId: string, b: { email?: string; label?: string; webhooks?: boolean; incidents?: boolean }) {
    const email = String(b.email ?? "").trim().toLowerCase();
    if (!EMAIL.test(email)) throw fail(400, "Enter a valid email address");
    const label = String(b.label ?? "").trim().slice(0, 60) || null;
    await this.ensureAccount(devId);
    const n = await this.pool.query(`SELECT count(*)::int AS n FROM team_contacts WHERE developer_id = $1`, [devId]);
    if (n.rows[0].n >= MAX + 1) throw fail(409, `At most ${MAX} extra contacts. Remove one first.`);
    const r = await this.pool.query(`INSERT INTO team_contacts (developer_id, email, label, webhooks, incidents) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (developer_id, email) DO NOTHING RETURNING id`, [devId, email, label, b.webhooks !== false, b.incidents !== false]);
    if (!r.rowCount) throw fail(409, "This address is already on the list");
    await this.sendConfirm(devId, String(r.rows[0].id));
    return { id: String(r.rows[0].id) };
  }

  /** Emails the confirmation link (again). At most once a minute per contact. */
  async sendConfirm(devId: string, id: string) {
    const r = await this.pool.query(`UPDATE team_contacts SET verify_sent_at = now() WHERE developer_id = $1 AND id = $2 AND verified_at IS NULL
      AND (verify_sent_at IS NULL OR verify_sent_at < now() - interval '1 minute') RETURNING email`, [devId, this.idOk(id)]);
    if (!r.rowCount) throw fail(409, "Already confirmed, or a link was sent less than a minute ago");
    const org = await this.org(devId);
    await this.deliver(devId, id, r.rows[0].email, "confirm", `[Tana] Confirm notifications for ${org}`,
      `Hello,\n\nThe ${org} team on Tana added this address to get its notifications ` +
      `(webhook trouble in its apps, Tana outages).\n\nConfirm here:\n${this.link("confirm", id, "confirm")}\n\n` +
      `Not expecting this? Ignore this email: you will get nothing unless you confirm.`, false);
  }

  async update(devId: string, id: string, b: { webhooks?: boolean; incidents?: boolean; label?: string }) {
    const r = await this.pool.query(`UPDATE team_contacts SET webhooks = coalesce($3, webhooks), incidents = coalesce($4, incidents),
      label = CASE WHEN $5::text IS NULL THEN label ELSE nullif($5, '') END WHERE developer_id = $1 AND id = $2`,
      [devId, this.idOk(id), typeof b.webhooks === "boolean" ? b.webhooks : null, typeof b.incidents === "boolean" ? b.incidents : null,
        typeof b.label === "string" ? b.label.trim().slice(0, 60) : null]);
    if (!r.rowCount) throw fail(404, "Contact not found");
  }

  async remove(devId: string, id: string) {
    const r = await this.pool.query(`DELETE FROM team_contacts WHERE developer_id = $1 AND id = $2 AND NOT is_account`, [devId, this.idOk(id)]);
    if (!r.rowCount) throw fail(404, "Contact not found (your sign-in email cannot be removed: turn its emails off instead)");
  }

  async test(devId: string, id: string) {
    const r = await this.pool.query(`SELECT email, verified_at FROM team_contacts WHERE developer_id = $1 AND id = $2`, [devId, this.idOk(id)]);
    if (!r.rows[0]) throw fail(404, "Contact not found");
    if (!r.rows[0].verified_at) throw fail(409, "Confirm this address first (click the link in the email we sent)");
    const org = await this.org(devId);
    const ok = await this.deliver(devId, id, r.rows[0].email, "test", `[Tana] Test notification for ${org}`,
      `Hello,\n\nThis is a test from Tana. Notifications for the ${org} team reach this address.\n`, false);
    if (!ok.sent) throw fail(502, "Could not send: " + ok.error);
    return { sent: true };
  }

  /** Public links from the emails. */
  async confirm(id: string, kind: string, t: string) {
    if (kind !== "confirm" || !/^\d{1,18}$/.test(id) || !this.signed(t, "confirm", id, kind)) return null;
    const r = await this.pool.query(`UPDATE team_contacts SET verified_at = coalesce(verified_at, now()) WHERE id = $1 RETURNING email`, [id]);
    return r.rows[0]?.email ?? null;
  }
  async unsubscribe(id: string, kind: string, t: string) {
    if (!["webhooks", "incidents"].includes(kind) || !/^\d{1,18}$/.test(id) || !this.signed(t, "unsubscribe", id, kind)) return null;
    const r = await this.pool.query(`UPDATE team_contacts SET ${kind} = false WHERE id = $1 RETURNING email`, [id]);
    return r.rows[0] ? { email: r.rows[0].email as string, what: KIND_TEXT[kind] } : null;
  }
  checkLink(path: string, id: string, kind: string, t: string) { return /^\d{1,18}$/.test(id) && this.signed(t, path, id, kind); }

  /**
   * Sends one notification to the confirmed contacts of these teams that want this kind. Returns how many got it.
   * Each email is personal (its own unsubscribe link), so contacts never see each other's addresses.
   */
  async notify(devIds: string[], kind: "webhooks" | "incidents", subject: string, text: string) {
    if (!devIds.length) return 0;
    await this.ensureAccount();
    const r = await this.pool.query(`SELECT c.id, c.email, c.developer_id FROM team_contacts c JOIN developers d ON d.id = c.developer_id AND NOT d.disabled
      WHERE c.developer_id = ANY($1::uuid[]) AND c.verified_at IS NOT NULL AND c.${kind}`, [devIds]);
    let n = 0;
    for (const c of r.rows) if ((await this.deliver(c.developer_id, String(c.id), c.email, kind, subject, text, true)).sent) n++;
    return n;
  }

  private async deliver(devId: string, id: string, to: string, kind: Kind, subject: string, text: string, withFooter: boolean) {
    const unsub = kind === "webhooks" || kind === "incidents" ? this.link("unsubscribe", id, kind) : null;
    const body = text + (withFooter ? `\n\n--\nYou get this because ${to} is a notification contact of your team for ${KIND_TEXT[kind]}.\n` +
      `Manage contacts: ${this.teamsUrl}/team/apps (My apps > Notifications)\nStop these emails: ${unsub}\n` : "");
    let sent = false, error: string | null = null;
    try {
      await this.mail(to, subject, body, unsub ? { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {});
      sent = true;
    } catch (e: any) { error = String(e.message ?? e).slice(0, 300); }
    await this.pool.query(`INSERT INTO team_notifications (developer_id, contact_email, kind, subject, sent, error) VALUES ($1,$2,$3,$4,$5,$6)`,
      [devId, to, kind, subject, sent, error]).catch(() => undefined);
    return { sent, error };
  }

  private idOk(id: string) { if (!/^\d{1,18}$/.test(String(id))) throw fail(404, "Contact not found"); return id; }
  private async org(devId: string) { return (await this.pool.query(`SELECT organization FROM developers WHERE id = $1`, [devId])).rows[0]?.organization ?? "your"; }
}

/** The small pages the email links open (no sign-in: the link itself is signed). */
export function notifyPage(title: string, text: string, form?: { action: string; button: string }) {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;font:15px/1.5 system-ui,"Segoe UI",sans-serif;background:#f5f7fa;color:#101828}main{max-width:520px;margin:12vh auto;padding:0 16px}
.card{background:#fff;border:1px solid #e4e7ec;border-radius:10px;padding:22px}h1{font-size:19px;margin:0 0 8px}button{margin-top:12px;padding:9px 16px;border:0;border-radius:6px;background:#155eef;color:#fff;font:inherit;cursor:pointer}</style></head>
<body><main><div class="card"><h1>${esc(title)}</h1><p>${esc(text)}</p>${form ? `<form method="post" action="${esc(form.action)}"><button type="submit">${esc(form.button)}</button></form>` : ""}
<p style="color:#667085;font-size:13px;margin-top:16px">Tana</p></div></main></body></html>`;
}
