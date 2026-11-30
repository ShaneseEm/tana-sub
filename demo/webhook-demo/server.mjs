// DEMO PRODUCT BACKEND: a pretend product (like Debo's server) that receives Tana webhooks, with a web page.
// Use it to try the whole webhook flow on your own computer, no other software needed (Node only):
//   node demo/webhook-demo/server.mjs            then open http://127.0.0.1:9911
//   Webhook URL to give Tana (Kaui > Developer tools > 1. Webhook):   http://127.0.0.1:9911/webhooks
// (The gateway must run with ALLOW_INSECURE_WEBHOOKS=true to accept an http:// address on your computer.)
//
// What it does, like a real backend should:
//   - checks the X-Signature with the signing secret (pasted on the page) and refuses old timestamps
//   - handles each event once (same event id again = "already handled", still answers 200)
//   - keeps a customer list: who has access, on which plan, with which features
// Buttons on the page make it misbehave, to see what Tana and the team pages do:
//   Working (200)  |  Broken (answers HTTP 500)  |  Slow (no answer for 15 s: the gateway gives up after 10 s)  |
//   Offline (closes the connection, as if the server were down)
// Like a real product it also EMAILS ITS OWN CUSTOMERS when something happens (welcome, new bill, payment late, access
// paused, payment received, ...): Tana never writes to buyers, the product does. Sent to the fake mail box
// (scripts/smtp-sink.mjs, inbox http://127.0.0.1:8025). And it has a TIME MACHINE: it moves Kill Bill's clock
// forward through the gateway (practice only: the gateway must run with ALLOW_TEST_CLOCK=true), to see what
// happens when a subscription period ends.
// Settings and what it received are kept in demo/webhook-demo/state.json (delete it to start fresh).
import { createServer } from "node:http";
import { connect } from "node:net";
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT ?? process.argv[2] ?? 9911);
const STATE_FILE = process.env.DEMO_STATE_FILE ?? join(dirname(fileURLToPath(import.meta.url)), "state.json");
const GW = (process.env.GW_URL ?? "http://127.0.0.1:8000").replace(/\/$/, "");
const SMTP = { host: process.env.DEMO_SMTP_HOST ?? "127.0.0.1", port: Number(process.env.DEMO_SMTP_PORT ?? 2525) };
const PRODUCT = process.env.DEMO_PRODUCT_NAME ?? "Demo product";
const FROM = process.env.DEMO_FROM ?? "no-reply@demo-product.example";
const MODES = { working: "Working", broken: "Broken (HTTP 500)", slow: "Slow (15 s)", offline: "Offline" };

let state = { secret: process.env.WEBHOOK_SECRET ?? "", mode: "working", log: [], customers: {}, seen: [], emails: [] };
try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) }; } catch { /* first start */ }
if (process.env.WEBHOOK_SECRET) state.secret = process.env.WEBHOOK_SECRET;
state.emails ??= [];
const save = () => { try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch (e) { console.error("could not save state:", e.message); } };

function record(entry) {
  state.log.unshift({ at: new Date().toISOString(), ...entry });
  state.log = state.log.slice(0, 300);
  save();
  console.log(`${entry.result.padEnd(10)} ${entry.answer ?? ""}  ${entry.type ?? ""}  ${entry.note ?? ""}`);
}

/** What the product does with each event: here, it only updates who has access. */
const ACCESS = {
  "subscription.activated": "active", "subscription.renewed": "active", "subscription.resumed": "active",
  "subscription.upgraded": "active", "subscription.downgraded": "active", "subscription.quantity_changed": "active",
  "subscription.past_due": "late (still has access)", "subscription.suspended": "NO ACCESS (suspended)", "subscription.cancelled": "NO ACCESS (cancelled)",
};
function apply(event) {
  const d = event.data ?? {};
  if (!d.customerId) return;
  const c = state.customers[d.customerId] ?? { customerId: d.customerId };
  if (ACCESS[event.type]) {
    c.access = ACCESS[event.type];
    if (d.plan) c.plan = d.plan;
    if (d.quantity !== undefined) c.quantity = d.quantity;
    if (d.features) c.features = d.features;
    if (d.trial !== undefined) c.trial = d.trial;
  }
  if (event.type.startsWith("payment.")) c.lastPayment = event.type.replace("payment.", "") + (d.amount ? ` ${d.amount} ${d.currency ?? ""}` : "");
  if (event.type === "invoice.issued") c.lastInvoice = d.invoiceNumber ?? d.number ?? d.invoiceId ?? "issued";
  if (event.type === "customer.created") { c.name = d.name; c.email = d.email; c.externalKey = d.externalKey; }
  c.lastEvent = event.type; c.updatedAt = new Date().toISOString();
  state.customers[d.customerId] = c;
  void emailCustomer(event, c);
}

// ---- the product writes to its own customers (Tana never does) ----
const money = (minor, cur) => (Number(minor) / 100).toLocaleString("en", { minimumFractionDigits: 2 }) + " " + (cur || "ETB");
function customerMessage(type, d, c) {
  const hi = `Hello ${c.name || "there"},\n\n`, bye = `\n\nThe ${PRODUCT} team`;
  switch (type) {
    case "subscription.activated": return [`Welcome to ${PRODUCT}`, `${hi}Your ${d.plan ?? ""} plan is active${d.trial ? " (free trial: you are billed when it ends)" : ""}. Enjoy!${bye}`];
    case "invoice.issued": return [`Your ${PRODUCT} bill ${d.number ?? ""}`, `${hi}Your bill ${d.number ?? ""} for ${money(d.totalMinor, d.currency)} is ready. Please pay it to keep using ${PRODUCT}.${bye}`];
    case "payment.succeeded": return [`Payment received, thank you`, `${hi}We received your payment. Your plan continues.${bye}`];
    case "payment.failed": return [`Your payment did not go through`, `${hi}Your payment did not go through. Please try again, or use another way to pay.${bye}`];
    case "subscription.renewed": return [`Your ${PRODUCT} plan is renewed`, `${hi}Your ${d.plan ?? ""} plan was renewed for another period. Thank you!${bye}`];
    case "subscription.past_due":
      return d.stage === "LIMITED"
        ? [`Reminder: your ${PRODUCT} bill is a week late`, `${hi}Your bill is 7 days late, so some features are limited now. Pay it to get everything back; after 14 days your access is paused.${bye}`]
        : [`Your ${PRODUCT} bill is late`, `${hi}Your bill is past its due date. You still have full access for now: please pay it soon.${bye}`];
    case "subscription.suspended": return [`Your ${PRODUCT} access is paused`, `${hi}Your bill is 14 days late, so your access is paused. Pay it and everything comes back at once.${bye}`];
    case "subscription.resumed": return [`Welcome back: your ${PRODUCT} access is on again`, `${hi}Thank you for paying. Your access is back.${bye}`];
    case "subscription.cancelled": return [`Your ${PRODUCT} subscription has ended`, `${hi}Your subscription has ended${d.reason === "requested" ? " as you asked" : " because the bill was not paid for 30 days"}. You are welcome back any time.${bye}`];
    case "subscription.upgraded": return [`Your ${PRODUCT} plan is upgraded`, `${hi}You are now on ${d.plan ?? "the new plan"}.${bye}`];
    case "subscription.downgraded": return [`Your ${PRODUCT} plan has changed`, `${hi}You are now on ${d.plan ?? "the new plan"}.${bye}`];
    default: return null;
  }
}
async function emailCustomer(event, c) {
  const m = customerMessage(event.type, event.data ?? {}, c);
  if (!m) return;
  const entry = { at: new Date().toISOString(), to: c.email || null, subject: m[0], because: event.type, sent: false, error: null };
  if (!c.email) entry.error = "no email known for this customer (it was made before the demo saw its customer.created)";
  else try { await sendMail(c.email, m[0], m[1]); entry.sent = true; } catch (e) { entry.error = "mail box not reachable (" + e.message + "): start scripts/smtp-sink.mjs"; }
  state.emails.unshift(entry); state.emails = state.emails.slice(0, 200); save();
  console.log(`EMAIL     ${entry.sent ? "sent" : "NOT sent"}  ${entry.to ?? "-"}  ${m[0]}`);
}
/** A tiny SMTP client (no packages needed): one email to the fake mail box. */
function sendMail(to, subject, text) {
  return new Promise((resolve, reject) => {
    const body = [`From: ${PRODUCT} <${FROM}>`, `To: ${to}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", ...text.split("\n").map((l) => (l.startsWith(".") ? "." + l : l))].join("\r\n");
    const steps = ["HELO demo-product", `MAIL FROM:<${FROM}>`, `RCPT TO:<${to}>`, "DATA", body + "\r\n.", "QUIT"];
    const sock = connect(SMTP.port, SMTP.host); let i = 0, buf = "";
    sock.setTimeout(5000, () => { sock.destroy(); reject(new Error("timeout")); });
    sock.on("error", reject);
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      if (!buf.endsWith("\n")) return;
      const code = Number(buf.slice(0, 3)); buf = "";
      if (code >= 400) { sock.destroy(); return reject(new Error("mail server said " + code)); }
      if (i < steps.length) sock.write(steps[i++] + "\r\n"); else { sock.end(); resolve(); }
    });
    sock.on("close", () => { if (i >= steps.length) resolve(); });
  });
}

function receive(req, res, body) {
  const reply = (code, text) => { res.writeHead(code, { "Content-Type": "text/plain" }); res.end(text); };
  let event = null;
  try { event = JSON.parse(body); } catch { /* checked below */ }
  const base = { id: event?.id, type: event?.type, data: event?.data };

  if (state.mode === "offline") { record({ ...base, result: "offline", note: "connection closed (pretending the server is down)" }); return req.socket.destroy(); }
  if (state.mode === "broken") { record({ ...base, result: "broken", answer: 500, note: "pretending the server has a bug" }); return reply(500, "demo: broken on purpose"); }
  if (state.mode === "slow") {
    record({ ...base, result: "slow", note: "waiting 15 s before answering (Tana gives up after 10 s)" });
    return setTimeout(() => { try { reply(200, "too late"); } catch { /* gone */ } }, 15_000);
  }

  // 1. Is it really from Tana? (signature over "<timestamp>.<body>" with the signing secret)
  if (!state.secret) { record({ ...base, result: "refused", answer: 401, note: "no signing secret pasted on the demo page yet" }); return reply(401, "no signing secret set"); }
  const ts = Number(req.headers["x-timestamp"]);
  const given = String(req.headers["x-signature"] ?? "").replace(/^sha256=/, "");
  const expected = createHmac("sha256", state.secret).update(`${ts}.${body}`).digest("hex");
  const a = Buffer.from(given, "hex"), b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) { record({ ...base, result: "refused", answer: 401, note: "bad signature: wrong signing secret (or not from Tana)" }); return reply(401, "bad signature"); }
  // 2. Not an old message played again
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) { record({ ...base, result: "refused", answer: 401, note: "timestamp older than 5 minutes" }); return reply(401, "stale"); }
  if (!event?.id || !event?.type) { record({ ...base, result: "refused", answer: 400, note: "not a Tana event" }); return reply(400, "bad event"); }
  // 3. Each event once (Tana may send the same one again after a timeout)
  if (state.seen.includes(event.id)) { record({ ...base, result: "duplicate", answer: 200, note: "already handled: nothing done again" }); return reply(200, "already handled"); }
  // 4. Do the work, THEN answer 2xx
  apply(event);
  state.seen.unshift(event.id); state.seen = state.seen.slice(0, 2000);
  record({ ...base, result: "ok", answer: 200, note: event.type === "webhook.test" ? "test event: the connection works" : "handled" });
  reply(200, "ok");
}

/** The time machine: asks the gateway to move Kill Bill's clock (practice only). */
async function clock(res, b) {
  try {
    const r = await fetch(GW + "/dev/api/test-clock", b ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) } : {});
    if (r.status === 404) return json(res, 200, { off: true, message: "The time machine is off: start the gateway with ALLOW_TEST_CLOCK=true (practice only)." });
    return json(res, r.status, await r.json());
  } catch (e) { return json(res, 200, { off: true, message: "Tana (the gateway) is not reachable at " + GW }); }
}

function json(res, code, v) { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(v)); }

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; if (body.length > 1_000_000) req.destroy(); });
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    if (req.method === "POST" && url.pathname === "/webhooks") return receive(req, res, body);
    // The demo page and its small API (only on this computer).
    if (req.method === "GET" && url.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(PAGE); }
    if (req.method === "GET" && url.pathname === "/api/clock") return clock(res, null);
    if (req.method === "GET" && url.pathname === "/api/state")
      return json(res, 200, { mode: state.mode, modes: MODES, secretSet: !!state.secret, secretHint: state.secret ? state.secret.slice(0, 10) + "..." : "", log: state.log, customers: Object.values(state.customers), emails: state.emails, port: PORT });
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      let b = {}; try { b = JSON.parse(body || "{}"); } catch { /* empty */ }
      if (url.pathname === "/api/mode" && MODES[b.mode]) { state.mode = b.mode; save(); console.log("MODE      " + MODES[b.mode]); return json(res, 200, { ok: true }); }
      if (url.pathname === "/api/secret") { state.secret = String(b.secret ?? "").trim(); save(); return json(res, 200, { ok: true }); }
      if (url.pathname === "/api/clear") { state.log = []; state.customers = {}; state.seen = []; state.emails = []; save(); return json(res, 200, { ok: true }); }
      if (url.pathname === "/api/clock") return clock(res, b);
    }
    json(res, 404, { error: "not found" });
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Demo product backend: open http://127.0.0.1:${PORT}`);
  console.log(`Webhook URL for Tana:  http://127.0.0.1:${PORT}/webhooks`);
  console.log(`Mode: ${MODES[state.mode]}${state.secret ? "" : "   (paste the signing secret on the page)"}`);
});

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Demo product backend</title>
<style>
  :root { --bg:#f5f7fa; --card:#fff; --ink:#101828; --muted:#667085; --line:#e4e7ec; --ok:#067647; --okbg:#ecfdf3; --bad:#b42318; --badbg:#fef3f2; --warn:#b54708; --warnbg:#fffaeb; --acc:#155eef; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); }
  header { background:#0b3b5b; color:#fff; padding:14px 20px; display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  header b { font-size:17px; } header .sub { opacity:.75; }
  main { max-width:1150px; margin:0 auto; padding:16px; display:grid; gap:14px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
  h2 { font-size:15px; margin:0 0 10px; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  code, .mono { font-family: ui-monospace, Consolas, monospace; font-size:12.5px; }
  .url { background:#f2f4f7; padding:6px 10px; border-radius:6px; user-select:all; }
  input { flex:1; min-width:240px; padding:7px 9px; border:1px solid var(--line); border-radius:6px; font:inherit; }
  button { padding:7px 12px; border:1px solid var(--line); background:#fff; border-radius:6px; font:inherit; cursor:pointer; }
  button.primary { background:var(--acc); color:#fff; border-color:var(--acc); }
  .modes button.on { outline:2px solid var(--ink); font-weight:600; }
  .m-working { background:var(--okbg); color:var(--ok); } .m-broken, .m-offline { background:var(--badbg); color:var(--bad); } .m-slow { background:var(--warnbg); color:var(--warn); }
  .grid { display:grid; grid-template-columns: 1fr 1fr; gap:14px; } @media (max-width: 820px) { .grid { grid-template-columns:1fr; } }
  table { width:100%; border-collapse:collapse; } th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; font-size:12.5px; } .wrap { overflow-x:auto; }
  .pill { display:inline-block; padding:1px 8px; border-radius:99px; font-size:12px; font-weight:600; white-space:nowrap; }
  .r-ok { background:var(--okbg); color:var(--ok); } .r-duplicate { background:#eff8ff; color:#175cd3; }
  .r-refused, .r-broken, .r-offline { background:var(--badbg); color:var(--bad); } .r-slow { background:var(--warnbg); color:var(--warn); }
  .muted { color:var(--muted); } .small { font-size:12.5px; }
  p.now { padding:8px 12px; border-radius:6px; font-size:14px; }
  .a-active { color:var(--ok); font-weight:600; } .a-no { color:var(--bad); font-weight:600; } .a-late { color:var(--warn); font-weight:600; }
  ol { margin:4px 0 0; padding-left:20px; } li { margin:3px 0; }
  details summary { cursor:pointer; color:var(--acc); } pre { white-space:pre-wrap; word-break:break-all; margin:4px 0 0; font-size:12px; }
  .tag { display:inline-block; background:#f2f4f7; border-radius:4px; padding:0 6px; margin:1px; font-size:12px; }
</style></head>
<body>
<header><b>Demo product backend</b><span class="sub">a pretend product server that receives Tana webhooks</span></header>
<main>
  <div class="card">
    <h2>1. Connect it to Tana</h2>
    <ol>
      <li>In Kaui (teams site) open <b>Developer tools &gt; 1. Webhook</b> and save this URL:
        <span class="url mono" id="hook-url"></span></li>
      <li>Copy the <b>Signing secret</b> shown there and paste it here:
        <div class="row" style="margin-top:6px"><input id="secret" type="password" placeholder="paste the signing secret" autocomplete="off">
        <button class="primary" id="save-secret">Save</button><span id="secret-state" class="small muted"></span></div></li>
      <li>Click <b>Send a test webhook</b> in Kaui. A green <span class="pill r-ok">ok</span> line appears below.</li>
    </ol>
  </div>

  <div class="card">
    <h2>2. How this server behaves now</h2>
    <div class="row modes" id="modes"></div>
    <p id="mode-help" style="margin:10px 0 0"></p>
  </div>

  <div class="card">
    <h2>3. Time machine <span class="muted small">(practice only: what happens when a subscription period ends)</span></h2>
    <div class="row"><span>Today in Kill Bill: <b id="kb-today">...</b></span>
      <button data-days="1">+1 day</button><button data-days="7">+7 days</button><button data-days="14">+14 days</button><button data-days="31">+1 month</button>
      <button id="clock-reset">Back to the real today</button><span id="clock-msg" class="small muted"></span></div>
    <p class="small muted" style="margin:8px 0 0">Try: make a test sale (monthly plan), do not pay, then move time. Expect, each as a webhook and an email to
      the customer: <b>+1 month</b> new bill (invoice.issued) &rarr; 1 day late: <b>past due</b> &rarr; 7 days: <b>limited</b> &rarr;
      14 days: <b>suspended</b> (access paused) &rarr; 30 days: <b>cancelled</b>. A plan with a free trial sends its first bill when the trial ends.
      Kill Bill's clock is one for all products: click <b>Back to the real today</b> when you are done.</p>
  </div>

  <div class="card"><div class="row" style="justify-content:space-between"><h2>Emails this product sent to its customers</h2>
      <a class="small" href="http://127.0.0.1:8025" target="_blank" rel="noopener">open the inbox &rarr;</a></div>
    <div class="wrap"><table><thead><tr><th>Time</th><th>To</th><th>Subject</th><th>Because of</th><th></th></tr></thead><tbody id="emails"></tbody></table></div>
    <p class="small muted">Tana never writes to buyers: it tells the product by webhook, and the product writes to its own customers, in its own words.</p></div>

  <div class="grid">
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Customers (what the product knows)</h2></div>
      <div class="wrap"><table><thead><tr><th>Customer</th><th>Access</th><th>Plan</th><th>Features</th><th>Last</th></tr></thead><tbody id="customers"></tbody></table></div>
      <p class="small muted">Filled only from webhooks: if webhooks stop, this list is out of date. That is why the team is warned.</p></div>
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Webhooks received</h2><button id="clear">Clear all</button></div>
      <div class="wrap"><table><thead><tr><th>Time</th><th>Result</th><th>Event</th><th>What happened</th></tr></thead><tbody id="log"></tbody></table></div></div>
  </div>
</main>
<script>
const HELP = {
  working: "Checks the signature, handles each event once, answers 200. Tana marks the webhook delivered.",
  broken: "Answers HTTP 500 to every webhook. Tana retries again and again; after a while Kaui shows the team a warning (and emails a live app's team).",
  slow: "Does not answer for 15 seconds. Tana waits 10 seconds, counts it as failed, and retries later.",
  offline: "Closes the connection, as if the server were switched off. Same as Broken for Tana.",
};
const $ = (id) => document.getElementById(id);
const el = (t, txt, cls) => { const e = document.createElement(t); if (txt != null) e.textContent = txt; if (cls) e.className = cls; return e; };
const td = (x) => { const c = el("td"); if (x instanceof Node) c.append(x); else c.textContent = x ?? ""; return c; };
const post = (p, b) => fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b || {}) });
let current = null;
async function load() {
  const s = await (await fetch("/api/state")).json();
  $("hook-url").textContent = location.origin + "/webhooks";
  $("secret-state").textContent = s.secretSet ? "saved (" + s.secretHint + ")" : "not set yet";
  if (current !== s.mode) {
    current = s.mode;
    $("modes").replaceChildren(...Object.entries(s.modes).map(([k, label]) => { const b = el("button", label, "m-" + k + (k === s.mode ? " on" : "")); b.onclick = async () => { await post("/api/mode", { mode: k }); current = null; load(); }; return b; }));
    // Make the current mode impossible to miss: a coloured line "This server is now: ...".
    const now = el("b", "This server is now: " + s.modes[s.mode] + ". ");
    $("mode-help").className = "now m-" + s.mode;
    $("mode-help").replaceChildren(now, document.createTextNode(HELP[s.mode] + (s.mode === "working" ? "" : " Click Working to fix it.")));
  }
  showEmails(s);
  const custs = s.customers.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  $("customers").replaceChildren(...(custs.length ? custs.map((c) => {
    const acc = el("span", c.access || "-", /^active/.test(c.access) ? "a-active" : /^NO/.test(c.access || "") ? "a-no" : "a-late");
    const f = el("div"); for (const [k, v] of Object.entries(c.features || {})) f.append(el("span", v === true ? k : k + ": " + v, "tag"));
    return el("tr").appendChild(td(el("span", (c.name ? c.name + " · " : "") + (c.email || c.customerId.slice(0, 8) + "..."), c.email ? "" : "mono"))).parentNode.appendChild(td(acc)).parentNode
      .appendChild(td((c.plan || "") + (c.quantity > 1 ? " x" + c.quantity : "") + (c.trial ? " (trial)" : ""))).parentNode.appendChild(td(f)).parentNode
      .appendChild(td(el("span", (c.lastEvent || "") + (c.lastPayment ? " · payment " + c.lastPayment : ""), "small"))).parentNode;
  }) : [el("tr").appendChild(td(el("span", "No customers yet. Make a test sale in Kaui > Developer tools > 3. Test a sale.", "muted"))).parentNode]));
  $("log").replaceChildren(...(s.log.length ? s.log.slice(0, 120).map((l) => {
    const ev = el("div"); ev.append(el("div", l.type || "(not a Tana event)", "mono"));
    if (l.data) { const d = el("details"); d.append(el("summary", "data", "small"), el("pre", JSON.stringify(l.data, null, 2))); ev.append(d); }
    const r = el("tr"); r.append(td(new Date(l.at).toLocaleTimeString()), td(el("span", l.result + (l.answer ? " " + l.answer : ""), "pill r-" + l.result)), td(ev), td(el("span", l.note || "", "small")));
    return r;
  }) : [el("tr").appendChild(td(el("span", "Nothing received yet.", "muted"))).parentNode]));
}
// emails the product sent
function showEmails(s) {
  $("emails").replaceChildren(...((s.emails || []).length ? s.emails.slice(0, 60).map((m) => {
    const r = el("tr"); r.append(td(new Date(m.at).toLocaleTimeString()), td(m.to || "-"), td(m.subject), td(el("span", m.because, "mono")),
      td(el("span", m.sent ? "sent" : "not sent", "pill " + (m.sent ? "r-ok" : "r-refused"))));
    if (m.error) r.title = m.error;
    return r;
  }) : [el("tr").appendChild(td(el("span", "No emails yet. Make a test sale: the customer gets a welcome email.", "muted"))).parentNode]));
}
// time machine
async function clockCall(body) {
  $("clock-msg").textContent = body ? "moving time (Kill Bill works through every day: up to a minute)..." : "";
  document.querySelectorAll("[data-days], #clock-reset").forEach((b) => { b.disabled = !!body; });
  try {
    const r = await (body ? post("/api/clock", body) : fetch("/api/clock")).then((x) => x.json());
    $("kb-today").textContent = r.today || "-";
    $("clock-msg").textContent = r.off ? r.message : r.error ? r.error.message : body ? "done: webhooks and emails follow in a few seconds" : "";
  } finally { document.querySelectorAll("[data-days], #clock-reset").forEach((b) => { b.disabled = false; }); }
}
document.querySelectorAll("[data-days]").forEach((b) => { b.onclick = () => clockCall({ days: Number(b.dataset.days) }); });
$("clock-reset").onclick = () => { if (confirm("Move Kill Bill back to the real date?")) clockCall({ reset: true }); };
clockCall(null); setInterval(() => clockCall(null).catch(() => {}), 30000);

$("save-secret").onclick = async () => { await post("/api/secret", { secret: $("secret").value }); $("secret").value = ""; load(); };
$("clear").onclick = async () => { if (confirm("Forget all received webhooks and customers?")) { await post("/api/clear"); load(); } };
load(); setInterval(load, 2000);
</script>
</body></html>`;
