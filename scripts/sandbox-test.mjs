// Sandbox for product teams: each app gets a TEST key at once (no INSA approval) for the product's TEST copy. Test
// buyers, invoices (TEST numbers) and payments (test wallet) stay in the copy, never in the real product.
//   node scripts/sandbox-test.mjs            (GW_URL defaults to http://127.0.0.1:8000)
// Uses the product "sandbox-check" (made on the first run, with two plans) and its test copy.
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const ok = (cond, what, extra) => { console.log((cond ? "PASS " : "FAIL ") + what + (cond || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 400))); if (!cond) failed++; };
const http = async (method, path, { body, token, key, headers, form } = {}) => {
  const r = await fetch(GW + path, { method, redirect: "manual",
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...(key ? { "X-API-Key": key } : {}), ...(headers ?? {}) },
    body: body ? JSON.stringify(body) : form });
  return { status: r.status, location: r.headers.get("location") ?? "", data: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(1000); } return false; };
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36);
const PID = "sandbox-check";

// ---- the real product, with two plans (first run only) ----
const all = (await http("GET", "/admin/api/projects", { token: staffTok })).data;
if (!all.some((p) => p.id === PID)) {
  const mk = await http("POST", "/admin/api/projects", { token: staffTok, body: { id: PID, name: "Sandbox Check", sellerName: "Sandbox Check PLC", sellerTin: "0098765432", invoiceCode: "SBXCHK" } });
  ok(mk.status === 201, "made the product Sandbox Check", mk.data);
  await http("POST", "/admin/api/plans?project=" + PID, { token: staffTok, body: { planId: "basic-monthly", product: "Basic", billingPeriod: "MONTHLY", price: 100, trialDays: 0 } });
  await http("POST", "/admin/api/plans?project=" + PID, { token: staffTok, body: { planId: "extra-seat", product: "Extra seat", billingPeriod: "MONTHLY", price: 20, type: "addon" } });
}
const livePlans = (await http("GET", "/admin/api/plans?project=" + PID, { token: staffTok })).data.filter((p) => !p.retired);
ok(livePlans.length >= 2, "the real product has plans", livePlans.map((p) => p.plan));

// ---- a team creates an app: the test key is there at once ----
const email = `sbx-${run}@example.et`;
const tok = (await http("POST", "/dev/api/signup", { body: { email, name: "Sandbox Tester", organization: "Sandbox team", password: "Sandbox-tester-1" } })).data.token;
const appName = "Sbx app " + run;
const ap = await http("POST", "/dev/api/apps", { token: tok, body: { name: appName, projectId: PID, purpose: "Testing the sandbox for product teams" } });
ok(ap.status === 201 && ap.data.status === "pending", "app sent to INSA (live key waits)", ap.data);
ok(ap.data.test?.ready === true && /-test/.test(ap.data.test?.projectId ?? ""), "the test key is ready at once, for the product's test copy", ap.data.test);
const TWIN = ap.data.test?.projectId;
ok((await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok })).status === 404, "no live key before INSA approves");
const tr = await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok, body: { env: "test" } });
const TK = tr.data.key;
ok(tr.status === 200 && /^birtu_test_/.test(TK ?? ""), "team sees its test key (birtu_test_...)", tr.data);
ok((await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok, body: { env: "test" } })).status === 404, "the test key is shown only once");
ok((await http("POST", `/dev/api/key-requests/${ap.data.id}/test-key`, { token: tok })).status === 409, "no second test key while one is active");

// ---- the test copy: hidden from the product list, same plans, own invoices ----
const prods = (await http("GET", "/dev/api/products")).data.products;
ok(prods.some((p) => p.id === PID) && !prods.some((p) => p.id === TWIN), "teams' product list shows the real product, not its test copy");
const twinCfg = (await http("GET", "/admin/api/projects", { token: staffTok })).data.find((p) => p.id === TWIN);
ok(twinCfg?.testOf === PID && /TEST$/.test(twinCfg?.name) && twinCfg?.invoiceCode.startsWith("TEST") && twinCfg?.sellerName.startsWith("TEST - "), "test copy: name ... TEST, TEST invoice code, seller TEST - ...", twinCfg);
const me = await http("GET", "/v1/me", { key: TK });
ok(me.status === 200 && me.data.project === TWIN && me.data.key.env === "sandbox" && me.data.integrator === appName, "the test key works, as the app, on the test copy", me.data);
const tPlans = (await http("GET", "/v1/plans", { key: TK })).data.plans ?? [];
ok(livePlans.every((lp) => tPlans.some((tp) => (tp.plan ?? tp.planId) === lp.plan)), "the test copy has the real product's plans", tPlans.map((p) => p.plan ?? p.planId));
const kaui = (await http("GET", "/dev/api/kaui", { token: tok })).data;
ok(kaui.products?.some((p) => p.id === TWIN) && !kaui.products?.some((p) => p.id === PID), "before approval the team sees only the test copy in Kaui", kaui.products);

// ---- a test sale with fake money ----
const plan = tPlans.find((p) => p.type === "flat" && p.price > 0) ?? tPlans[0];
const cust = await http("POST", "/v1/customers", { key: TK, body: { externalKey: "sbx-" + run, name: "Test Buyer", email: `buyer-${run}@example.et`, tin: "0012345678" } });
const sub = await http("POST", "/v1/subscriptions", { key: TK, body: { customerId: cust.data.id, planName: plan.plan ?? plan.planId } });
ok(sub.status === 201 && sub.data.payWith?.join() === "sandbox", "a test sale offers only the test wallet", sub.data);
const invId = sub.data.invoice?.id;
const start = await http("POST", `/v1/invoices/${invId}/pay`, { key: TK, body: { channel: "sandbox", returnUrl: "https://qa.example/done" } });
ok(start.data.redirectUrl?.includes("/sandbox-provider/"), "pay opens the test wallet page");
const ref = start.data.redirectUrl?.split("/").pop();
await http("POST", "/sandbox-provider/" + ref, { form: "action=pay" });
let inv = {};
await until(async () => { inv = (await http("GET", `/v1/invoices/${invId}`, { key: TK })).data; return inv.kind === "tax"; });
ok(inv.kind === "tax" && String(inv.number).includes("TEST"), "the paid test invoice has a TEST number", inv.number ?? inv);
const pdf = await fetch(GW + `/v1/invoices/${invId}/pdf`, { headers: { "X-API-Key": TK } });
ok(pdf.status === 200 && (pdf.headers.get("content-type") ?? "").includes("pdf"), "test invoice PDF (marked TEST INVOICE)");

// ---- nothing of it in the real product ----
const liveInv = (await http("GET", "/admin/api/invoices?project=" + PID, { token: staffTok })).data;
const liveList = Array.isArray(liveInv) ? liveInv : (liveInv.invoices ?? []);
ok(!liveList.some((i) => String(i.number).includes("TEST") || i.number === inv.number), "the real product's invoices have no test invoice");
const liveCust = (await http("GET", "/admin/api/customers?project=" + PID, { token: staffTok })).data;
ok(!JSON.stringify(liveCust).includes("sbx-" + run), "the real product's customers have no test buyer");
ok(JSON.stringify((await http("GET", "/admin/api/customers?project=" + TWIN, { token: staffTok })).data).includes("sbx-" + run), "the test buyer is in the test copy");

// ---- Kaui pages for the team work on the test copy ----
const sec = process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret";
const tm = await http("GET", "/team/api/me", { headers: { "X-Kaui-Secret": sec, "X-Kaui-User": email, "X-Kaui-Tenant": TWIN } });
ok(tm.status === 200 && tm.data.test === true && tm.data.projectId === TWIN, "My product in Kaui opens the test copy (marked test)", tm.data);
const tl = await http("GET", "/team/api/api-logs", { headers: { "X-Kaui-Secret": sec, "X-Kaui-User": email, "X-Kaui-Tenant": TWIN } });
ok(tl.status === 200 && (tl.data.calls ?? []).length > 0, "API logs show the test key's calls");
ok((await http("GET", "/team/api/me", { headers: { "X-Kaui-Secret": sec, "X-Kaui-User": email, "X-Kaui-Tenant": PID } })).status === 403, "no access to the real product before approval");

// ---- INSA approves: the live key is for the real product; the test key keeps working ----
ok((await http("POST", `/admin/api/key-requests/${ap.data.id}/approve`, { token: staffTok, body: {} })).status === 200, "INSA approves the app");
const LK = (await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok })).data.key;
const lme = await http("GET", "/v1/me", { key: LK });
ok(/^birtu_live_/.test(LK ?? "") && lme.data.project === PID && lme.data.key.env === "live", "live key: the real product", lme.data);
ok((await http("GET", "/v1/me", { key: TK })).status === 200, "the test key still works after approval");
const k2 = (await http("GET", "/dev/api/kaui", { token: tok })).data.products.map((p) => p.id);
ok(k2.includes(PID) && k2.includes(TWIN), "in Kaui the team now has live and test data", k2);
const lcust = await http("POST", "/v1/customers", { key: LK, body: { externalKey: "real-" + run, name: "Real Buyer", email: `real-${run}@example.et` } });
const lsub = await http("POST", "/v1/subscriptions", { key: LK, body: { customerId: lcust.data.id, planName: "basic-monthly" } });
ok(lsub.status === 201 && !lsub.data.payWith?.includes("sandbox"), "a live sale never offers the test wallet", lsub.data.payWith);

// ---- roll the test key ----
const rl = await http("POST", `/dev/api/key-requests/${ap.data.id}/roll`, { token: tok, body: { overlap: "now", env: "test" } });
ok(rl.status === 200 && /^birtu_test_/.test(rl.data.key ?? "") && rl.data.env === "test", "Get a new test key", rl.data);
ok((await http("GET", "/v1/me", { key: TK })).status === 401 && (await http("GET", "/v1/me", { key: rl.data.key })).status === 200, "old test key stopped (now), new one works");
ok((await http("GET", "/v1/me", { key: LK })).status === 200, "rolling the test key does not touch the live key");

// ---- a rejected app loses its test key ----
const tok2 = (await http("POST", "/dev/api/signup", { body: { email: `sbx2-${run}@example.et`, name: "Sandbox Two", organization: "Sandbox two", password: "Sandbox-tester-2" } })).data.token;
const ap2 = await http("POST", "/dev/api/apps", { token: tok2, body: { name: "Sbx two " + run, projectId: PID, purpose: "A second app that INSA will reject" } });
const TK2 = (await http("POST", `/dev/api/key-requests/${ap2.data.id}/reveal`, { token: tok2, body: { env: "test" } })).data.key;
ok((await http("GET", "/v1/me", { key: TK2 })).status === 200, "second team's test key works");
ok((await http("POST", `/admin/api/key-requests/${ap2.data.id}/reject`, { token: staffTok, body: { note: "Not an INSA product team" } })).status === 200, "INSA rejects the second app");
ok((await http("GET", "/v1/me", { key: TK2 })).status === 401, "the rejected app's test key stops");
ok((await http("POST", `/dev/api/key-requests/${ap2.data.id}/test-key`, { token: tok2 })).status === 409, "a rejected app cannot get a test key");

// ---- an app whose test key is gone (e.g. made before sandbox existed) gets one with Get a test key ----
const tid = (await http("GET", "/admin/api/keys?project=" + TWIN, { token: staffTok })).data.keys.find((k) => k.prefix === rl.data.prefix)?.id;
ok((await http("POST", `/admin/api/keys/${tid}/revoke?project=` + TWIN, { token: staffTok })).status === 200, "INSA revokes the test key");
const again = await http("POST", `/dev/api/key-requests/${ap.data.id}/test-key`, { token: tok });
ok(again.status === 200 && again.data.test?.ready === true, "Get a test key makes a new one", again.data.test);
ok(/^birtu_test_/.test((await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok, body: { env: "test" } })).data.key ?? ""), "and it is shown once");

// ---- a test key cannot reach the real product ----
ok((await http("GET", "/v1/customers/" + lcust.data.id, { key: rl.data.key })).status >= 400, "a test key cannot see real buyers");

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
