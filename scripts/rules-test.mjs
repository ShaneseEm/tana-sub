// New rules and tools, against the running gateway, on the QA lab product (settings put back at the end):
//  - POST /v1/keys/roll (an app makes a new API key), the old key's overlap;
//  - one customer per email by default, several when the admin allows it (Products > Settings);
//  - one active subscription per plan per customer by default, also for two requests at the same moment; allowed on request;
//  - the delivery rating on Jobs (team and admin).
//   node scripts/rules-test.mjs
import "./patient-fetch.mjs";
import { execFileSync } from "node:child_process";
import { qaProduct } from "./qa-product.mjs";
const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 300))); if (!c) failed++; };
const call = async (method, path, { body, headers } = {}) => {
  const r = await fetch(GW + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const [staffTok] = execFileSync("node", ["scripts/admin-cli.mjs", "tokens"], { encoding: "utf8" }).trim().split(/\s+/);
const staff = { Authorization: "Bearer " + staffTok };
const pid = await qaProduct(GW, staffTok);
const run = Date.now().toString(36);
const setRules = (body) => call("POST", `/admin/api/projects/${pid}/settings`, { body, headers: staff });

// a team with an app made in My apps: a live key (approved) and a test key
const email = `rules-${run}@example.et`;
const tok = (await call("POST", "/dev/api/signup", { body: { email, name: "Rules Tester", organization: "Rules team " + run, password: "Rules-tester-pw-123" } })).data.token;
const dev = { Authorization: "Bearer " + tok };
const app = (await call("POST", "/dev/api/apps", { body: { name: `Rules ${run}`, projectId: pid, purpose: "Testing the new rules and key roll" }, headers: dev })).data;
await call("POST", `/admin/api/key-requests/${app.id}/approve`, { body: {}, headers: staff });
const liveKey = (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { headers: dev })).data.key;
let testKey = (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { body: { env: "test" }, headers: dev })).data.key;
ok(/^birtu_live_/.test(liveKey ?? "") && /^birtu_test_/.test(testKey ?? ""), "set-up: an app with a live and a test key");
const K = (k) => ({ "X-API-Key": k });

try {
  // ---------------- key roll ----------------
  const bad = await call("POST", "/v1/keys/roll", { body: { overlap: "2d" }, headers: K(testKey) });
  ok(bad.status === 400, "roll: an unknown overlap is refused", bad);
  const rolled = await call("POST", "/v1/keys/roll", { body: { overlap: "1h" }, headers: K(testKey) });
  const newTest = rolled.data.key;
  ok(rolled.status === 200 && /^birtu_test_/.test(newTest ?? "") && newTest !== testKey && rolled.data.oldKey?.worksUntil, "roll: a new test key, shown once, the old one until a time", rolled.data);
  ok((await call("GET", "/v1/me", { headers: K(newTest) })).status === 200 && (await call("GET", "/v1/me", { headers: K(testKey) })).status === 200, "roll: both keys work during the overlap");
  const now = await call("POST", "/v1/keys/roll", { body: { overlap: "now" }, headers: K(newTest) });
  ok(now.status === 200 && (await call("GET", "/v1/me", { headers: K(newTest) })).status === 401 && (await call("GET", "/v1/me", { headers: K(now.data.key) })).status === 200,
    "roll with overlap now: the old key stops at once, the new one works");
  testKey = now.data.key;
  const adminKey = (await call("POST", `/admin/api/keys?project=${pid}`, { body: { integrator: "rules-admin-" + run, env: "sandbox", reason: "rules test" }, headers: staff })).data.key;
  ok((await call("POST", "/v1/keys/roll", { body: {}, headers: K(adminKey) })).status === 409, "roll: a key an admin issued by hand is refused (409)");

  // ---------------- one customer per email (default), several when allowed ----------------
  await setRules({ allowDuplicateEmails: false, allowSameSubscription: false });
  const mail = `buyer-${run}@example.et`;
  const c1 = await call("POST", "/v1/customers", { body: { externalKey: "r1-" + run, name: "Rules Buyer", email: mail }, headers: K(liveKey) });
  const c2 = await call("POST", "/v1/customers", { body: { externalKey: "r2-" + run, name: "Rules Buyer", email: mail }, headers: K(liveKey) });
  ok(c1.status === 201 && c2.status === 409 && c2.data.error?.code === "email_taken", "default: a second customer with the same email is refused (email_taken)", c2.data);
  const set = await setRules({ allowDuplicateEmails: true });
  ok(set.status === 200 && set.data.allowDuplicateEmails === true, "admin: Allow several customers with the same email", set.data);
  const c3 = await call("POST", "/v1/customers", { body: { externalKey: "r3-" + run, name: "Rules Buyer", email: mail }, headers: K(liveKey) });
  ok(c3.status === 201 && c3.data.id !== c1.data.id, "allowed: a second customer with the same email is created", c3.data);
  const twin = (await call("GET", "/admin/api/projects", { headers: staff })).data;
  const tw = (Array.isArray(twin) ? twin : twin.projects ?? []).find((p) => p.testOf === pid);
  ok(!tw || tw.allowDuplicateEmails === true, "the product's TEST copy follows the same rule");
  await setRules({ allowDuplicateEmails: false });
  ok((await setRules({ allowDuplicateEmails: "yes" })).status === 400, "admin: the setting must be true or false");

  // ---------------- one active subscription per plan per customer ----------------
  const cust = c1.data.id;
  const s1 = await call("POST", "/v1/subscriptions", { body: { customerId: cust, planName: "qa-monthly" }, headers: K(liveKey) });
  const s2 = await call("POST", "/v1/subscriptions", { body: { customerId: cust, planName: "qa-monthly" }, headers: K(liveKey) });
  ok(s1.status === 201 && s2.status === 409 && s2.data.error?.code === "already_subscribed" && s2.data.error.subscriptionId === s1.data.id,
    "default: buying the same plan again is refused (already_subscribed, with the existing id)", s2.data);
  const c4 = (await call("POST", "/v1/customers", { body: { externalKey: "r4-" + run, name: "Race Buyer", email: `race-${run}@example.et` }, headers: K(liveKey) })).data.id;
  const both = await Promise.all([1, 2].map(() => call("POST", "/v1/subscriptions", { body: { customerId: c4, planName: "qa-monthly" }, headers: K(liveKey) })));
  ok(both.filter((r) => r.status === 201).length === 1 && both.filter((r) => r.status === 409).length === 1, "two purchases at the same moment: one starts, the other is refused", both.map((r) => r.status));
  await setRules({ allowSameSubscription: true });
  const s3 = await call("POST", "/v1/subscriptions", { body: { customerId: cust, planName: "qa-monthly" }, headers: K(liveKey) });
  ok(s3.status === 201 && s3.data.id !== s1.data.id, "allowed: the same plan can be bought again", s3.data.error ?? s3.status);
  await setRules({ allowSameSubscription: false });
  await call("POST", `/v1/subscriptions/${s1.data.id}/cancel`, { body: { at: "now" }, headers: K(liveKey) });
  await call("POST", `/v1/subscriptions/${s3.data.id}/cancel`, { body: { at: "now" }, headers: K(liveKey) });
  const s4 = await call("POST", "/v1/subscriptions", { body: { customerId: cust, planName: "qa-monthly" }, headers: K(liveKey) });
  ok(s4.status === 201, "after cancelling, the customer can buy the plan again", s4.data.error ?? s4.status);

  // ---------------- delivery rating on Jobs ----------------
  const tenant = execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", `SELECT cfg->>'kbTenantKey' FROM product_configs WHERE id = '${pid}'`], { encoding: "utf8" }).trim();
  const tj = await call("GET", "/team/api/jobs", { headers: { "X-Kaui-Secret": process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret", "X-Kaui-User": email, "X-Kaui-Tenant": tenant } });
  const aj = await call("GET", `/admin/api/ops/jobs?project=${pid}`, { headers: staff });
  const r1 = tj.data.webhooks?.rating, r2 = aj.data.webhooks?.rating;
  ok(tj.status === 200 && r1 && "rate" in r1 && /Excellent|Good|Fair|Poor|No webhooks yet/.test(r1.label), `team Jobs: delivery rating (${r1?.rate ?? "–"}% ${r1?.label})`, r1);
  ok(aj.status === 200 && r2 && typeof r2.delivered === "number" && typeof r2.failed === "number", `admin Jobs: delivery rating (${r2?.rate ?? "–"}% ${r2?.label})`, r2);
} finally {
  await setRules({ allowDuplicateEmails: false, allowSameSubscription: false });
}
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
