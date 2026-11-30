// The 4 Operations pages, on BOTH Kaui sites, against the running gateway (GW_URL, default http://127.0.0.1:8000):
//   1. Reports   (VAT, invoices, payments, subscriptions, overdue; as table, CSV and PDF)
//   2. Tasks     ("needs attention" found automatically + the to-do list people add to and tick off)
//   3. Jobs      (webhook queue with retry, scheduled jobs, payment checks)
//   4. API logs  (every /v1 call: when, app, route, status, time, error)
// INSA staff see the whole product; a product team sees only its own apps and is kept out of other products.
//   node scripts/operations-test.mjs
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qaProduct } from "./qa-product.mjs";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 300))); if (!c) failed++; };
const call = async (method, path, { body, headers } = {}) => {
  const r = await fetch(GW + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined });
  const type = r.headers.get("content-type") ?? "";
  return { status: r.status, type, data: type.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};
const sql = (q) => execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8", cwd: root }).trim();
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const staff = { Authorization: "Bearer " + staffTok };
const run = Date.now().toString(36);
// Its own product (QA lab): the tests never write into a real product's data.
const pid = await qaProduct(GW, staffTok);
const otherPid = (await call("GET", "/dev/api/products")).data.products.find((p) => p.id !== pid)?.id;

// A team with an approved app, its key, a webhook that fails, a customer, a subscription and an error call.
const email = `ops-${run}@example.et`;
const tok = (await call("POST", "/dev/api/signup", { body: { email, name: "Ops Tester", organization: "Ops team", password: "Ops-tester-pw-123" } })).data.token;
const app = (await call("POST", "/dev/api/apps", { body: { name: `Ops ${run}`, projectId: pid, purpose: "Testing the operations pages" }, headers: { Authorization: "Bearer " + tok } })).data;
await call("POST", `/admin/api/key-requests/${app.id}/approve`, { body: {}, headers: staff });
const key = { "X-API-Key": (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { headers: { Authorization: "Bearer " + tok } })).data.key };
await call("PUT", "/v1/webhook", { body: { url: "https://ops-test.example.invalid/hooks" }, headers: key });
const plan = ((await call("GET", "/v1/plans", { headers: key })).data.plans ?? []).find((p) => p.type !== "addon");
const cust = await call("POST", "/v1/customers", { body: { externalKey: "ops-" + run, name: "Ops Buyer", email: `ops-buyer-${run}@example.et` }, headers: key });
if (plan) await call("POST", "/v1/subscriptions", { body: { customerId: cust.data.id, planName: plan.plan }, headers: { ...key, "Idempotency-Key": "ops-" + run } });
await call("GET", "/v1/customers/00000000-0000-0000-0000-000000000000/entitlements", { headers: key }); // a 404, for the API log
const integ = sql(`SELECT id FROM integrators WHERE project_id = '${pid}' AND name = 'Ops ${run}'`);
sql(`INSERT INTO events (project_id, integrator_id, type, payload, dedupe_key, mode, status, attempts, last_status, last_error, created_at)
  VALUES ('${pid}', '${integ}', 'subscription.renewed', '{"customerId":"${cust.data.id}"}', 'ops-test-${run}', 'webhook', 'failed', 8, 502, 'HTTP 502 from your endpoint', now() - interval '1 hour')`);
const failedEvent = sql(`SELECT id FROM events WHERE dedupe_key = 'ops-test-${run}'`);
ok(!!cust.data.id && !!integ && !!failedEvent, "set-up: team, app, key, customer, subscription, a failed webhook", { cust: cust.data, integ });

// The team's requests come through its Kaui sign-in (Kaui adds these headers), for the product chosen in Kaui.
const tenant = JSON.parse(sql(`SELECT cfg FROM product_configs WHERE id = '${pid}'`)).kbTenantKey;
const team = { "X-Kaui-Secret": process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret", "X-Kaui-User": email, "X-Kaui-Tenant": tenant };
const insa = (p) => `/admin/api/${p}${p.includes("?") ? "&" : "?"}project=${pid}`;

for (const [site, h, base] of [["INSA", staff, (p) => insa(p)], ["team", team, (p) => "/team/api/" + p.replace(/^ops\//, "")]]) {
  // ---- 1. Reports
  const list = await call("GET", base("reports"), { headers: h });
  const kinds = Object.keys(list.data ?? {});
  ok(list.status === 200 && ["vat", "invoices", "payments", "subscriptions", "overdue"].every((k) => kinds.includes(k)), `${site} Reports: all 5 reports listed`, list.data);
  for (const k of ["vat", "invoices", "payments", "subscriptions", "overdue"]) {
    const t = await call("GET", base(`reports/${k}`), { headers: h });
    ok(t.status === 200 && Array.isArray(t.data.columns) && Array.isArray(t.data.rows), `${site} Reports: ${k} as a table (${t.data.rows?.length ?? 0} rows)`, t.data);
  }
  const csv = await call("GET", base("reports/subscriptions?format=csv"), { headers: h });
  ok(csv.status === 200 && /csv/.test(csv.type) && csv.data.toString().split("\n").length >= 1, `${site} Reports: download as CSV (Excel)`, csv.type);
  const pdf = await call("GET", base("reports/vat?format=pdf"), { headers: h });
  ok(pdf.status === 200 && pdf.data.subarray(0, 4).toString() === "%PDF", `${site} Reports: download as PDF`, pdf.type);

  // ---- 2. Tasks: found automatically + the to-do list
  const tasks = await call("GET", base("ops/tasks"), { headers: h });
  const fa = tasks.data.attention?.find((a) => a.kind === "webhook_failed" && (a.items ?? []).some((i) => i.ref === failedEvent));
  ok(tasks.status === 200 && fa, `${site} Tasks: the failed webhook is listed under Needs attention`, tasks.data.attention?.slice(0, 3));
  ok(fa && fa.reason && fa.effect && fa.todo && /did not accept them: last answer \S/.test(fa.reason) && fa.action === "retry_all", `${site} Tasks: the item says why (the server's answer), the effect and what to do, with Retry all`, fa);
  ok(fa && fa.items.some((i) => /Ops Buyer|customer/.test(i.label)), `${site} Tasks: ... and lists the webhooks with their customer`, fa?.items);
  const added = await call("POST", base("ops/tasks"), { body: { text: `${site} test task ${run}: call the buyer back` }, headers: h });
  ok(added.status === 201 && added.data.id, `${site} Tasks: add a to-do`, added);
  const done = await call("POST", base(`ops/tasks/${added.data.id}/done`), { body: {}, headers: h });
  const after = (await call("GET", base("ops/tasks"), { headers: h })).data.todo?.find((t) => t.id === added.data.id);
  ok(done.status === 200 && after?.done === true && !!after.doneBy, `${site} Tasks: tick it off (who did it is kept)`, after);

  // ---- 3. Jobs: webhook queue, scheduled jobs, payment checks; retry a failed webhook
  const jobs = await call("GET", base("ops/jobs"), { headers: h });
  ok(jobs.status === 200 && jobs.data.webhooks && Array.isArray(jobs.data.scheduled) && Array.isArray(jobs.data.paymentChecks), `${site} Jobs: webhook queue, scheduled jobs and payment checks`, Object.keys(jobs.data ?? {}));
  ok(jobs.data.webhooks?.items?.some((e) => e.id === failedEvent && e.status === "failed"), `${site} Jobs: the failed webhook is in the queue with its error`);
  const triesBefore = Number(sql(`SELECT attempts FROM events WHERE id = '${failedEvent}'`));
  const retry = await call("POST", base(`ops/webhooks/${failedEvent}/retry`), { body: {}, headers: h });
  ok(retry.status === 200 && retry.data.delivered === false && retry.data.status === "failed" && typeof retry.data.ms === "number" && retry.data.error,
    `${site} Jobs: Retry sends it NOW and answers the result (not delivered: ${retry.data.error})`, retry.data);
  ok(Number(sql(`SELECT attempts FROM events WHERE id = '${failedEvent}'`)) === triesBefore + 1, `${site} Jobs: ... the try is counted`);
  const det = await call("GET", base(`ops/webhooks/${failedEvent}`), { headers: h });
  ok(det.status === 200 && det.data.tries?.[0]?.byHand === true && det.data.customer?.name === "Ops Buyer" && det.data.data, `${site} Jobs: Details shows the customer, the data and every try (the last one by hand)`, det.data);
  sql(`UPDATE events SET status = 'failed' WHERE id = '${failedEvent}'`);

  // ---- 4. API logs
  const logs = await call("GET", base("ops/api-logs"), { headers: h });
  const mine = (logs.data.calls ?? logs.data.items ?? logs.data.rows ?? []);
  ok(logs.status === 200 && mine.some((c) => /\/v1\/customers/.test(c.route ?? c.path ?? "")), `${site} API logs: the team's calls are listed`, Object.keys(logs.data ?? {}));
  const errs = await call("GET", base("ops/api-logs?errors=1"), { headers: h });
  const errRows = (errs.data.calls ?? errs.data.items ?? errs.data.rows ?? []);
  ok(errRows.length > 0 && errRows.every((c) => c.status >= 400), `${site} API logs: "errors only" shows only failed calls (${errRows.length})`, errRows.slice(0, 2));
  ok(logs.data.last24h && "calls" in logs.data.last24h && "p95Ms" in logs.data.last24h, `${site} API logs: summary for the last 24 h (${logs.data.last24h?.calls} calls, ${logs.data.last24h?.errors} errors, typical ${logs.data.last24h?.avgMs} ms)`, logs.data.last24h);
}

// ---- What a team must NOT see
const teamLogs = (await call("GET", "/team/api/api-logs", { headers: team })).data;
const insaLogs = (await call("GET", insa("ops/api-logs"), { headers: staff })).data;
const rowsOf = (d) => d.calls ?? d.items ?? d.rows ?? [];
ok(rowsOf(teamLogs).every((c) => (c.app ?? c.integrator) === `Ops ${run}`), "the team's API log shows only its own app's calls", rowsOf(teamLogs).slice(0, 2));
ok(rowsOf(insaLogs).length >= rowsOf(teamLogs).length, "INSA sees the calls of every app of the product");
ok((await call("POST", "/team/api/webhooks/00000000-0000-0000-0000-000000000000/retry", { body: {}, headers: team })).status === 404, "a team cannot retry a webhook that is not its own");
if (otherPid) {
  const otherTenant = JSON.parse(sql(`SELECT cfg FROM product_configs WHERE id = '${otherPid}'`)).kbTenantKey;
  ok((await call("GET", "/team/api/tasks", { headers: { ...team, "X-Kaui-Tenant": otherTenant } })).status === 403, "a team cannot open another product's pages");
}
ok((await call("GET", insa("ops/tasks"))).status === 401, "INSA pages need an INSA sign-in");

sql(`UPDATE events SET status = 'acked', acked_at = now() WHERE dedupe_key = 'ops-test-${run}'`); // leave no test trouble behind
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
