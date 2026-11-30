// What happens when a subscription period ends and the customer does not pay, end to end, with the demo product
// backend (demo/webhook-demo/server.mjs on DEMO_URL, default http://127.0.0.1:9911) and the time machine.
// Needs: the gateway with ALLOW_TEST_CLOCK=true and ALLOW_INSECURE_WEBHOOKS=true, the demo backend, and the fake mail box.
//   node scripts/period-end-test.mjs
// It MOVES KILL BILL'S CLOCK 15 days forward (for all products), then back to the real date. It stops before day 30
// on purpose: 30 days late CANCELS subscriptions, and the clock is one for every product's test customers.
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qaProduct } from "./qa-product.mjs";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 400))); if (!c) failed++; };
const j = async (m, u, b, h = {}) => { const r = await fetch(u, { method: m, headers: { ...(b ? { "Content-Type": "application/json" } : {}), ...h }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, d: await r.json().catch(() => ({})) }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [staff] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36);

// Its OWN copy of the demo backend (port 9919, its own state file): your demo page (9911) is never touched.
const { spawn } = await import("node:child_process");
const { rmSync } = await import("node:fs");
const PORT = 9919, D = `http://127.0.0.1:${PORT}`, stateFile = join(root, "backups", `period-test-demo-${run}.json`);
const demo = spawn(process.execPath, [join(root, "demo", "webhook-demo", "server.mjs"), String(PORT)], { env: { ...process.env, DEMO_STATE_FILE: stateFile }, stdio: "ignore" });
for (let i = 0; i < 50; i++) { try { if ((await fetch(D + "/api/state")).ok) break; } catch { /* starting */ } await sleep(200); }

const clock = await j("GET", GW + "/dev/api/test-clock");
ok(clock.s === 200 && /^\d{4}-\d\d-\d\d$/.test(clock.d.today ?? ""), "the time machine is on (gateway ALLOW_TEST_CLOCK=true)", clock);
if (clock.s !== 200) process.exit(1);

try {
  // A team, an approved app, its webhook pointing at the demo backend.
  const pid = await qaProduct(GW, staff); // its own product: never a real product's data
  const tok = (await j("POST", GW + "/dev/api/signup", { email: `period-${run}@example.et`, name: "Period Tester", organization: "Period team", password: "Period-tester-pw-1" })).d.token;
  const a = (await j("POST", GW + "/dev/api/apps", { name: "Period " + run, projectId: pid, purpose: "Testing the end of a subscription period" }, { Authorization: "Bearer " + tok })).d;
  await j("POST", GW + `/admin/api/key-requests/${a.id}/approve`, {}, { Authorization: "Bearer " + staff });
  const K = { "X-API-Key": (await j("POST", GW + `/dev/api/key-requests/${a.id}/reveal`, null, { Authorization: "Bearer " + tok })).d.key };
  const wh = await j("PUT", GW + "/v1/webhook", { url: D + "/webhooks" }, K);
  await j("POST", D + "/api/secret", { secret: wh.d.signingSecret });
  await j("POST", D + "/api/mode", { mode: "working" });

  // A monthly paid plan without a free trial, so the first bill comes now and the next one after a month.
  const plans = (await j("GET", GW + "/v1/plans", null, K)).d.plans ?? [];
  const plan = plans.find((p) => p.type !== "addon" && p.billingPeriod === "MONTHLY" && Number(p.price) > 0 && !Number(p.trialDays)) ?? plans.find((p) => p.type !== "addon" && p.billingPeriod === "MONTHLY");
  ok(!!plan, "a monthly plan to sell", plans.map((p) => p.plan));
  const buyer = `period-buyer-${run}@example.et`;
  const c = await j("POST", GW + "/v1/customers", { externalKey: "p-" + run, name: "Almaz Tesfaye", email: buyer }, K);
  const sub = await j("POST", GW + "/v1/subscriptions", { customerId: c.d.id, planName: plan.plan }, { ...K, "Idempotency-Key": "p-" + run });
  ok(c.s === 201 && sub.s === 201, `sale: customer and ${plan.plan} subscription`, { c: c.d, sub: sub.d });

  const emailsTo = async () => ((await j("GET", D + "/api/state")).d.emails ?? []).filter((m) => m.to === buyer);
  const waitFor = async (re, secs = 60) => { for (let i = 0; i < secs; i++) { const m = (await emailsTo()).find((x) => re.test(x.subject)); if (m) return m; await sleep(1000); } return null; };
  const kinds = async () => (await emailsTo()).map((m) => m.because).reverse().join(" > ");

  // A paid plan is active (and welcomed) once its first bill is paid; this customer never pays.
  const firstBill = await waitFor(/bill/i, 30);
  ok(firstBill, "the product emails the customer the first bill (invoice.issued)", await kinds());
  const access = async () => (await j("GET", GW + `/v1/customers/${c.d.id}/entitlements`, null, K)).d;

  const move = async (days) => { const r = await j("POST", GW + "/dev/api/test-clock", { days }); await sleep(5000); return r.d.today ?? JSON.stringify(r.d); };
  console.log(`... the customer does not pay. Moving time (Kill Bill today: ${clock.d.today})`);
  console.log("   +2 days  ->", await move(2));
  ok(await waitFor(/is late/), "1 day late: past due webhook, the product emails 'Your bill is late'", await kinds());
  console.log("   +6 days  ->", await move(6));
  ok(await waitFor(/a week late/), "7 days late: limited, the product emails a reminder", await kinds());
  console.log("   +7 days  ->", await move(7));
  ok(await waitFor(/access is paused/), "14 days late: suspended, the product emails 'access is paused'", await kinds());
  const acc = await access();
  ok(JSON.stringify(acc).match(/suspended|none|SUSPENDED/i), "the API also says: no access now", acc);
  const inbox = readFileSync(join(root, "backups", "mail.txt"), "utf8");
  ok(inbox.includes("To: " + buyer) && inbox.includes("From: Demo product"), "the emails are in the fake mail box (http://127.0.0.1:8025), from the product, to the customer");
  console.log("emails the customer got:", await kinds());
} finally {
  const back = await j("POST", GW + "/dev/api/test-clock", { reset: true });
  console.log("--- Kill Bill clock back to the real date:", back.d.today);
  demo.kill(); await sleep(300); try { rmSync(stateFile); } catch { /* gone */ }
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
