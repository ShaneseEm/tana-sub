// End-to-end test of the phase 2-4 features against a running stack.
//
//   node scripts/platform-test.mjs [base-url]          default http://127.0.0.1:8001
//
// The gateway under test must run with PUBLIC_URL pointing at itself (the test wallet sends its notifications there).
// Kill Bill, platform-db and the normal gateway on :8000 must be running. There are no buyer pages: the test sells and pays through /v1.
// The test creates its own staff users directly in the database (they enrol 2FA through the real sign-in).
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-in is 10 a minute)
import { createHmac, randomBytes, scryptSync } from "node:crypto";
import { execFileSync } from "node:child_process";

const BASE = process.argv[2] ?? "http://127.0.0.1:8001";
const PROJECT = process.env.PROJECT ?? "insa-demo";
const run = Date.now().toString(36);
let failures = 0;
const ok = (cond, what, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${what}${extra ? "  " + extra : ""}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- helpers ----
async function http(method, path, { token, body, headers = {}, raw = false } = {}) {
  const res = await fetch(BASE + path, {
    method, redirect: "manual",
    headers: { ...(body !== undefined && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  if (raw) return res;
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
const admin = (method, path, token, body) => http(method, "/admin/api" + path + (path.includes("?") ? "&" : "?") + "project=" + PROJECT, { token, body });

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b32 = (s) => { let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
const totp = (secret, offset = 0) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = createHmac("sha1", b32(secret)).update(msg).digest(); const o = h[h.length - 1] & 15;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0");
};
const hash = (pw) => { const salt = randomBytes(16); return `scrypt$16384$8$1$${salt.toString("base64")}$${scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 }).toString("base64")}`; };
const sql = (q) => execFileSync("docker", ["exec", "-i", "subscription-platform-db-1", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8" }).trim();

/** Signs in a never-enrolled user: password -> enrolment secret -> code. */
async function signIn(username, password) {
  const a = await http("POST", "/admin/api/login", { body: { username, password } });
  if (a.data.step !== "enroll") throw new Error("expected enrolment for " + username + ": " + JSON.stringify(a.data).slice(0, 200));
  let b = await http("POST", "/admin/api/login", { body: { username, password, code: totp(a.data.secret) } });
  // Waiting for the sign-in limit (patient-fetch) can outlive the 30-second code: sign in with a new one.
  if (!b.data.token && b.data.error?.code === "bad_credentials") { await new Promise((r) => setTimeout(r, 31_000)); b = await http("POST", "/admin/api/login", { body: { username, password, code: totp(a.data.secret) } }); }
  if (!b.data.token) throw new Error("sign-in failed for " + username + ": " + JSON.stringify(b.data));
  return b.data.token;
}

// ---- 1. staff, 2FA, roles ----
const PW = "Test-password-" + run + "1";
const root = `qa-root-${run}`;
sql(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ('${root}', 'QA root', 'super_admin', '${hash(PW)}')`);
const step1 = await http("POST", "/admin/api/login", { body: { username: root, password: PW } });
ok(step1.data.step === "enroll" && /^[A-Z2-7]{32}$/.test(step1.data.secret) && step1.data.qr?.startsWith("data:image/png"), "first sign-in asks to enrol 2FA (QR + secret), no session yet");
const noCode = await http("POST", "/admin/api/login", { body: { username: root, password: PW, code: "000000" } });
ok(noCode.status === 401, "wrong 2FA code is refused");
const rootTok = (await http("POST", "/admin/api/login", { body: { username: root, password: PW, code: totp(step1.data.secret) } })).data.token;
ok(!!rootTok, "password + code gives a session");

const mk = async (username, role) => {
  const r = await admin("POST", "/users", rootTok, { username, displayName: username, role, password: PW });
  if (r.status !== 201) throw new Error("create user: " + JSON.stringify(r.data));
  return signIn(username, PW);
};
const fin1 = await mk(`qa-fin1-${run}`, "finance");
const fin2 = await mk(`qa-fin2-${run}`, "finance");
const root2 = await mk(`qa-root2-${run}`, "super_admin");
const auditor = await mk(`qa-aud-${run}`, "auditor");
const support = await mk(`qa-sup-${run}`, "support");
ok((await admin("GET", "/audit", auditor)).status === 200, "auditor can read the audit log");
ok((await admin("POST", "/plans", auditor, { planId: "x-" + run, product: "X", billingPeriod: "MONTHLY", price: 1 })).status === 403, "auditor cannot change plans");
ok((await admin("GET", "/users", fin1)).status === 403, "finance cannot manage staff");
ok((await admin("POST", "/customers/00000000-0000-0000-0000-000000000000/extend-grace", fin1, { days: 1, reason: "test" })).status === 403, "finance cannot extend grace (support task)");

const victim = `qa-lock-${run}`;
sql(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ('${victim}', 'QA lock', 'support', '${hash(PW)}')`);
let last;
for (let i = 0; i < 5; i++) last = await http("POST", "/admin/api/login", { body: { username: victim, password: "wrong-password-123" } });
const afterLock = await http("POST", "/admin/api/login", { body: { username: victim, password: PW } });
ok(last.status === 423 && afterLock.status === 423, "5 wrong passwords lock the account, even the right password is refused");

// ---- 2. a test plan with no trial (price 100 ETB) ----
const planId = `qa-${run}-monthly`;
const created = await admin("POST", "/plans", rootTok, { planId, product: "QA" + run, billingPeriod: "MONTHLY", price: 100, trialDays: 0 });
ok(created.status === 201, "test plan created and published to Kill Bill", planId);

// ---- 3. the product's server sells a plan through the API (there are no buyer pages) ----
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(1000); } return false; };
const kr0 = await admin("POST", "/keys", rootTok, { integrator: "qa-shop-" + run, env: "sandbox", reason: "QA sale" });
const SK = { "X-API-Key": kr0.data.key };
async function newBuyer(n, headers = SK) {
  const c = await http("POST", "/v1/customers", { headers, body: { externalKey: `qa${n}-${run}`, name: "QA Buyer " + run, email: `qa${n}-${run}@example.et`, tin: "0012345678", phone: "+251911000000" } });
  const sub = await http("POST", "/v1/subscriptions", { headers, body: { customerId: c.data.id, planName: planId } });
  return { id: c.data.id, sub };
}
for (const path of ["/shop/", "/c/api/" + PROJECT + "/info", "/pay/api/abcdefghijkl"]) ok((await http("GET", path)).status === 404, "no buyer page: " + path);
const b1 = await newBuyer(1);
ok(b1.sub.status === 201 && b1.sub.data.invoice?.amountDue === 100 && b1.sub.data.payWith?.join() === "sandbox", "the product's server sells the plan: invoice of 100.00 ETB, test wallet offered", JSON.stringify(b1.sub.data));
const inv1Id = b1.sub.data.invoice.id;
const me1 = { data: { id: b1.id } };

// ---- 5. pay through the sandbox provider (redirect, signed notification, re-query) ----
ok((await http("POST", `/v1/invoices/${inv1Id}/pay`, { headers: SK, body: { channel: "sandbox" } })).status === 400, "pay needs the product's returnUrl");
const start = await http("POST", `/v1/invoices/${inv1Id}/pay`, { headers: SK, body: { channel: "sandbox", returnUrl: "https://qa.example/done" } });
ok(start.data.status === "redirect" && start.data.redirectUrl.includes("/sandbox-provider/"), "pay gives the provider's page to send the buyer to");
const ref = start.data.redirectUrl.split("/").pop();
const forged = await http("POST", "/payments/notify/sandbox", { body: JSON.stringify({ ref, status: "paid" }), headers: { "Content-Type": "application/json", "x-sandbox-signature": "00" } });
ok(forged.status === 401, "a notification with a bad signature is rejected");
ok(sql(`SELECT status FROM checkouts WHERE provider_ref = '${ref}'`) === "pending", "still pending: nothing is paid without the provider");
const paid = await http("POST", "/sandbox-provider/" + ref, { body: "action=pay", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
ok(paid.status === 303 && paid.headers.get("location") === "https://qa.example/done", "buyer pays on the provider page and goes back to the product's page");
await until(() => sql(`SELECT status FROM checkouts WHERE provider_ref = '${ref}'`) === "paid", 10000);
ok(sql(`SELECT status FROM checkouts WHERE provider_ref = '${ref}'`) === "paid", "after the signed notification and a status query, the checkout is paid");
const body = JSON.stringify({ ref, status: "paid" });
const sig = createHmac("sha256", process.env.SANDBOX_PROVIDER_SECRET ?? "sandbox-provider-secret").update(body).digest("hex");
const dup = await http("POST", "/payments/notify/sandbox", { body, headers: { "Content-Type": "application/json", "x-sandbox-signature": sig } });
ok(dup.data.outcome === "duplicate", "a duplicate notification changes nothing", dup.data.outcome);
let inv1 = {};
await until(async () => { inv1 = (await http("GET", `/v1/invoices/${inv1Id}`, { headers: SK })).data; return inv1.kind === "tax"; });
const kbPays = Number(sql(`SELECT count(*) FROM checkouts WHERE provider_ref = '${ref}' AND status = 'paid'`));
ok(inv1.amountDue === 0 && kbPays === 1, "buyer owes nothing and the payment was recorded once");
const tax1 = inv1.kind === "tax" ? inv1 : undefined;
ok(!!tax1 && tax1.buyerTin === "0012345678" && tax1.vatMinor === "1304", "tax invoice issued with the buyer's TIN and 15% VAT (13.04 of 100.00)", tax1?.number);
const pdf = await http("GET", `/v1/invoices/${inv1Id}/pdf`, { headers: SK, raw: true });
ok(pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, "the product downloads the invoice PDF");
// Kill Bill's payment event reaches the gateway asynchronously: wait for it.
await until(() => { const t = sql(`SELECT string_agg(type, ',') FROM events WHERE payload->>'customerId' = '${me1.data.id}'`) ?? ""; return /payment\.succeeded/.test(t) && /subscription\.activated/.test(t); });
// Tana never emails or texts buyers: the product does, after the webhook.
ok(sql(`SELECT count(*) FROM notifications WHERE kb_account_id = '${me1.data.id}'`) === "0", "no email or SMS sent to the buyer by Tana");
const ev = sql(`SELECT string_agg(type, ',' ORDER BY seq) FROM events WHERE payload->>'customerId' = '${me1.data.id}'`);
ok(/customer\.created/.test(ev) && /payment\.succeeded/.test(ev) && /subscription\.activated/.test(ev), "integrator events: customer.created, payment.succeeded, subscription.activated", ev);

// ---- 6. refund: one finance person, done at once ----
const sup = await admin("POST", "/invoices/" + tax1.id + "/credit-note", support, { reason: "QA refund test " + run, refund: true });
ok(sup.status === 403, "support cannot refund");
const ret = await admin("POST", "/invoices/" + tax1.id + "/credit-note", fin1, { reason: "QA refund test " + run, refund: true });
ok(ret.status === 201 && /^CRN-/.test(ret.data.creditNote ?? ""), "finance refunds at once: money back, credit note issued", JSON.stringify(ret.data));
const again2 = await admin("POST", "/invoices/" + tax1.id + "/credit-note", fin1, { reason: "QA refund test " + run, refund: true });
ok(again2.status === 409, "the same invoice cannot be refunded twice");
ok(sql(`SELECT status FROM sandbox_provider WHERE ref = '${ref}'`) === "refunded", "the money went back through the sandbox provider");
ok(sql(`SELECT count(*) FROM audit_log WHERE action = 'refund.done' AND detail->>'summary' LIKE '%${tax1.number}%'`) === "1", "the refund is in the audit log");

// ---- 7. bank transfer: one finance person confirms ----
// Bank transfer is for real customers only (a test key's customers can only use the test wallet): use a live key.
const lk = await admin("POST", "/keys", rootTok, { integrator: "qa-shop-live-" + run, env: "live", reason: "QA bank transfer" });
const LK = { "X-API-Key": lk.data.key };
const b2 = await newBuyer(2, LK);
ok(b2.sub.data.payWith?.includes("bank_transfer") && !b2.sub.data.payWith.includes("sandbox"), "a live customer is offered bank transfer, never the test wallet", JSON.stringify(b2.sub.data.payWith));
const inv2Id = b2.sub.data.invoice.id;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]).toString("base64");
const bt = await http("POST", `/v1/invoices/${inv2Id}/bank-transfer`, { headers: LK, body: { payerName: "QA Payer", bankReference: "FT" + run.toUpperCase(), proofName: "r.png", proofType: "image/png", proofBase64: png } });
ok(bt.status === 201, "the product uploads the buyer's bank transfer receipt", JSON.stringify(bt.data));
const fake = await http("POST", `/v1/invoices/${inv2Id}/bank-transfer`, { headers: LK, body: { payerName: "QA", bankReference: "FT1", proofName: "r.png", proofType: "image/png", proofBase64: Buffer.from("not an image at all, just text that pretends to be one....................................................................................").toString("base64") } });
ok(fake.status === 400 || fake.status === 409, "a file that is not really a PNG is refused (or a transfer is already waiting)");
const trs = (await admin("GET", "/bank-transfers", fin1)).data;
const tr = trs.find((x) => x.reference === "FT" + run.toUpperCase());
ok((await http("GET", `/v1/invoices/${inv2Id}`, { headers: LK })).data.amountDue > 0, "not paid before finance confirms");
const req = await admin("POST", "/bank-transfers/" + tr.id + "/confirm", fin1, { reason: "Seen on CBE statement " + run });
ok(req.status === 200 && req.data.status === "done", "finance checked the proof and confirmed the transfer", JSON.stringify(req.data));
ok(await until(async () => (await http("GET", `/v1/invoices/${inv2Id}`, { headers: LK })).data.amountDue === 0, 10000), "the invoice is paid at once");
ok((await admin("POST", "/bank-transfers/" + tr.id + "/confirm", fin1, { reason: "twice " + run })).status >= 400, "a transfer cannot be confirmed twice");

// ---- 8. price change: done at once ----
const before = (await admin("GET", "/plans", fin1)).data.find((p) => p.plan === planId).price;
const pc = await admin("POST", "/plans/" + planId + "/price", fin1, { price: 120, reason: "QA price test" });
const after = (await admin("GET", "/plans", fin1)).data.find((p) => p.plan === planId).price;
ok(pc.status === 200 && before === 100 && after === 120, "price changes from 100 to 120 at once", JSON.stringify(pc.data));

// ---- 9. API key issuance (immediate, no second approver); then the integrator API ----
ok((await admin("POST", "/keys", fin2, { integrator: "qa-nope-" + run, env: "sandbox" })).status === 403, "finance cannot create a key");
const kr = await admin("POST", "/keys", rootTok, { integrator: "qa-backend-" + run, env: "sandbox", reason: "QA key test", rateLimitPerMin: 300 });
const key = kr.data.key;
ok(kr.status === 201 && /^birtu_test_/.test(key ?? ""), "key created and shown at once");
ok(sql(`SELECT count(*) FROM audit_log WHERE action = 'key.issued' AND object = 'key:${kr.data.prefix}'`) === "1", "key creation is in the audit log");
const K = { "X-API-Key": key };
const meK = await http("GET", "/v1/me", { headers: K });
ok(meK.status === 200 && meK.data.key.rateLimitPerMin === 300, "integrator self-service view (/v1/me)");
const idem = { ...K, "Idempotency-Key": "qa-idem-" + run };
const cust = { externalKey: "qa-ext-" + run, name: "QA Integrator Customer", email: `qa3-${run}@example.et` };
const i1 = await http("POST", "/v1/customers", { headers: idem, body: cust });
const i2 = await http("POST", "/v1/customers", { headers: idem, body: cust });
const i3 = await http("POST", "/v1/customers", { headers: idem, body: { ...cust, name: "Other" } });
ok(i1.status === 201 && i2.status === 201 && i2.headers.get("idempotent-replayed") === "true" && i2.data.id === i1.data.id && i3.status === 422, "Idempotency-Key: replay returns the first answer, a different body is refused");
const sub = await http("POST", "/v1/subscriptions", { headers: K, body: { customerId: i1.data.id, planName: planId } });
ok(sub.status === 201 && sub.data.invoice?.amountDue === 120 && Array.isArray(sub.data.payWith) && !("checkoutUrl" in sub.data), "POST /v1/subscriptions returns the first invoice (new price 120) and the payment methods");
await sleep(500);
const keyId = kr.data.keyId;
ok(Number(sql(`SELECT count(*) FROM api_calls WHERE key_id = '${keyId}'`)) >= 4, "every API call is logged");

// ---- 10. grace policy editor ----
const g = (await admin("GET", "/grace", rootTok)).data;
const changed = JSON.parse(JSON.stringify(g.policy)); changed.stages.LIMITED.day = 8;
const bad = JSON.parse(JSON.stringify(g.policy)); bad.stages.SUSPENDED.day = 3;
ok((await admin("PUT", "/grace", rootTok, bad)).status === 400, "grace stages must start in order (day 3 suspension refused)");
const save = await admin("PUT", "/grace", rootTok, changed);
ok(save.status === 200 && save.data.policy.stages.LIMITED.day === 8, "grace policy saved and uploaded to Kill Bill");
await admin("PUT", "/grace", rootTok, g.policy);

// ---- 11. reports, dashboard, audit chain ----
const today = new Date().toISOString().slice(0, 10);
const vatCsv = await http("GET", `/admin/api/reports/vat?project=${PROJECT}&from=2026-01-01&to=${today}&format=csv`, { token: fin1, raw: true });
ok(vatCsv.status === 200 && (await vatCsv.text()).startsWith("Month,Tax invoices"), "VAT report as CSV");
const vatPdf = await http("GET", `/admin/api/reports/vat?project=${PROJECT}&from=2026-01-01&to=${today}&format=pdf`, { token: fin1, raw: true });
ok(vatPdf.status === 200 && Buffer.from(await vatPdf.arrayBuffer()).subarray(0, 4).toString() === "%PDF", "VAT report as PDF");
const ov = await admin("GET", "/overview", auditor);
ok(ov.status === 200 && typeof ov.data.dashboard.activeSubscriptions === "number", "dashboard numbers", JSON.stringify({ active: ov.data.dashboard.activeSubscriptions, churn: ov.data.dashboard.churn30d, overdue: ov.data.dashboard.overdue.customers }));
const verify = await admin("GET", "/audit/verify", auditor);
ok(verify.data.ok === true && verify.data.checked > 10, "audit chain verifies", JSON.stringify(verify.data));
const tamper = (() => { try { sql(`UPDATE audit_log SET actor = 'mallory' WHERE id = (SELECT max(id) FROM audit_log)`); return "changed"; } catch { return "refused"; } })();
ok(tamper === "refused", "the database refuses to edit an audit row");

// ---- clean up what would otherwise act on later tests ----
await admin("POST", "/plans/" + planId + "/retire", rootTok, { retired: true });

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
