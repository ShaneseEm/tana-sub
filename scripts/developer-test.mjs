// Product team flow: sign up -> create an app (a request to INSA) -> INSA approves (as Kaui would) -> the key (live,
// the only kind) is shown once -> team dashboard. Also: no buyer pages exist, and the gateway trusts Kaui's INSA pages
// only with the shared secret.
//   GW_URL=http://127.0.0.1:8001 node scripts/developer-test.mjs
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const ok = (cond, what, extra) => { console.log((cond ? "PASS " : "FAIL ") + what + (cond || extra === undefined ? "" : "  -> " + JSON.stringify(extra))); if (!cond) failed++; };
const http = async (method, path, { body, token, key, headers } = {}) => {
  const r = await fetch(GW + path, { method, redirect: "manual", headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...(key ? { "X-API-Key": key } : {}), ...(headers ?? {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, location: r.headers.get("location") ?? "", data: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36);
const email = `dev-${run}@example.et`;

// ---- public pages; no buyer pages ----
ok((await fetch(GW + "/docs/")).status === 404 && (await fetch(GW + "/portal")).status === 404, "the API port has no pages (docs are on the system's site)");
ok(/\/docs$/.test((await (await fetch(GW + "/")).json()).docs ?? ""), "the API root says where the docs are");
for (const p of ["/shop/", "/c/api/insa-demo/info", "/pay/api/abcdefghijkl"]) ok((await http("GET", p)).status === 404, "no buyer page: " + p);

// ---- admin = Kaui: the gateway trusts Kaui's INSA pages only with the shared secret ----
const kauiSecret = process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret";
ok((await http("GET", "/admin/api/me", { headers: { "X-Kaui-User": "admin" } })).status === 401, "a Kaui user name without the secret is refused");
ok((await http("GET", "/admin/api/me", { headers: { "X-Kaui-User": "admin", "X-Kaui-Secret": "guess" } })).status === 401, "a wrong secret is refused");
const km = await http("GET", "/admin/api/me", { headers: { "X-Kaui-User": "admin", "X-Kaui-Secret": kauiSecret, "X-Kaui-Tenant": "meetdebo" } });
ok(km.status === 200 && km.data.role === "super_admin" && km.data.project === "meetdebo", "Kaui's admin gets their role, and the product chosen in Kaui", km.data);
ok((await http("GET", "/admin/api/me", { headers: { "X-Kaui-User": "nobody-" + run, "X-Kaui-Secret": kauiSecret } })).status === 403, "a Kaui user who is not on the staff list gets nothing");
const old = await http("GET", "/portal/");
ok(old.status === 404, "the API port has no old /portal/ page (the admin pages are in Kaui)");

// ---- team account ----
ok((await http("POST", "/dev/api/signup", { body: { email, name: "Debo Dev", organization: "Debo team", password: "short" } })).status === 400, "weak password refused");
const su = await http("POST", "/dev/api/signup", { body: { email, name: "Debo Dev", organization: "Debo team", password: "Debo-developer-1" } });
ok(su.status === 201 && !!su.data.token, "team creates an account", su.data);
ok((await http("POST", "/dev/api/signup", { body: { email, name: "x y", organization: "Debo team", password: "Debo-developer-1" } })).status === 409, "same email cannot sign up twice");
ok((await http("POST", "/dev/api/login", { body: { email, password: "Wrong-password-1" } })).status === 401, "wrong password refused");
const li = await http("POST", "/dev/api/login", { body: { email, password: "Debo-developer-1" } });
ok(li.status === 200 && !!li.data.token, "team signs in");
const tok = li.data.token;
const products = (await http("GET", "/dev/api/products")).data.products;
ok(Array.isArray(products), "team sees the products INSA created", products);
ok(!products.some((p) => p.id === "insa-demo"), "test products are not offered to teams");
const pid = "insa-demo"; // INSA's test product: the test never touches a real product

// ---- an app = a request to INSA; no key until INSA approves (only live keys exist for teams) ----
ok((await http("POST", "/dev/api/apps", { body: { name: "x", projectId: pid, purpose: "something long enough" } })).status === 401, "creating an app needs sign-in");
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: "Debo web", projectId: "no-such-product", purpose: "Debo website sells plans" } })).status === 400, "only products INSA created");
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: "Debo web", projectId: pid, purpose: "short" } })).status === 400, "the app needs a description");
const appName = "Debo web " + run;
const ap = await http("POST", "/dev/api/apps", { token: tok, body: { name: appName, projectId: pid, purpose: "Debo website sells monthly plans to the public" } });
ok(ap.status === 201 && ap.data.status === "pending" && ap.data.env === "live" && !("key" in ap.data), "team creates an app: it waits for INSA, no key yet", ap.data);
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: appName, projectId: pid, purpose: "Debo website sells monthly plans to the public" } })).status === 409, "no second request while one waits");
const other = await http("POST", "/dev/api/signup", { body: { email: `other-${run}@example.et`, name: "Other Team", organization: "Other team", password: "Other-team-pass-1" } });
ok((await http("POST", "/dev/api/apps", { token: other.data.token, body: { name: appName, projectId: pid, purpose: "Trying to take Debo's app name" } })).status === 409, "another team cannot take the same app name");
ok((await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok })).status === 404, "no key before INSA approves");
ok((await http("GET", "/dev/api/kaui", { token: tok })).data.products?.length === 0, "no product in Kaui before INSA approves");
ok((await http("POST", "/dev/api/apps/" + ap.data.id + "/new-test-key", { token: tok })).status === 404, "there are no test keys any more");

// ---- INSA approves (as Kaui does); the key is shown once ----
const list = await http("GET", "/admin/api/key-requests?status=pending", { token: staffTok });
ok(list.status === 200 && list.data.requests.some((r) => r.id === ap.data.id && r.app === appName && r.developer.email === email), "INSA sees the request with the app and the team");
ok((await http("POST", `/admin/api/key-requests/${ap.data.id}/approve`, { token: tok, body: {} })).status === 401, "a team cannot approve itself");
const apv = await http("POST", `/admin/api/key-requests/${ap.data.id}/approve`, { token: staffTok, body: {} });
ok(apv.status === 200 && apv.data.approved, "INSA approves", apv.data);
ok((await http("POST", `/admin/api/key-requests/${ap.data.id}/approve`, { token: staffTok, body: {} })).status === 409, "cannot approve twice");
const rv = await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok });
ok(rv.status === 200 && /^birtu_live_/.test(rv.data.key ?? ""), "team sees its key (live)", rv.data);
ok((await http("POST", `/dev/api/key-requests/${ap.data.id}/reveal`, { token: tok })).status === 404, "the key is shown only once");
const key = rv.data.key;
const me = await http("GET", "/v1/me", { key });
ok(me.status === 200 && me.data.key.env === "live" && me.data.integrator === appName, "the key works on the API, as the app", me.data);
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: appName, projectId: pid, purpose: "Debo website sells monthly plans to the public" } })).status === 409, "an app with an active key cannot ask again");

// ---- selling with the key: real payment methods only ----
const plans = (await http("GET", "/v1/plans", { key })).data.plans ?? [];
const plan = plans.find((p) => p.type === "flat" && p.price > 0 && !p.retired);
if (!plan) console.log("SKIP sale: product " + pid + " has no paid flat plan");
else {
  const cust = await http("POST", "/v1/customers", { key, body: { externalKey: "u-" + run, name: "QA Buyer", email: `buyer-${run}@example.et` } });
  const sub = await http("POST", "/v1/subscriptions", { key, body: { customerId: cust.data.id, planName: plan.plan } });
  ok(sub.status === 201 && sub.data.invoice?.amountDue > 0 && !sub.data.payWith?.includes("sandbox") && !("checkoutUrl" in sub.data), "a sale gives an invoice and real payment methods only", sub.data);
  const inv = sub.data.invoice.id;
  ok((await http("POST", `/v1/invoices/${inv}/pay`, { key, body: { channel: "sandbox", returnUrl: "https://debo.example/done" } })).status === 400, "the test wallet cannot be used");
  ok((await http("POST", `/v1/invoices/${inv}/pay`, { key, body: { channel: "bank_transfer", returnUrl: "http://debo.example/done" } })).status === 400, "returnUrl must use https");
}

// ---- the team works in Kaui: only with an approved, active key ----
const kq = await http("GET", "/dev/api/kaui", { token: tok });
ok(kq.status === 200 && kq.data.username === email && kq.data.products.some((p) => p.id === pid) && /^https?:/.test(kq.data.url), "approval gives the team its product in Kaui", kq.data);
ok((await http("GET", `/dev/api/products/${pid}/overview`, { token: tok })).status === 404, "the old /dev/ dashboard is gone");
const keyId = (await http("GET", `/admin/api/keys?project=${pid}`, { token: staffTok })).data.keys.find((k) => k.prefix === key.split(".")[0]).id;
await http("POST", `/admin/api/keys/${keyId}/revoke?project=${pid}`, { token: staffTok, body: {} });
ok((await http("GET", "/dev/api/kaui", { token: tok })).data.products.length === 0, "after INSA revokes the key the product leaves Kaui");
ok((await http("GET", "/v1/me", { key })).status === 401, "a revoked key stops working");
const again = await http("POST", "/dev/api/apps", { token: tok, body: { name: appName, projectId: pid, purpose: "Lost the key, please give a new one" } });
ok(again.status === 201, "after a revoke the team can ask again for the same app");

// ---- one key per product ----
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: "Debo extra " + run, projectId: pid, purpose: "A second app for the same product" } })).status === 409, "no second app for a product while one waits");
await http("POST", `/admin/api/key-requests/${again.data.id}/reject`, { token: staffTok, body: { note: "automatic test" } });

// ---- rejected request ----
const ap2 = await http("POST", "/dev/api/apps", { token: tok, body: { name: "Debo mobile " + run, projectId: pid, purpose: "Debo mobile app goes live next week" } });
ok((await http("POST", `/admin/api/key-requests/${ap2.data.id}/reject`, { token: staffTok, body: { note: "Finish the webhook first" } })).status === 200, "INSA rejects with a reason");
const mine = (await http("GET", "/dev/api/key-requests", { token: tok })).data.requests;
ok(mine.find((r) => r.id === ap2.data.id)?.note === "Finish the webhook first", "team sees the reason");
ok((await http("POST", "/dev/api/apps", { token: tok, body: { name: "Debo mobile " + run, projectId: pid, purpose: "Webhook done, please approve" } })).status === 201, "team can ask again after a rejection");
// tidy: reject what this test left waiting
for (const r of (await http("GET", "/admin/api/key-requests?status=pending", { token: staffTok })).data.requests.filter((x) => x.developer.email === email))
  await http("POST", `/admin/api/key-requests/${r.id}/reject`, { token: staffTok, body: { note: "automatic test" } });

await http("POST", "/dev/api/logout", { token: tok });
ok((await http("GET", "/dev/api/me", { token: tok })).status === 401, "sign out ends the session");

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
