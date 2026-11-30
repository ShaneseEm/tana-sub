// "My product" pages for a product team inside Kaui. The page comes from the address (#overview, #subscribers, ...).
// Calls go to /team/api/..., which Kaui's server passes to Tana with the team's Kaui sign-in.
"use strict";
const $ = (id) => document.getElementById(id);
function el(tag, text, cls) { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; }
// Line icons (same style as the menu's): no emoji or symbol characters in the screens.
const ICONS = { check: '<path d="M20 6 9 17l-5-5"/>', x: '<path d="M18 6 6 18M6 6l12 12"/>', arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', chevron: '<path d="m6 9 6 6 6-6"/>', circleCheck: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>' };
function icon(name, cls) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); s.setAttribute("class", "i i-" + name + (cls ? " " + cls : ""));
  s.innerHTML = ICONS[name]; return s;
}
/** An icon and a text, side by side. */
function iconText(name, text, tag, cls) { const e = el(tag || "span", null, ("with-i " + (cls || "")).trim()); e.append(icon(name), document.createTextNode(text)); return e; }

function td(content, cls) { const c = el("td", null, cls); if (content instanceof Node) c.append(content); else c.textContent = content == null ? "" : String(content); return c; }
function tr(...cells) { const r = el("tr"); r.append(...cells); return r; }
function pill(text, kind) { return el("span", text, "pill " + kind); }
function emptyRow(body, cols, text) { const c = td(text, "empty"); c.colSpan = cols; body.replaceChildren(tr(c)); }
const day = (v) => (v ? new Date(v).toLocaleDateString() : "");

// A session that ended (Kaui answers with its sign-in page, or 401): open the sign-in page for the whole window.
function signedOut(r) { if (r.status === 401 || (r.redirected && /\/users\/sign_in/.test(r.url))) { window.top.location.href = "/users/sign_in?expired=1"; throw new Error("Your session ended. Please sign in again."); } }
const CSRF = (document.querySelector('meta[name="csrf-token"]') || {}).content || "";
async function post(path, body) {
  const r = await fetch("/team/api" + path, { method: "POST", credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": CSRF }, body: JSON.stringify(body || {}) });
  signedOut(r);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data.error && data.error.message) || "Could not save (" + r.status + ")");
  return data;
}
const when = (v) => (v ? new Date(v).toLocaleString() : "");
function stat(v, l, k) { const x = el("div", null, "kpi " + (k || "")); x.append(el("div", String(v), "v"), el("div", l, "l")); return x; }
function actionBtn(text, fn) { const b = el("button", text); b.type = "button"; b.addEventListener("click", async () => { b.disabled = true; try { await fn(); } catch (e) { $("error").textContent = e.message; } finally { b.disabled = false; } }); return b; }

async function api(path) {
  const r = await fetch("/team/api" + path, { headers: { Accept: "application/json" }, credentials: "same-origin" });
  signedOut(r);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data.error && data.error.message) || "Could not load (" + r.status + ")");
  return data;
}

let me = { currency: "ETB" };
let customers = [];
const money = (n, cur) => Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + (cur || me.currency);
const minor = (m) => money(Number(m || 0) / 100);
const PERIOD = { MONTHLY: "month", QUARTERLY: "3 months", ANNUAL: "year" };
const TYPE_LABEL = { flat: "Fixed price", per_user: "Per user", addon: "Add-on", usage: "Pay per use" };
const STAGE = { CLEAR: ["Paid up", "ok"], GRACE: ["Late (grace)", "wait"], LIMITED: ["Limited", "wait"], SUSPENDED: ["Suspended", "bad"], CANCELLED: ["Cancelled", "bad"] };

const pages = {
  async overview() {
    showStart();
    const d = await api("/overview");
    const kpi = (v, l) => { const k = el("div", null, "kpi"); k.append(el("div", v, "v"), el("div", l, "l")); return k; };
    $("kpis").replaceChildren(
      kpi(minor(d.revenueThisMonthMinor), "Revenue this month"),
      kpi(String(d.activeSubscriptions), "Active subscribers"),
      kpi(String(d.inTrial), "In free trial"),
      kpi(String(d.overdue.customers), "Late payers (" + minor(d.overdue.amountMinor) + ")"),
      kpi(d.churn30d.ratePct + "%", "Cancelled, last 30 days"),
      kpi(String(d.failedPayments30d), "Failed payments, 30 days"));
    const months = d.revenueByMonth || [];
    if (!months.length) { $("rev-chart").replaceChildren(el("p", "No paid invoices yet.", "muted")); return; }
    const max = Math.max(...months.map((m) => Number(m.grossMinor)), 1);
    $("rev-chart").replaceChildren(...months.map((m) => {
      const b = el("div", null, "bar"); const bar = el("i");
      bar.style.height = Math.max(2, (Number(m.grossMinor) / max) * 120) + "px";
      b.title = m.month + ": " + minor(m.grossMinor);
      b.append(el("span", Math.round(Number(m.grossMinor) / 100).toLocaleString()), bar, el("span", m.month));
      return b;
    }));
  },
  async subscribers() {
    customers = (await api("/customers")).customers;
    renderSubscribers();
  },
  async invoices() {
    const list = (await api("/invoices")).invoices;
    const body = $("inv-body");
    if (!list.length) return emptyRow(body, 6, "No invoices yet.");
    const kind = { tax: "VAT invoice", proforma: "Proforma", credit_note: "Credit note" };
    body.replaceChildren(...list.map((i) => {
      const pdf = el("a", "PDF"); pdf.href = "/team/api/invoices/" + i.id + "/pdf"; pdf.target = "_blank"; pdf.rel = "noopener";
      return tr(td(i.number), td(kind[i.kind] || i.kind), td(day(i.issuedAt)), td(i.buyerName), td(minor(i.totalMinor), "num"), td(pdf));
    }));
  },
  async payments() {
    if (!customers.length) customers = (await api("/customers")).customers;
    const names = new Map(customers.map((c) => [c.id, c.name]));
    const list = (await api("/payments")).payments;
    const body = $("pay-body");
    if (!list.length) return emptyRow(body, 5, "No payments yet.");
    const st = { SUCCESS: ["Received", "ok"], PENDING: ["Waiting", "wait"], PAYMENT_FAILURE: ["Failed", "bad"], PLUGIN_FAILURE: ["Failed", "bad"] };
    body.replaceChildren(...list.map((p) => {
      const [l, k] = st[p.status] || [p.status, "wait"];
      return tr(td(day(p.date)), td(names.get(p.accountId) || "—"), td(money(p.amount, p.currency), "num"), td(p.method || "—"), td(pill(l, k)));
    }));
  },
  async plans() {
    const list = (await api("/plans")).plans;
    const box = $("plans-cards");
    if (!list.length) { box.replaceChildren(el("div", "No plans yet. Add them in Developer tools > 2. Plans.", "card muted")); return; }
    const order = { flat: 0, per_user: 1, usage: 2, addon: 3 };
    list.sort((a, b) => (Number(a.retired) - Number(b.retired)) || ((order[a.kind] ?? 9) - (order[b.kind] ?? 9)) || (a.priceMinor - b.priceMinor));
    box.replaceChildren(...list.map((p) => priceCard({
      name: p.product || p.planId, id: p.planId, kind: p.kind, retired: p.retired, trialDays: p.trialDays, features: p.features, description: p.description,
      amountMinor: p.kind === "usage" ? p.unitPriceMinor : p.priceMinor, per: p.kind === "usage" ? "per " + (p.unit || "unit") : (p.kind === "per_user" ? "per user / " : "/ ") + (PERIOD[p.billingPeriod] || p.billingPeriod),
      note: p.kind === "usage" && p.priceMinor ? "plus " + minor(p.priceMinor) + " / " + (PERIOD[p.billingPeriod] || "month") : p.kind === "per_user" && p.minQuantity > 1 ? "at least " + p.minQuantity + " users" : "",
      currency: me.currency,
    })));
  },
};

/** First steps for a new product; the card goes away when they are all done. */
function showStart() {
  const s = me.start || {}, box = $("start");
  const steps = [
    [s.webhook, "Set your webhook URL", "Your server's address where Tana sends events (subscription.activated, payment.failed, ...).", "/team/apps?tools=webhook", "Set webhook URL"],
    [s.plans, "Add your plans", "What you sell, e.g. Basic monthly, Pro yearly.", "/team/apps?tools=plans", "Add plans"],
    [s.buyer, "Connect your website", "Your server creates the buyer and the subscription through the API, then sends the buyer to pay.", me.docsUrl, "API guide"],
    [s.paid, "First payment", "When a buyer pays you get subscription.activated: turn their access on. Then you email them yourself.", me.docsUrl + "#events", "Webhooks"],
  ];
  if (steps.every((x) => x[0])) { box.hidden = true; return; }
  const list = el("ol", null, "steps");
  for (const [done, title, how, url, label] of steps) {
    const li = el("li", null, done ? "done" : "");
    const head = el("div"); const b = el("b"); if (done) b.append(icon("check")); b.append(document.createTextNode(title)); head.append(b);
    if (!done) {
      const a = el("a", label); a.append(icon("arrow")); a.href = url;
      if (url.startsWith("/team/")) a.target = "_top"; else { a.target = "_blank"; a.rel = "noopener"; } // Kaui page or the public guide
      head.append(" ", a);
    }
    li.append(head, el("div", how, "muted small"));
    list.append(li);
  }
  box.replaceChildren(el("h2", "Getting started with " + me.product), el("p", "A few steps and your first buyers can pay. This card goes away when they are done.", "muted"), list);
  box.hidden = false;
}

/**
 * Live or test data? Says which one this page shows and, when the OTHER one has webhooks to look at (e.g. you sold with
 * your test key but are looking at live data), points there. Kaui's "Switch to test/live data" changes it.
 */
function otherDataNote(boxId, r) {
  const box = $(boxId); box.replaceChildren();
  const o = r.otherData;
  const here = r.env === "test" ? "TEST data (your test key: fake money)" : "LIVE data (your live key: real customers)";
  void here; // the top bar's Live mode / Sandbox switch shows which data this is
  const kind = boxId === "api-other" ? "calls" : boxId === "reports-other" ? "invoices" : "webhooks";
  const has = o && (kind === "calls" ? o.calls : kind === "invoices" ? o.invoices && !r.hereCount : (o.failed || o.retrying || o.waiting));
  if (has) {
    const n = el("div", null, "card note other-data-alert");
    const what = kind === "calls" ? o.calls + " API call(s) from your apps in the last 30 days"
      : kind === "invoices" ? o.invoices + " invoice(s)"
      : [o.failed ? o.failed + " failed webhook(s)" : "", o.retrying ? o.retrying + " being retried" : "", !o.failed && !o.retrying && o.waiting ? o.waiting + " waiting" : ""].filter(Boolean).join(", ");
    n.append(el("b", "Your " + (o.env === "test" ? "TEST" : "LIVE") + " data has " + what + ". "),
      document.createTextNode(" "));
    const go = el("a", o.env === "test" ? "Switch to test data" : "Switch to live data"); go.append(icon("arrow")); go.href = "/team/switch-data?page=" + (location.hash.slice(1).split(":")[0] || "overview"); go.target = "_top";
    n.append(go); box.append(n);
  }
}

/**
 * SANDBOX (gateway sandbox-receiver.ts): Tana's own test webhook server for an app. The team chooses how it
 * answers and sees every webhook it got: try Jobs, Retry and the warnings without a server of its own.
 */
const SBX_HELP = { accept: "checks the signature and answers HTTP 200: webhooks are delivered.", fail: "answers HTTP 500 to every webhook: they fail, Tana retries, then gives up (Retry them here).",
  slow: "does not answer for 15 s: Tana waits 10 s, counts it as failed and retries.", offline: "closes the connection, as if the server were switched off." };
async function sandboxPanels(apps) {
  const box = $("jobs-sandbox"); box.replaceChildren();
  for (const app of apps.filter((a) => a.sandbox)) {
    const st = await api("/sandbox?appId=" + encodeURIComponent(app.id));
    const card = el("div", null, "card sandbox-card");
    const head = el("div", null, "ops-head");
    head.append(el("h2", "Test webhook server: " + app.name), el("span", "SANDBOX", "pill wait"));
    card.append(head);
    const modes = el("div", null, "sbx-modes");
    for (const [m, label] of Object.entries(st.modes)) {
      const b = el("button", label, m === st.mode ? "primary" : ""); b.type = "button";
      b.addEventListener("click", async () => { try { await post("/sandbox/mode", { appId: app.id, mode: m }); await pages.jobs(); } catch (x) { $("error").textContent = x.message; } });
      modes.append(b);
    }
    card.append(el("b", "How it answers now: "), document.createTextNode(SBX_HELP[st.mode] || ""), modes);
    const t = el("table"); const th = el("thead"); th.append(tr(el("th", "Received"), el("th", "Event"), el("th", "Signature"), el("th", "It answered")));
    const tb = el("tbody");
    if (!st.received.length) tb.append(tr(td("Nothing received yet. Make a test sale (Developer tools > 3. Test a sale) or Retry a webhook below.", "muted")));
    for (const r of st.received.slice(0, 20)) tb.append(tr(td(when(r.at)), td(el("code", r.type || "?")), td(pill(r.signatureOk ? "correct" : "wrong", r.signatureOk ? "ok" : "bad")),
      td(pill(r.answer, /200/.test(r.answer) ? "ok" : "bad"))));
    t.append(th, tb);
    const wrap = el("div", null, "table-wrap"); wrap.append(t);
    const clear = el("button", "Clear the list", "link"); clear.type = "button";
    clear.addEventListener("click", async () => { await post("/sandbox/clear", { appId: app.id }); await pages.jobs(); });
    card.append(el("h3", "Webhooks it received (" + st.received.length + ")"), wrap, clear);
    box.append(card);
  }
}

/** A plan as a pricing card (like a subscription-plan page): name, big price, period, trial, features, status. */
function priceCard(c) {
  const card = el("article", null, "price-card" + (c.retired ? " retired" : ""));
  const top = el("div", null, "pc-top");
  top.append(el("span", c.name, "pc-name"), pill(c.retired ? "Retired" : TYPE_LABEL[c.kind] || c.kind, c.retired ? "bad" : c.kind === "addon" ? "wait" : "info"));
  const price = el("div", null, "pc-price");
  const amount = (Number(c.amountMinor || 0) / 100).toLocaleString(undefined, { minimumFractionDigits: Number(c.amountMinor || 0) % 100 ? 2 : 0, maximumFractionDigits: 2 });
  price.append(el("span", amount, "pc-amount"), el("span", c.currency || "ETB", "pc-cur"), el("span", c.per, "pc-per"));
  card.append(top, el("code", c.id, "pc-id"), price);
  if (c.trialDays > 0) card.append(iconText("clock", c.trialDays + "-day free trial", "span", "pc-trial"));
  if (c.note) card.append(el("div", c.note, "pc-note"));
  if (c.description) card.append(el("div", c.description, "muted small"));
  const feats = Object.entries(c.features || {});
  const ul = el("ul");
  if (!feats.length) ul.append(el("li", "Everything in " + c.name));
  for (const [k, v] of feats) { const li = el("li", v === true ? k.replace(/_/g, " ") : v === false ? k.replace(/_/g, " ") : k.replace(/_/g, " ") + ": " + v); if (v === false) li.className = "no"; ul.append(li); }
  card.append(ul);
  const foot = el("div", null, "pc-foot");
  foot.append(el("span", c.retired ? "Not sold to new buyers" : "On sale", "muted small"), pill(c.retired ? "Retired" : "On sale", c.retired ? "bad" : "ok"));
  card.append(foot);
  return card;
}

/** "Retry all": the result in words. */
function retryAllText(r) {
  if (!r.tried) return "Nothing to retry.";
  return "Sent " + r.tried + " again: " + r.delivered + " delivered" + (r.failed ? ", " + r.failed + " failed again" + (r.lastError ? " (" + r.lastError + ")" : "") : "") +
    (r.noUrl ? ", " + r.noUrl + " waiting for a URL" : "") + ".";
}
/** A "Needs attention" item: what, why, effect, what to do, and the items involved (like an incident in Stripe or Datadog). */
function attentionCard(a, act, result) {
  const c = el("div", null, "card ops-item ops-" + a.kind);
  const head = el("div", null, "ops-head"); head.append(el("b", a.title), act); c.append(head);
  const dl = el("dl", null, "ops-why");
  for (const [k, v] of [["Why", a.reason], ["Effect", a.effect], ["What to do", a.todo]]) if (v) dl.append(el("dt", k), el("dd", v));
  if (dl.children.length) c.append(dl); else c.append(el("div", a.detail, "muted small"));
  if (a.items && a.items.length) {
    const ul = el("ul", null, "ops-items");
    for (const i of a.items) { const li = el("li"); li.append(el("span", i.label)); if (i.detail) li.append(el("span", " \u2014 " + i.detail, "muted")); if (i.at) li.append(el("span", " \u00b7 " + when(i.at), "muted")); ul.append(li); }
    if (a.more) ul.append(el("li", "and " + a.more + " more", "muted"));
    c.append(ul);
  }
  if (result) c.append(result);
  return c;
}
/** Jobs > Details: the customer, where it is sent, the data, and every try (automatic and by hand). */
async function showDetails(id, row) {
  const d = await api("/webhooks/" + id);
  const cell = el("td"); cell.colSpan = 8;
  const box = el("div", null, "webhook-details");
  const facts = el("dl", null, "facts");
  for (const [k, v] of [["Event", d.type + "  (id " + d.id + ")"], ["Customer", d.customer ? [d.customer.name, d.customer.email, d.customer.externalKey && "your id " + d.customer.externalKey].filter(Boolean).join(" \u00b7 ") : "\u2014"],
    ["Sent to", d.sentTo || "no webhook URL yet"], ["Created", when(d.createdAt)], ["Next automatic try", d.nextAutomaticTry ? when(d.nextAutomaticTry) : d.status === "failed" ? "none: Tana gave up (use Retry)" : "\u2014"]])
    facts.append(el("dt", k), el("dd", v));
  const pre = el("pre", JSON.stringify(d.data, null, 2), "payload");
  const t = el("table"); const th = el("thead"); th.append(tr(el("th", "When"), el("th", "By"), el("th", "Result"), el("th", "Time")));
  const tb = el("tbody");
  if (!d.tries.length) tb.append(tr(td("No tries yet.", "muted")));
  for (const x of d.tries) tb.append(tr(td(when(x.at)), td(x.byHand ? "by hand (" + String(x.by || "").replace(/^developer:/, "") + ")" : "automatic"),
    td(pill(x.delivered ? "delivered" : "failed", x.delivered ? "ok" : "bad")), td(x.ms + " ms")));
  for (const [i, x] of d.tries.entries()) if (!x.delivered) tb.children[i].children[2].append(el("span", " " + (x.httpStatus ? "HTTP " + x.httpStatus : "") + (x.error ? " " + x.error : ""), "muted small"));
  t.append(th, tb);
  box.append(facts, el("h3", "Data sent"), pre, el("h3", "Every try (" + d.tries.length + ")"), t);
  cell.append(box); row.replaceChildren(cell); row.hidden = false;
}

// ---- operations: tasks, jobs, reports, API logs (own apps only) ----
Object.assign(pages, {
  async tasks() {
    const t = await api("/tasks");
    otherDataNote("tasks-other", t);
    const go = { late_buyers: ["See subscribers", "/team?page=subscribers"], no_webhook_url: ["Set webhook URL in Jobs", "/team?page=jobs"],
      stuck_payments: ["See in Jobs", "/team?page=jobs"], webhook_failed: ["See in Jobs", "/team?page=jobs"] };
    const box = $("attention");
    if (!t.attention.length) box.replaceChildren(iconText("circleCheck", "Nothing needs your attention.", "p", "empty-ok"));
    else box.replaceChildren(...t.attention.map((a) => {
      const act = el("div", null, "ops-actions");
      const result = el("div", null, "small ops-result");
      if (a.action === "retry_all") act.append(actionBtn("Retry all (" + a.count + ")", async () => {
        result.textContent = "Sending them again now...";
        const r = await post("/webhooks/retry-all", { appId: a.ref });
        result.className = "small ops-result " + (r.failed ? "bad" : "good");
        result.textContent = retryAllText(r);
        setTimeout(() => pages.tasks().catch(() => {}), 5000);
      }));
      if (go[a.kind]) { const l = el("a", go[a.kind][0]); l.append(icon("arrow")); l.href = go[a.kind][1]; l.target = "_top"; act.append(l); }
      return attentionCard(a, act, result);
    }));
    const body = $("todo-body");
    if (!t.todo.length) return emptyRow(body, 4, "No tasks yet.");
    body.replaceChildren(...t.todo.map((x) => {
      const act = td(x.done ? "done by " + x.doneBy : "", "muted small");
      if (!x.done) act.append(actionBtn("Done", async () => { await post("/tasks/" + x.id + "/done"); await pages.tasks(); }));
      const text = td(x.text); if (x.done) text.className = "done muted";
      return tr(td(when(x.createdAt)), text, td(x.by), act);
    }));
  },
  async jobs() {
    const j = await api("/jobs"), w = j.webhooks;
    otherDataNote("jobs-other", j);
    const rt = w.rating || { rate: null, label: "No webhooks yet", level: "none" };
    const rating = stat(rt.rate === null ? "–" : rt.rate + "%", "Delivery rating: " + rt.label, rt.level === "none" ? "" : rt.level);
    rating.title = rt.rate === null ? "No webhook finished in the last 24 hours" : rt.delivered + " delivered, " + rt.failed + " failed in the last 24 hours (99%+ Excellent, 95%+ Good, 80%+ Fair)";
    $("jobs-stats").replaceChildren(rating, stat(w.queued, "Webhooks queued"), stat(w.retrying, "Retrying", w.retrying ? "warn" : ""), stat(w.failed, "Failed", w.failed ? "bad" : ""),
      stat(w.delivered24h, "Delivered, last 24 h", "good"), stat(j.paymentChecks.length, "Payment checks"));
    const label = { pending: ["Queued", "wait"], retrying: ["Retrying", "wait"], failed: ["Failed", "bad"], waiting_url: ["Waiting for your URL", "wait"] };
    // An app without a webhook URL: its webhooks cannot go anywhere yet. Set the URL right here (no API key needed).
    for (const app of (j.apps || []).filter((x) => !x.webhookUrl)) {
      const waiting = w.items.filter((e) => e.app === app.name).length;
      const n = el("form", null, "card note other-data-alert set-url");
      n.append(el("b", app.name + " has no webhook URL" + (waiting ? ": " + waiting + " webhook(s) are waiting for it." : ".")),
        el("p", "Save your server's address: the waiting webhooks go out at once.", "muted small"));
      const row = el("div", null, "row-form"); const inp = el("input"); inp.type = "url"; inp.required = true; inp.placeholder = "https://your-server/billing/webhooks";
      inp.setAttribute("aria-label", "Webhook URL for " + app.name);
      const save = el("button", "Save"); save.type = "submit"; row.append(inp, save); n.append(row);
      const msg = el("div", null, "small"); n.append(msg);
      const orSbx = el("p", null, "small"); orSbx.append(document.createTextNode("No server yet? "));
      const useSbx = el("button", "Use Tana's test receiver", "link"); useSbx.type = "button";
      useSbx.addEventListener("click", async () => { try { await post("/sandbox/use", { appId: app.id }); await pages.jobs(); } catch (x) { msg.textContent = x.message; msg.className = "small error"; } });
      orSbx.append(useSbx, document.createTextNode(" (a test server inside Tana: you choose if it accepts or fails)."));
      n.append(orSbx);
      n.addEventListener("submit", async (ev) => {
        ev.preventDefault(); save.disabled = true; msg.textContent = "";
        try {
          const r = await post("/webhook-url", { appId: app.id, url: inp.value });
          msg.replaceChildren(iconText("check", "Saved. ", "b"), document.createTextNode("Your server checks each webhook with this signing secret (X-Signature): "), el("code", r.signingSecret));
          const copy = el("button", "Copy"); copy.type = "button"; copy.addEventListener("click", () => navigator.clipboard.writeText(r.signingSecret).then(() => { copy.textContent = "Copied"; }));
          msg.append(document.createTextNode(" "), copy);
          setTimeout(() => pages.jobs().catch((x) => { $("error").textContent = x.message; }), 6000);
        } catch (x) { msg.textContent = x.message; msg.className = "small error"; } finally { save.disabled = false; }
      });
      $("jobs-other").append(n);
    }
    await sandboxPanels(j.apps || []);
    const wb = $("jobs-webhooks");
    const failedN = w.items.filter((e) => e.status === "failed").length;
    const all = $("jobs-retry-all"); all.replaceChildren();
    if (failedN) {
      const res = el("span", null, "small ops-result");
      all.append(actionBtn("Retry all failed (" + failedN + ")", async () => {
        res.textContent = "Sending them again now...";
        const r = await post("/webhooks/retry-all", {});
        res.className = "small ops-result " + (r.failed ? "bad" : "good"); res.textContent = retryAllText(r);
        setTimeout(() => pages.jobs().catch(() => {}), 5000);
      }), res);
    }
    if (!w.items.length) emptyRow(wb, 8, "Queue is empty: every event reached your server.");
    else wb.replaceChildren(...w.items.flatMap((e) => {
      const [l, k] = label[e.status] || [e.status, "wait"];
      const status = td(pill(l, k)), last = td(e.lastError || (e.lastStatus ? "HTTP " + e.lastStatus : ""), "muted small"), tries = td(String(e.attempts));
      const detailsRow = tr(); detailsRow.hidden = true; detailsRow.className = "details-row";
      const act = td("");
      // Retry = send this webhook again NOW (same event, same id) and show the answer of your server right here.
      const rb = actionBtn("Retry", async () => {
        if (e.status === "waiting_url") throw new Error(e.app + " has no webhook URL yet: there is nowhere to send it. Save the URL in the box above.");
        last.textContent = "sending..."; last.className = "small";
        const r = await post("/webhooks/" + e.id + "/retry");
        if (r.noUrl) { last.textContent = r.message; return; }
        status.replaceChildren(pill(r.delivered ? "Delivered" : r.status === "failed" ? "Failed" : "Retrying", r.delivered ? "ok" : "bad"));
        last.className = "small " + (r.delivered ? "good" : "bad");
        last.replaceChildren(iconText(r.delivered ? "check" : "x", (r.delivered ? "Delivered just now: your server answered HTTP " + r.httpStatus : "Not delivered: " + (r.httpStatus ? "your server answered HTTP " + r.httpStatus : r.error)) + " (" + r.ms + " ms, sent by hand)"));
        tries.textContent = String(Number(tries.textContent) + 1);
        if (!detailsRow.hidden) await showDetails(e.id, detailsRow);
      });
      rb.title = "Send it again now (same event, so your server can ignore a duplicate)"; act.append(rb);
      const more = el("button", "Details", "link"); more.type = "button";
      more.addEventListener("click", async () => { if (!detailsRow.hidden) { detailsRow.hidden = true; return; } try { await showDetails(e.id, detailsRow); } catch (x) { $("error").textContent = x.message; } });
      act.append(more);
      const r = tr(td(el("code", e.type)), td(e.customerName || (e.customerId ? e.customerId.slice(0, 8) + "..." : "")), td(e.app), status, tries,
        td(e.status === "failed" || e.status === "waiting_url" ? "" : when(e.nextAttemptAt)), last, act);
      if (jobsFocus && jobsFocus === e.id) r.classList.add("focus");
      return [r, detailsRow];
    }));
    const pb = $("jobs-payments");
    if (!j.paymentChecks.length) emptyRow(pb, 5, "No payments waiting for a provider.");
    else pb.replaceChildren(...j.paymentChecks.map((c) => tr(td(when(c.startedAt)), td(c.channel || ""), td(c.providerRef || ""), td(minor(c.amountMinor), "num"), td(c.lastError || "", "muted small"))));
  },
  async reports() {
    const info = await api("/reports?with=env"), kinds = info.reports;
    const sel = $("report-kind");
    if (!sel.options.length) {
      sel.replaceChildren(...Object.entries(kinds).map(([k, v]) => { const o = el("option", v); o.value = k; return o; }));
      const today = new Date().toISOString().slice(0, 10);
      $("report-to").value = today; $("report-from").value = today.slice(0, 8) + "01";
    }
    const shown = await showReport();
    otherDataNote("reports-other", { ...info, hereCount: shown });
  },
  async apilogs() {
    const sel = $("api-app"), keep = sel.value;
    const q = new URLSearchParams(); if (keep) q.set("app", keep); if ($("api-errors").checked) q.set("errors", "1");
    const l = await api("/api-logs" + (q.toString() ? "?" + q : ""));
    otherDataNote("api-other", l);
    sel.replaceChildren(el("option", "All my apps"), ...l.apps.map((a) => { const o = el("option", a); o.value = a; return o; })); sel.options[0].value = ""; sel.value = keep;
    const s = l.last24h;
    $("api-stats").replaceChildren(stat(s.calls, "Calls, last 24 h"), stat(s.errors, "Errors, last 24 h", s.errors ? "bad" : "good"), stat(s.avgMs + " ms", "Average time"), stat(s.p95Ms + " ms", "95% of calls faster than"));
    const body = $("api-body");
    if (!l.calls.length) return emptyRow(body, 6, keep || $("api-errors").checked ? "No calls match." : "No API calls yet. Calls your server makes with its key show up here.");
    body.replaceChildren(...l.calls.map((c) => {
      const app = td(c.app); app.append(el("div", c.key, "muted small"));
      return tr(td(when(c.at)), app, td(el("code", c.method + " " + c.route)), td(pill(String(c.status), c.status >= 500 ? "bad" : c.status >= 400 ? "wait" : "ok")), td(c.ms + " ms", "num"), td(c.error || "", "muted small"));
    }));
  },
});

function reportQuery(fmt) {
  const q = new URLSearchParams({ from: $("report-from").value, to: $("report-to").value }); if (fmt) q.set("format", fmt);
  return "/team/api/reports/" + $("report-kind").value + "?" + q;
}
async function showReport() {
  $("report-csv").href = reportQuery("csv"); $("report-pdf").href = reportQuery("pdf");
  const r = await api(reportQuery("").replace("/team/api", ""));
  const cols = r.columns || (r.rows && r.rows[0] ? Object.keys(r.rows[0]) : []);
  const head = el("tr"); head.append(...cols.map((c) => el("th", typeof c === "string" ? c : c.label || c.key)));
  $("report-head").replaceChildren(head);
  const keys = cols.map((c) => (typeof c === "string" ? c : c.key));
  const body = $("report-body");
  if (!r.rows || !r.rows.length) {
    const why = { vat: " (VAT counts tax invoices: bills that were PAID in this period)", payments: " (no payment was received in this period)", overdue: " (nobody owes money: good)" }[$("report-kind").value] || "";
    emptyRow(body, Math.max(cols.length, 1), "Nothing in this period" + why + ". Try a longer period (From / To).");
    return 0;
  }
  body.replaceChildren(...r.rows.map((x) => tr(...(Array.isArray(x) ? x : keys.map((k) => x[k])).map((v) => td(v == null ? "" : String(v))))));
  if (r.totals) { const t = tr(...r.totals.map((v) => td(v == null ? "" : String(v)))); t.className = "totals"; body.append(t); }
  return r.rows.length;
}
$("report-form").addEventListener("submit", (e) => { e.preventDefault(); showReport().catch((x) => { $("error").textContent = x.message; }); });
$("api-form").addEventListener("submit", (e) => { e.preventDefault(); pages.apilogs().catch((x) => { $("error").textContent = x.message; }); });
$("task-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try { await post("/tasks", { text: e.target.text.value }); e.target.reset(); await pages.tasks(); } catch (x) { $("error").textContent = x.message; }
});

function renderSubscribers() {
  const q = $("sub-search").value.trim().toLowerCase();
  const list = customers.filter((c) => !q || [c.name, c.email, c.externalKey].some((x) => (x || "").toLowerCase().includes(q)));
  const body = $("subs-body");
  if (!list.length) return emptyRow(body, 6, q ? "Nobody matches." : "No subscribers yet.");
  body.replaceChildren(...list.map((c) => {
    const [l, k] = c.subscriptionState === "CANCELLED" ? ["Cancelled", "bad"] : !c.plan ? ["No plan", "wait"] : c.phase === "TRIAL" ? ["Free trial", "ok"] : STAGE[c.stage] || [c.stage, "wait"];
    const name = td(c.name); name.append(el("div", c.email || "", "muted small"));
    // Opens the customer in Kaui itself (subscriptions, invoices, payments, changes).
    const open = el("a", "Open in Kaui"); open.href = "/accounts/" + c.id; open.target = "_top";
    return tr(name, td(c.externalKey || ""), td(c.plan || "—"), td(pill(l, k)), td(c.balance > 0 ? money(c.balance, c.currency) : "—", "num"), td(open));
  }));
}
$("sub-search").addEventListener("input", renderSubscribers);

let jobsFocus = null;
async function show() {
  let name = location.hash.slice(1);
  // "jobs:<id>" (from "See in Jobs" on Tasks): open Jobs with that webhook highlighted.
  const [base, focusId] = name.split(":"); name = base; jobsFocus = focusId || null;
  if (!pages[name]) name = "overview";
  document.querySelectorAll("body > section").forEach((s) => { s.hidden = s.id !== "page-" + name; });
  $("error").textContent = "";
  try {
    me = await api("/me");
    document.querySelectorAll(".pname").forEach((n) => { n.textContent = me.product; });
    await pages[name]();
  } catch (e) { $("error").textContent = e.message; }
}
window.addEventListener("hashchange", show);
show();
