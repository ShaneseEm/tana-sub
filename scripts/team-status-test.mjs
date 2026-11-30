// What product teams see of the monitoring (gateway team-status.ts), against the running gateway (GW_URL, default
// http://127.0.0.1:8000): their own apps' webhook trouble (and not other teams'), a Tana problem in plain words,
// and the email to the team after an hour (with a fake mailer, so no SMTP is needed).
//   node scripts/team-status-test.mjs
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qaProduct } from "./qa-product.mjs";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 400))); if (!c) failed++; };
const http = async (method, path, { body, token } = {}) => {
  const r = await fetch(GW + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const sql = (q) => execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8", cwd: root }).trim();
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36);
// A normal product (internal ones such as insa-demo have no test copy).
const pid = await qaProduct(GW, staffTok); // its own product: never a real product's data

async function team(tag) {
  const email = `status-${tag}-${run}@example.et`;
  const tok = (await http("POST", "/dev/api/signup", { body: { email, name: "Status Tester", organization: "Status team " + tag, password: "Status-tester-pw-1" } })).data.token;
  const app = await http("POST", "/dev/api/apps", { token: tok, body: { name: `Status ${tag} ${run}`, projectId: pid, purpose: "Testing what a team sees when its webhooks fail" } });
  await http("POST", `/admin/api/key-requests/${app.data.id}/approve`, { token: staffTok, body: {} });
  const key = (await http("POST", `/dev/api/key-requests/${app.data.id}/reveal`, { token: tok })).data.key;
  await fetch(GW + "/v1/me", { headers: { "X-API-Key": key } }); // makes the app's integrator
  const integ = sql(`SELECT id FROM integrators WHERE project_id = '${pid}' AND name = 'Status ${tag} ${run}'`);
  return { tok, email, integ, app: `Status ${tag} ${run}`, id: app.data.id };
}
const status = async (t) => (await http("GET", "/dev/api/status", { token: t.tok })).data;

const a = await team("a"), b = await team("b");
ok(/^[0-9a-f-]{36}$/.test(a.integ) && /^[0-9a-f-]{36}$/.test(b.integ), "two teams with an approved app each");
ok((await http("GET", "/dev/api/status")).status === 401, "the status needs the team's sign-in");
let s = await status(a);
ok(Array.isArray(s.system) && !(s.apps ?? []).length, "nothing shown while the team's webhooks work", s);

// Team A's backend is failing: one webhook given up on, one being retried (since 2 hours).
const ins = (st, att, ago) => sql(`INSERT INTO events (project_id, integrator_id, type, payload, dedupe_key, mode, status, attempts, last_status, last_error, created_at)
  VALUES ('${pid}', '${a.integ}', 'subscription.renewed', '{}', 'status-test-${run}-${st}', 'webhook', '${st}', ${att}, 502, 'HTTP 502 from your endpoint', now() - interval '${ago}')`);
sql(`UPDATE integrators SET callback_url = 'https://team-a.example.invalid/hooks' WHERE id = '${a.integ}'`); // has a URL, its endpoint fails
ins("failed", 8, "3 hours"); ins("pending", 3, "2 hours");
s = await status(a);
const mine = (s.apps ?? []).find((x) => x.app === a.app);
ok(mine && mine.failed === 1 && mine.retrying === 1 && !mine.test, "team A sees its own app: 1 not delivered, 1 being retried", s.apps);
ok(/HTTP 502/.test(mine?.lastError ?? "") && /not delivered/.test(mine?.message ?? ""), "with the endpoint's last answer and a plain message", mine);
ok(!("emails" in (mine ?? {})), "no email addresses in the answer");
ok(!((await status(b)).apps ?? []).some((x) => x.app === a.app), "team B does NOT see team A's apps");

// Team B has no webhook URL yet: its events wait (told as "waiting", not as failing).
sql(`INSERT INTO events (project_id, integrator_id, type, payload, dedupe_key, mode, status, attempts, created_at) VALUES ('${pid}', '${b.integ}', 'x', '{}', 'status-test-${run}-b', 'webhook', 'pending', 1, now() - interval '10 minutes')`);
const bApp = ((await status(b)).apps ?? []).find((x) => x.app === b.app);
ok(bApp && bApp.waitingUrl === 1 && bApp.retrying === 0 && /no webhook URL/.test(bApp.message), "an app without a webhook URL: events shown as waiting for the URL", bApp);

// A Tana problem (an open health alert), in the team's words; INSA-only parts are not shown.
const round = sql(`SELECT detail FROM ops_heartbeats WHERE name = 'health_round'`) || '{"fails":{},"alerted":[]}';
const st = JSON.parse(round);
sql(`UPDATE ops_heartbeats SET detail = '${JSON.stringify({ ...st, alerted: ["killbill", "backup"] })}' WHERE name = 'health_round'`);
s = await status(b);
ok(s.system?.length === 1 && s.system[0].part === "killbill" && /billing engine/.test(s.system[0].message), "a Kill Bill outage is told to every team, in plain words", s.system);
ok(!s.system?.some((x) => x.part === "backup"), "INSA-only parts (backups) are not shown to teams");
sql(`UPDATE ops_heartbeats SET detail = '${JSON.stringify(st)}' WHERE name = 'health_round'`);

// One notification round with a fake mailer (gateway/test/team-status-notify.ts); problems = pretend open health alerts.
const allMails = [];
const notify = (problems = "") => { const r = notifyOnce(problems); allMails.push(...r.mails); return r; };
const notifyOnce = (problems = "") => JSON.parse(execFileSync("npx", ["tsx", join(root, "gateway", "test", "team-status-notify.ts")],
  { encoding: "utf8", cwd: join(root, "gateway"), shell: true, env: { ...process.env, TEAM_TEST_PROBLEMS: problems } }).trim().split("\n").pop());
sql(`DELETE FROM ops_heartbeats WHERE name = 'team_notices_test'`);

// ---- Notification contacts (My apps > Notifications) ----
const contacts = async (t) => (await http("GET", "/dev/api/contacts", { token: t.tok })).data;
let cs = await contacts(a);
const acct = cs.contacts?.find((x) => x.isAccount);
ok(acct && acct.email === a.email && acct.confirmed && acct.webhooks && acct.incidents, "the sign-in email is always a contact, confirmed, gets everything", cs);
ok((await http("POST", `/dev/api/contacts/${acct.id}/remove`, { token: a.tok })).status === 404, "the sign-in email cannot be removed");
ok((await http("POST", "/dev/api/contacts", { token: a.tok, body: { email: "not-an-email" } })).status === 400, "a bad address is refused");
const oncall = `oncall-${run}@example.et`;
const added = await http("POST", "/dev/api/contacts", { token: a.tok, body: { email: oncall, label: "On-call" } });
ok(added.status === 201, "the team adds an on-call address", added.data);
ok((await http("POST", "/dev/api/contacts", { token: a.tok, body: { email: oncall } })).status === 409, "the same address cannot be added twice");
cs = await contacts(a);
const oc = cs.contacts.find((x) => x.email === oncall);
ok(oc && !oc.confirmed, "a new address waits for confirmation", oc);
ok((await http("POST", `/dev/api/contacts/${oc.id}/test`, { token: a.tok })).status === 409, "no test email before it is confirmed");
ok((await http("POST", `/dev/api/contacts/${oc.id}/update`, { token: b.tok, body: { webhooks: false } })).status === 404, "another team cannot change it");
// The confirmation email went through the gateway's mail server (the fake mail box, backups/mail.txt).
const { readFileSync } = await import("node:fs");
const qp = (t) => t.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const mailFor = (to) => qp(readFileSync(join(root, "backups", "mail.txt"), "utf8")).split("----- MESSAGE -----").filter((m) => m.includes("To: " + to)).pop() ?? "";
const confirmMail = mailFor(oncall);
const link = (confirmMail.match(/http\S+\/notify\/confirm\?\S+/) ?? [])[0];
ok(!!link && /Confirm notifications/.test(confirmMail), "a confirmation email with a link was sent to the new address", confirmMail.slice(0, 300));
ok((await fetch(link.replace(/t=[^&\s]+/, "t=forged"))).ok && !(await contacts(a)).contacts.find((x) => x.email === oncall).confirmed, "a changed link does not confirm");
const page = await (await fetch(link)).text();
ok(/Address confirmed/.test(page) && (await contacts(a)).contacts.find((x) => x.email === oncall).confirmed, "clicking the link confirms the address");
const t1 = await http("POST", `/dev/api/contacts/${oc.id}/test`, { token: a.tok });
ok(t1.status === 200 && /Test notification/.test(mailFor(oncall)), "Send test email reaches it", t1.data);
ok(((await contacts(a)).history ?? []).some((h) => h.to === oncall && h.kind === "test" && h.sent), "My apps shows the emails sent (history)");

// ---- Tana outage emails: once, then "resolved" ----
let n = notify("killbill");
const inc = n.mails.filter((m) => /Incident/.test(m.subject));
ok(inc.some((m) => m.to === a.email) && inc.some((m) => m.to === oncall), "an outage email goes to the team's contacts (sign-in email and on-call)", inc.map((m) => m.to + " " + m.subject));
ok(inc.every((m) => m.to.split(",").length === 1), "each email is personal: contacts never see each other's addresses");
const one = inc.find((m) => m.to === oncall);
ok(/List-Unsubscribe/.test(JSON.stringify(one?.headers)) && /Stop these emails: http/.test(one?.text ?? ""), "it has an unsubscribe link (and the header mail programs show as a button)");
ok(!notify("killbill").mails.some((m) => /Incident/.test(m.subject)), "no second outage email while it lasts");
n = notify("");
ok(n.mails.some((m) => m.to === a.email && /Resolved/.test(m.subject)), "\"resolved\" email when it is fixed");

// Unsubscribe: opening the link only asks; the button does it. Only that kind stops.
const unsub = (one?.text.match(/Stop these emails: (\S+)/) ?? [])[1];
ok(/Stop these emails\?/.test(await (await fetch(unsub)).text()) && (await contacts(a)).contacts.find((x) => x.email === oncall).incidents, "opening the unsubscribe link does not unsubscribe by itself");
ok(/Unsubscribed/.test(await (await fetch(unsub, { method: "POST" })).text()), "the Unsubscribe button works");
const after = (await contacts(a)).contacts.find((x) => x.email === oncall);
ok(!after.incidents && after.webhooks, "only outage emails stopped; webhook emails still on");
n = notify("killbill"); notify("");
ok(!n.mails.some((m) => m.to === oncall && /Incident/.test(m.subject)) && n.mails.some((m) => m.to === a.email), "the unsubscribed contact gets no outage email, the others still do");

// ---- Webhook trouble emails, after an hour; once; then "works again" ----
n = notify();
// (Team A's trouble is older than an hour, so the rounds above already sent it: look at every round.)
const sent = allMails.filter((m) => m.to === a.email && /are failing/.test(m.subject));
ok(allMails.some((m) => m.to === oncall && /are failing/.test(m.subject)), "the confirmed on-call contact gets it too");
await http("POST", `/dev/api/contacts/${oc.id}/update`, { token: a.tok, body: { webhooks: false } });
ok(sent.length === 1 && /Webhooks for .* are failing/.test(sent[0].subject) && /Last answer from your endpoint: \S/.test(sent[0].text), "team A is emailed ONCE when its trouble lasts over an hour", allMails.map((m) => m.to + " " + m.subject));
ok(!n.mails.some((m) => m.to === b.email && /are failing/.test(m.subject)), "team B is not emailed about team A's app");
n = notify();
ok(!n.mails.some((m) => m.to === a.email) && n.open[a.integ]?.emailed, "no second email while it is still failing");

sql(`UPDATE events SET status = 'acked', acked_at = now() WHERE integrator_id = '${a.integ}'`);
ok(!((await status(a)).apps ?? []).length, "after the fix nothing is shown any more");
n = notify();
const fixed = n.mails.find((m) => m.to === a.email);
ok(fixed && /work again/.test(fixed.subject), "\"works again\" email when fixed", n.mails.map((m) => m.to + " " + m.subject));
ok(!n.mails.some((m) => m.to === oncall), "a contact that turned webhook emails off does not get it");

// A test app's trouble is shown but never emailed.
if (!sql(`SELECT test_project_id FROM key_requests WHERE id = '${a.id}'`)) await http("POST", `/dev/api/key-requests/${a.id}/test-key`, { token: a.tok });
const testKey = (await http("POST", `/dev/api/key-requests/${a.id}/reveal`, { token: a.tok, body: { env: "test" } })).data.key;
await fetch(GW + "/v1/me", { headers: { "X-API-Key": testKey ?? "" } });
const tt = sql(`SELECT test_project_id FROM key_requests WHERE id = '${a.id}'`);
const ti = tt && sql(`SELECT id FROM integrators WHERE project_id = '${tt}' AND lower(name) = lower('${a.app}')`);
ok(!!ti, "team A also has a test app (sandbox)", { tt, ti });
{
  if (ti) {
    sql(`UPDATE integrators SET callback_url = 'https://team-a.example.invalid/test-hooks' WHERE id = '${ti}'`);
    sql(`INSERT INTO events (project_id, integrator_id, type, payload, dedupe_key, mode, status, attempts, last_error, created_at) VALUES ('${tt}', '${ti}', 'x', '{}', 'status-test-${run}-t', 'webhook', 'pending', 2, 'refused', now() - interval '3 hours')`);
    const t = ((await status(a)).apps ?? []).find((x) => x.test);
    ok(t && t.retrying === 1, "a test app's trouble is shown (marked TEST)", t);
    ok(!notify().mails.some((m) => m.to === a.email), "but no email about a test app");
    sql(`UPDATE events SET status = 'acked', acked_at = now() WHERE integrator_id = '${ti}'`);
  }
}

sql(`UPDATE events SET status = 'acked', acked_at = now() WHERE dedupe_key LIKE 'status-test-${run}-%' AND status <> 'acked'`); // leave no test trouble behind
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
