// Every page of the product team's "My product" menu, for LIVE and TEST data, as a real team: an app with both keys,
// a sale with each, and a webhook server that is down (so failed webhooks with Retry must show). Against the running
// gateway (GW_URL, default http://127.0.0.1:8000), on the QA lab product.   node scripts/team-menu-test.mjs
// Practice gateway settings make webhooks give up fast: WEBHOOK_MAX_ATTEMPTS=3 WEBHOOK_BACKOFF_BASE_SEC=5.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const staff = { Authorization: "Bearer " + staffTok };
const run = Date.now().toString(36);
const pid = await qaProduct(GW, staffTok);

// A team, an app, its LIVE key (INSA approves) and its TEST key (at once).
const email = `menu-${run}@example.et`;
const tok = (await call("POST", "/dev/api/signup", { body: { email, name: "Menu Tester", organization: "Menu team " + run, password: "Menu-tester-pw-123" } })).data.token;
const dev = { Authorization: "Bearer " + tok };
const app = (await call("POST", "/dev/api/apps", { body: { name: `Menu ${run}`, projectId: pid, purpose: "Testing every page of the team menu" }, headers: dev })).data;
await call("POST", `/admin/api/key-requests/${app.id}/approve`, { body: {}, headers: staff });
const liveKey = (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { headers: dev })).data.key;
const testKey = (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { body: { env: "test" }, headers: dev })).data.key;
ok(/^birtu_live_/.test(liveKey ?? "") && /^birtu_test_/.test(testKey ?? ""), "the team has a live key and a test key");
const twin = sql(`SELECT test_project_id FROM key_requests WHERE id = '${app.id}'`);

// A sale with each key; the webhook server does not answer (nothing listens on port 9), so webhooks fail.
for (const key of [liveKey, testKey]) {
  const K = { "X-API-Key": key };
  await call("PUT", "/v1/webhook", { body: { url: "http://127.0.0.1:9/hooks" }, headers: K });
  const c = await call("POST", "/v1/customers", { body: { externalKey: "m-" + key.slice(6, 10) + run, name: "Menu Buyer", email: `menu-buyer-${key.slice(6, 10)}-${run}@example.et` }, headers: K });
  await call("POST", "/v1/subscriptions", { body: { customerId: c.data.id, planName: "qa-monthly" }, headers: { ...K, "Idempotency-Key": "m-" + key.slice(6, 10) + run } });
  await call("GET", "/v1/customers/00000000-0000-0000-0000-000000000000/entitlements", { headers: K }); // a 404 for the API log
}
const failedOf = (p) => Number(sql(`SELECT count(*) FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE i.project_id = '${p}' AND lower(i.name) = lower('Menu ${run}') AND e.status = 'failed'`));
for (let i = 0; i < 40 && (failedOf(pid) === 0 || failedOf(twin) === 0); i++) await sleep(2000);
ok(failedOf(pid) > 0 && failedOf(twin) > 0, `webhooks to the dead server failed, in live (${failedOf(pid)}) and test (${failedOf(twin)}) data`);

const tenantOf = (p) => JSON.parse(sql(`SELECT cfg FROM product_configs WHERE id = '${p}'`)).kbTenantKey;
for (const [label, p, otherEnv] of [["LIVE", pid, "test"], ["TEST", twin, "live"]]) {
  const H = { "X-Kaui-Secret": process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret", "X-Kaui-User": email, "X-Kaui-Tenant": tenantOf(p) };
  const g = (path) => call("GET", "/team/api/" + path, { headers: H });
  const me = await g("me");
  ok(me.status === 200, `${label} Overview header (me)`, me.data);
  const ov = await g("overview");
  ok(ov.status === 200 && ov.data && typeof ov.data === "object", `${label} Overview`, ov.data);
  const subs = await g("customers");
  ok(subs.status === 200 && subs.data.customers?.some((c) => c.name === "Menu Buyer"), `${label} Subscribers: the team's buyer is listed`, subs.data.customers?.length);
  const inv = await g("invoices");
  ok(inv.status === 200 && Array.isArray(inv.data.invoices) && inv.data.invoices.length > 0, `${label} Invoices (${inv.data.invoices?.length})`, inv.data);
  if (inv.data.invoices?.[0]) {
    const pdf = await g(`invoices/${inv.data.invoices[0].id}/pdf`);
    ok(pdf.status === 200 && pdf.data.subarray(0, 4).toString() === "%PDF", `${label} Invoices: open the PDF`, pdf.type);
  }
  ok((await g("payments")).status === 200, `${label} Payments`);
  const plans = await g("plans");
  ok(plans.status === 200 && plans.data.plans?.some((x) => (x.planId ?? x.plan) === "qa-monthly"), `${label} Plans`, plans.data);
  const tasks = await g("tasks");
  ok(tasks.status === 200 && tasks.data.attention?.some((a) => a.kind === "webhook_failed" && a.action === "retry_all" && a.reason && a.items?.length), `${label} Tasks: failed webhooks with why/effect/what to do and Retry all`, tasks.data.attention);
  ok(tasks.data.env === label.toLowerCase() && tasks.data.otherData?.env === otherEnv && tasks.data.otherData.failed > 0, `${label} Tasks: says which data, and points at the ${otherEnv} data's failures`, { env: tasks.data.env, other: tasks.data.otherData });
  ok((tasks.data.todo ?? []).every((t) => t.by === email), `${label} Tasks: the to-do list has only this team's tasks`, tasks.data.todo?.slice(0, 2));
  const jobs = await g("jobs");
  const fw = jobs.data.webhooks?.items?.find((e) => e.status === "failed");
  ok(jobs.status === 200 && fw, `${label} Jobs: failed webhook in the queue (it gets a Retry button)`, jobs.data.webhooks);
  const retry = await call("POST", `/team/api/webhooks/${fw?.id}/retry`, { body: {}, headers: H });
  ok(retry.status === 200 && "delivered" in retry.data && retry.data.ms >= 0, `${label} Jobs: Retry sends it now and answers the result`, retry.data);
  const all = await call("POST", "/team/api/webhooks/retry-all", { body: {}, headers: H });
  ok(all.status === 200 && all.data.tried >= 1, `${label} Jobs: Retry all failed (${all.data.tried} sent again)`, all.data);
  const rep = await g("reports");
  ok(rep.status === 200 && Object.keys(rep.data).length === 5, `${label} Reports: 5 reports`, rep.data);
  const csv = await g("reports/invoices?format=csv");
  ok(csv.status === 200 && /csv/.test(csv.type), `${label} Reports: CSV download`);
  const logs = await g("api-logs");
  ok(logs.status === 200 && logs.data.calls?.length > 0 && logs.data.calls.every((c) => c.app === `Menu ${run}`), `${label} API logs: only this app's calls (${logs.data.calls?.length})`, logs.data.calls?.slice(0, 2));
}

// A second team on the same product sees none of the first team's to-dos, late buyers or webhooks.
const email2 = `menu2-${run}@example.et`;
const tok2 = (await call("POST", "/dev/api/signup", { body: { email: email2, name: "Other Tester", organization: "Other team " + run, password: "Menu-tester-pw-123" } })).data.token;
const app2 = (await call("POST", "/dev/api/apps", { body: { name: `Other ${run}`, projectId: pid, purpose: "A second team on the same product" }, headers: { Authorization: "Bearer " + tok2 } })).data;
await call("POST", `/admin/api/key-requests/${app2.id}/approve`, { body: {}, headers: staff });
const H1 = { "X-Kaui-Secret": process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret", "X-Kaui-User": email, "X-Kaui-Tenant": tenantOf(pid) };
await call("POST", "/team/api/tasks", { body: { text: `Team one's private task ${run}` }, headers: H1 });
const H2 = { ...H1, "X-Kaui-User": email2 };
const t2 = await call("GET", "/team/api/tasks", { headers: H2 });
ok(t2.status === 200 && !JSON.stringify(t2.data).includes(`private task ${run}`), "another team does not see this team's to-do list");
ok(!(t2.data.attention ?? []).some((a) => a.kind === "webhook_failed"), "another team does not see this team's failed webhooks");
const j2 = await call("GET", "/team/api/jobs", { headers: H2 });
ok(!(j2.data.webhooks?.items ?? []).length, "another team's Jobs page is empty of this team's webhooks");

sql(`UPDATE events e SET status = 'acked', acked_at = now() FROM integrators i WHERE i.id = e.integrator_id AND lower(i.name) = lower('Menu ${run}') AND e.status <> 'acked'`);
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
