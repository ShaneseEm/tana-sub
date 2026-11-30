// Demo and end-to-end test of the four plan types, using Meet Debo as the example product (development only).
//   node scripts/plan-types-demo.mjs
// 1. Creates the product "Meet Debo (demo)" and a sandbox key for its team (kept in scripts/.meetdebo-key.txt)
// 2. Adds its plans through the developer API: flat, per user (with minimum users), add-ons, pay per use
// 3. Starts a small webhook receiver on :9912 and registers it
// 4. Sells Business Standard for 200 users + 2 extra videobridges, pays with the test wallet,
//    then checks the webhooks, the features, 250 users, an add-on bought later, and pay-per-use records.
// Needs the gateway in demo mode on :8000 (ALLOW_INSECURE_WEBHOOKS=true).
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const HERE = dirname(fileURLToPath(import.meta.url));
const KEY_FILE = join(HERE, ".meetdebo-key.txt");
const PROJECT = "meetdebo";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what) => { console.log((cond ? "  ok   " : "  FAIL ") + what); if (!cond) failed++; };
const http = async (method, path, { body, headers = {}, token } = {}) => {
  const r = await fetch(GW + path, { method, redirect: "manual",
    headers: { ...(body !== undefined && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const t = await r.text();
  let data; try { data = JSON.parse(t); } catch { data = t; }
  return { status: r.status, data };
};

// ---- 1. product and key (admin side) ----
console.log("1. INSA admin: product and API key");
const [tok] = execFileSync("node", [join(HERE, "admin-cli.mjs"), "tokens"], { encoding: "utf8" }).trim().split(" ");
const list = await http("GET", "/admin/api/projects", { token: tok });
if (!(list.data ?? []).some((p) => p.id === PROJECT)) {
  const c = await http("POST", "/admin/api/projects", { token: tok, body: { id: PROJECT, name: "Meet Debo (demo)", sellerName: "INSA - Meet Debo", sellerTin: "0000123456", invoiceCode: "DEBO", internal: true } });
  ok(c.status === 201, "product Meet Debo (demo) created");
}
let key = existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8").trim() : "";
if (!key || (await http("GET", "/v1/me", { headers: { "X-Api-Key": key } })).status !== 200) {
  const k = await http("POST", "/admin/api/keys?project=" + PROJECT, { token: tok, body: { integrator: "meetdebo-team", env: "sandbox", reason: "plan types demo" } });
  key = k.data.key;
  writeFileSync(KEY_FILE, key + "\n");
}
ok(key.startsWith("birtu_"), "sandbox key for meetdebo-team: " + key.slice(0, 18) + "...");
const api = (method, path, body) => http(method, path, { headers: { "X-Api-Key": key }, body });

// ---- 2. plans (developer side) ----
console.log("2. Developer: plans");
const PLANS = [
  { plan: "debo-individual-monthly", type: "flat", product: "Individual", billingPeriod: "MONTHLY", price: 100,
    description: "One person", features: { max_participants: 100, waiting_room: true, erga_integration: false, ai_assistant: false } },
  { plan: "debo-starter-monthly", type: "per_user", product: "Business Starter", billingPeriod: "MONTHLY", price: 150, minQuantity: 50,
    description: "From 50 users", features: { max_participants: 200, waiting_room: true, erga_integration: true, ai_assistant: false } },
  { plan: "debo-standard-monthly", type: "per_user", product: "Business Standard", billingPeriod: "MONTHLY", price: 250, minQuantity: 200,
    description: "From 200 users", features: { max_participants: 300, waiting_room: true, erga_integration: true, ai_assistant: false } },
  { plan: "debo-plus-monthly", type: "per_user", product: "Business Plus", billingPeriod: "MONTHLY", price: 300, minQuantity: 500,
    description: "From 500 users", features: { max_participants: 1000, waiting_room: true, erga_integration: true, ai_assistant: true } },
  { plan: "debo-extra-videobridge", type: "addon", product: "Extra videobridge", billingPeriod: "MONTHLY", price: 5000,
    description: "Example price", features: { videobridges: 1, max_participants: 100 } },
  { plan: "debo-ai", type: "addon", product: "AI assistant", billingPeriod: "MONTHLY", price: 1000,
    description: "Example price", features: { ai_assistant: true } },
  { plan: "debo-recording-gb", type: "usage", product: "Cloud recording", billingPeriod: "MONTHLY", price: 0, unit: "gb", unitPrice: 5,
    description: "Pay per GB stored, example price", features: { cloud_recording: true } },
];
const have = (await api("GET", "/v1/plans")).data.plans ?? [];
for (const p of PLANS) {
  if (have.some((h) => h.plan === p.plan)) continue;
  const r = await api("POST", "/v1/plans", p);
  ok(r.status === 201, `plan ${p.plan} (${p.type}) added` + (r.status === 201 ? "" : ": " + JSON.stringify(r.data)));
}
const plans = (await api("GET", "/v1/plans")).data.plans;
const std = plans.find((p) => p.plan === "debo-standard-monthly");
ok(std?.type === "per_user" && std.minQuantity === 200 && std.pricePer === "users" && std.features.erga_integration === true, "GET /v1/plans shows type, minimum users and features");
ok((await api("POST", "/v1/plans", { plan: "debo-bad", type: "per_user", product: "Bad", price: 0 })).status === 400, "a per-user plan without a price is refused");
ok((await api("POST", "/v1/plans", { plan: "debo-bad2", type: "addon", product: "Individual", price: 10 })).status === 400, "an add-on cannot reuse a main plan's name");

// ---- 3. webhook receiver ----
console.log("3. Developer: webhook");
const got = [];
const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { got.push(JSON.parse(b)); } catch {} res.end("ok"); }); }).listen(9912);
const wh = await api("PUT", "/v1/webhook", { url: "http://127.0.0.1:9912/billing/webhooks" });
ok(wh.status === 200, "webhook registered (http is allowed in demo mode only)");
const waitFor = async (pred, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const e = got.find(pred); if (e) return e; await sleep(300); } return undefined; };

// ---- 4. a sale: Business Standard, 200 users, 2 extra videobridges ----
console.log("4. Sale: Business Standard x 200 users + 2 extra videobridges");
const run = Date.now().toString(36);
const cust = await api("POST", "/v1/customers", { externalKey: "org-" + run, name: "Demo Ministry " + run, email: `it-${run}@example.et` });
ok(cust.status === 201, "customer created");
const cid = cust.data.id;
ok((await api("POST", "/v1/subscriptions", { customerId: cid, planName: "debo-standard-monthly", quantity: 100 })).status === 400, "100 users is refused: Business Standard needs at least 200");
const sale = await api("POST", "/v1/subscriptions", { customerId: cid, planName: "debo-standard-monthly", quantity: 200, addons: [{ plan: "debo-extra-videobridge", quantity: 2 }] });
ok(sale.status === 201 && sale.data.quantity === 200 && sale.data.addons.length === 1, "subscription + add-on created" + (sale.status === 201 ? "" : ": " + JSON.stringify(sale.data)));
ok(sale.data.invoice?.amountDue === 250 * 200 + 2 * 5000, `one invoice: 250 x 200 + 2 x 5000 = 60000 ETB (got ${sale.data.invoice?.amountDue})`);
const subId = sale.data.id, bridgeId = sale.data.addons[0]?.id;

// pay with the test wallet
const start = await api("POST", `/v1/invoices/${sale.data.invoice.id}/pay`, { channel: "sandbox", returnUrl: "https://meetdebo.example/done" });
const ref = String(start.data.redirectUrl ?? "").split("/").pop();
await http("POST", "/sandbox-provider/" + ref, { body: "action=pay", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
const act = await waitFor((e) => e.type === "subscription.activated" && e.data?.subscriptionId === subId);
ok(act?.data.plan === "debo-standard-monthly" && act.data.quantity === 200 && act.data.features?.max_participants === 300, "webhook subscription.activated: plan, quantity 200 and features");
const actB = await waitFor((e) => e.type === "subscription.activated" && e.data?.subscriptionId === bridgeId);
ok(actB?.data.type === "addon" && actB.data.quantity === 2 && actB.data.addonOf === subId, "webhook subscription.activated for the add-on: quantity 2, addonOf the main subscription");

let ent = await api("GET", `/v1/customers/${cid}/entitlements`);
ok(ent.data.access === "full" && ent.data.features.max_participants === 300 + 2 * 100 && ent.data.features.videobridges === 2, `entitlements: features added up (max_participants ${ent.data.features?.max_participants}, videobridges ${ent.data.features?.videobridges})`);

// more users
console.log("5. 50 more users, then an AI add-on bought later");
const more = await api("POST", `/v1/subscriptions/${subId}/quantity`, { quantity: 250 });
ok(more.status === 200 && more.data.previousQuantity === 200, "quantity 200 -> 250" + (more.status === 200 ? "" : ": " + JSON.stringify(more.data)));
ok(more.data.invoice && more.data.invoice.amountDue > 0 && more.data.invoice.amountDue <= 50 * 250, `extra invoice for the rest of this month only (${more.data.invoice?.amountDue} ETB)`);
const qc = await waitFor((e) => e.type === "subscription.quantity_changed" && e.data?.subscriptionId === subId);
ok(qc?.data.quantity === 250 && qc.data.previousQuantity === 200, "webhook subscription.quantity_changed 200 -> 250");
ok((await api("POST", `/v1/subscriptions/${subId}/quantity`, { quantity: 150 })).status === 400, "going below the plan's minimum (200) is refused");
const ai = await api("POST", `/v1/subscriptions/${subId}/addons`, { plan: "debo-ai" });
ok(ai.status === 201 && ai.data.addonOf === subId, "AI assistant add-on added to the running subscription");

// pay per use
console.log("6. Pay per use: cloud recording per GB");
const c2 = await api("POST", "/v1/customers", { externalKey: "rec-" + run, name: "Recording user " + run, email: `rec-${run}@example.et` });
const rec = await api("POST", "/v1/subscriptions", { customerId: c2.data.id, planName: "debo-recording-gb" });
ok(rec.status === 201 && rec.data.invoice === null, "pay-per-use plan starts with nothing to pay now");
const recAct = await waitFor((e) => e.type === "subscription.activated" && e.data?.subscriptionId === rec.data.id);
ok(recAct?.data.type === "usage", "webhook subscription.activated at once (billed at the end of the month)");
const u1 = await api("POST", "/v1/usage", { subscriptionId: rec.data.id, amount: 12, id: "upload-" + run + "-1" });
const u1again = await api("POST", "/v1/usage", { subscriptionId: rec.data.id, amount: 12, id: "upload-" + run + "-1" });
await api("POST", "/v1/usage", { subscriptionId: rec.data.id, amount: 3, id: "upload-" + run + "-2" });
ok(u1.status === 201 && u1again.data.duplicate === true, "usage recorded; the same id sent twice counts once");
const total = await api("GET", "/v1/usage/" + rec.data.id);
ok(total.data.total === 15 && total.data.cost === 75, `usage this month: ${total.data.total} gb = ${total.data.cost} ETB so far`);
ok((await api("POST", "/v1/usage", { subscriptionId: subId, amount: 1, id: "x-" + run })).status === 400, "usage on a non pay-per-use plan is refused");

srv.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll plan-type checks passed");
console.log(`Developer portal: ${GW}/dev/   key: scripts/.meetdebo-key.txt`);
process.exit(failed ? 1 : 0);
