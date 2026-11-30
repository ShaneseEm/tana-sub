// Tana's own test webhook server (gateway sandbox-receiver.ts), end to end, as a product team on TEST data:
// turn it on, a sale's webhooks arrive with a correct signature, then each answer mode (fail / no answer / offline)
// makes the webhook fail the way a real server would, Retry shows it, and "accepts" delivers it again.
// Against the running gateway (GW_URL, default http://127.0.0.1:8000), QA lab product.   node scripts/sandbox-receiver-test.mjs
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qaProduct } from "./qa-product.mjs";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 300))); if (!c) failed++; };
const j = async (m, u, b, h = {}) => { const r = await fetch(GW + u, { method: m, headers: { ...(b ? { "Content-Type": "application/json" } : {}), ...h }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
const sql = (q) => execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8", cwd: root }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [staff] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36), pid = await qaProduct(GW, staff);

const email = `sbx-${run}@example.et`;
const tok = (await j("POST", "/dev/api/signup", { email, name: "Sandbox Tester", organization: "Sandbox team " + run, password: "Sandbox-tester-pw-1" })).d.token;
const app = (await j("POST", "/dev/api/apps", { name: "Sbx " + run, projectId: pid, purpose: "Trying the test webhook server" }, { Authorization: "Bearer " + tok })).d;
await j("POST", `/admin/api/key-requests/${app.id}/approve`, {}, { Authorization: "Bearer " + staff });
const testKey = (await j("POST", `/dev/api/key-requests/${app.id}/reveal`, { env: "test" }, { Authorization: "Bearer " + tok })).d.key;
await j("GET", "/v1/me", null, { "X-API-Key": testKey });
const twin = sql(`SELECT test_project_id FROM key_requests WHERE id = '${app.id}'`);
const tenant = (p) => JSON.parse(sql(`SELECT cfg FROM product_configs WHERE id = '${p}'`)).kbTenantKey;
const H = (p) => ({ "X-Kaui-Secret": process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret", "X-Kaui-User": email, "X-Kaui-Tenant": tenant(p) });
const appId = (await j("GET", "/team/api/jobs", null, H(twin))).d.apps?.[0]?.id;
ok(!!appId, "the team's test app", appId);

// TEST data: on. (A real server refuses it for live data; this practice server allows it, see ALLOW_INSECURE_WEBHOOKS.)
const use = await j("POST", "/team/api/sandbox/use", { appId }, H(twin));
ok(use.s === 200 && /\/sandbox\/hooks\/sbx_/.test(use.d.url) && use.d.active && use.d.mode === "accept", "Use Tana's test receiver: the app gets a URL inside Tana", use.d);
const otherTeamApp = await j("POST", "/team/api/sandbox/use", { appId: "00000000-0000-0000-0000-000000000000" }, H(twin));
ok(otherTeamApp.s === 404, "only for the team's own apps");

// A sale: its webhooks arrive, signature checked
const K = { "X-API-Key": testKey };
const c = await j("POST", "/v1/customers", { externalKey: "s-" + run, name: "Sandbox Buyer", email: `s-${run}@example.et` }, K);
await j("POST", "/v1/subscriptions", { customerId: c.d.id, planName: "qa-monthly" }, { ...K, "Idempotency-Key": "s-" + run });
let st;
for (let i = 0; i < 20; i++) { st = (await j("GET", `/team/api/sandbox?appId=${appId}`, null, H(twin))).d; if ((st.received ?? []).length >= 2) break; await sleep(1000); }
ok(st.received?.some((r) => r.type === "customer.created" && r.signatureOk === true && /HTTP 200/.test(r.answer)), "a sale's webhooks arrive, the signature is correct, it answers 200", st.received?.slice(0, 3));
ok(st.received?.some((r) => r.type === "customer.created" && r.data?.customerId === c.d.id), "... with the data, as your server would get it");
const delivered = (await j("GET", "/team/api/jobs", null, H(twin))).d.webhooks;
ok(delivered.items.every((e) => e.app !== "Sbx " + run), "nothing waits in Jobs: all delivered", delivered.items);

// Each answer mode, like a real server that breaks
const lastEventId = sql(`SELECT e.id FROM events e JOIN integrators i ON i.id = e.integrator_id WHERE i.id = '${appId}' ORDER BY e.seq DESC LIMIT 1`);
sql(`UPDATE events SET status = 'failed' WHERE id = '${lastEventId}'`); // pretend it had failed, to retry it by hand
for (const [mode, expect] of [["fail", /HTTP 500/], ["slow", /timed out|timeout|aborted/i], ["offline", /socket|hang up|ECONNRESET|closed/i]]) {
  await j("POST", "/team/api/sandbox/mode", { appId, mode }, H(twin));
  const r = await j("POST", `/team/api/webhooks/${lastEventId}/retry`, {}, H(twin));
  ok(r.s === 200 && r.d.delivered === false && expect.test(String(r.d.error ?? "") + " HTTP " + r.d.httpStatus), `mode "${mode}": Retry shows it failing like a real server (${r.d.error ?? "HTTP " + r.d.httpStatus})`, r.d);
}
await j("POST", "/team/api/sandbox/mode", { appId, mode: "accept" }, H(twin));
const back = await j("POST", `/team/api/webhooks/${lastEventId}/retry`, {}, H(twin));
ok(back.d.delivered === true && back.d.httpStatus === 200, "mode \"accept\" again: Retry delivers it (HTTP 200)", back.d);
st = (await j("GET", `/team/api/sandbox?appId=${appId}`, null, H(twin))).d;
ok(["HTTP 500", "no answer", "connection closed", "HTTP 200"].every((a) => st.received.some((r) => r.answer.includes(a))), "the inbox lists every webhook with the answer it gave", st.received.map((r) => r.answer));
const cl = await j("POST", "/team/api/sandbox/clear", { appId }, H(twin));
ok(cl.s === 200 && cl.d.received.length === 0, "Clear empties the inbox");

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
