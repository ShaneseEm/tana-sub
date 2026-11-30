// Product team "My apps" and "Developer tools", shown INSIDE KAUI (Kaui page /team/apps). The team is signed in to
// Kaui; Kaui's server passes the calls on to Tana:
//   /team/dev/...  -> gateway /dev/api/...  (apps and key requests; the team is known from its Kaui sign-in)
//   /team/v1/...   -> gateway /v1/...       (developer tools, with the API key the team pastes, exactly as its backend)
"use strict";
const $ = (id) => document.getElementById(id);
const CSRF = (document.querySelector('meta[name="csrf-token"]') || {}).content || "";
const toSignIn = () => { window.top.location.href = "/users/sign_in"; };
const KEY_STORE = "bb_dev_key";
let apiKey = null;
let state = { me: null, webhook: null, plans: [], customers: [], deliveries: [] };
let secretShown = false;
/** Developer tools tabs a link can open directly (/team/apps?tools=webhook -> #webhook). */
const TOOL_TABS = ["start", "webhook", "plans", "sale", "customers"];
/** The tab to open once the key is pasted (the link asked for it, but the tools need the key first). */
let pendingTab = null;

function getStored() { try { return sessionStorage.getItem(KEY_STORE); } catch { return null; } }
function setStored(v) { try { v ? sessionStorage.setItem(KEY_STORE, v) : sessionStorage.removeItem(KEY_STORE); } catch { /* private mode */ } }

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
function btn(text, fn, cls) { const b = el("button", text, cls); b.type = "button"; b.addEventListener("click", () => run(fn, b)); return b; }
function when(v) { if (!v) return ""; const d = new Date(v); return d.toLocaleString(); }
function emptyRow(body, cols, text) { const c = td(text, "empty"); c.colSpan = cols; body.replaceChildren(tr(c)); }
function note(t) { $("note").textContent = t; setTimeout(() => { if ($("note").textContent === t) $("note").textContent = ""; }, 7000); }
// Errors go where the person is looking: the tools page, or the My apps page while that one is open.
function showError(e) { $(($("app").hidden && !$("team").hidden) ? "keys-error" : "error").textContent = e && e.message ? e.message : String(e); }
async function run(fn, button) {
  $("error").textContent = "";
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { showError(e); } finally { if (button) button.disabled = false; }
}

async function api(path, method = "GET", body) {
  const res = await fetch("/team" + path, {
    method, credentials: "same-origin",
    headers: { "X-API-Key": apiKey, "X-CSRF-Token": CSRF, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { signOut(); throw new Error("This API key is not valid any more (revoked or expired). Ask your Tana admin for a new one."); }
  if (!res.ok) {
    const msg = (data.error && data.error.message) || "Request failed";
    const extra = res.status === 403 ? " (your key does not have permission for this; ask your Tana admin)" : res.status === 429 ? " (too many requests; wait a minute)" : "";
    const err = new Error(msg + extra + " [HTTP " + res.status + "]"); err.status = res.status; throw err;
  }
  return data;
}
// Loads that must not break the whole page if the key lacks one scope.
async function soft(fn, fallback) { try { return await fn(); } catch (e) { if (e.status === 403) return fallback; throw e; } }

// ---------------------------------------------------------------- sign in
async function signIn(key) {
  apiKey = key.trim();
  const me = await api("/v1/me");
  setStored(apiKey);
  state.me = me;
  $("login").hidden = true; $("team").hidden = true; $("app").hidden = false; $("signout").hidden = false;
  $("nav-mykeys").hidden = !devToken;
  const who = $("who"); who.hidden = false;
  who.replaceChildren(el("span", me.integrator + " · " + me.project), pill(me.key.env === "live" ? "Live" : "Sandbox", me.key.env === "live" ? "ok" : "wait"));
  $("product-name").textContent = "for " + me.integrator + " (" + me.project + ")";
  { const h = pendingTab || location.hash.slice(1); pendingTab = null; await openTab(TOOL_TABS.includes(h) ? h : "start"); }
}
/** Leaves the tools (forgets the API key). With an account still signed in, goes back to "My API keys". */
function signOut() {
  apiKey = null; setStored(null);
  $("app").hidden = true; $("login-form").reset();
  if (devToken) { showKeysPage(); return; }
  $("login").hidden = false; $("team").hidden = true; $("signout").hidden = true; $("who").hidden = true;
}

// ---------------------------------------------------------------- data
async function loadAll() {
  const [me, webhook, plans, customers, deliveries] = await Promise.all([
    api("/v1/me"),
    soft(() => api("/v1/webhook"), null),
    soft(() => api("/v1/plans").then((r) => r.plans), []),
    soft(() => api("/v1/customers").then((r) => r.customers), []),
    soft(() => api("/v1/deliveries?limit=100").then((r) => r.deliveries), []),
  ]);
  state = { me, webhook, plans, customers, deliveries };
}

// ---------------------------------------------------------------- plan helpers
const PERIOD = { MONTHLY: "month", QUARTERLY: "3 months", ANNUAL: "year" };
const TYPE_LABEL = { flat: "Fixed price", per_user: "Per user", addon: "Add-on", usage: "Pay per use" };
function money(n, cur) { return Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 }) + " " + (cur || "ETB"); }
/** "150 ETB per user / month, at least 50 users" */
function priceText(p) {
  const per = " / " + (PERIOD[p.billingPeriod] || "month");
  if (p.type === "per_user") return money(p.price, p.currency) + " per " + (p.pricePer || "users").replace(/s$/, "") + per + (p.minQuantity > 1 ? ", at least " + p.minQuantity : "");
  if (p.type === "addon") return money(p.price, p.currency) + " each" + per;
  if (p.type === "usage") return money(p.unitPrice, p.currency) + " per " + p.unit + (p.price ? " + " + money(p.price, p.currency) + per : "") + ", billed at the end of each " + (PERIOD[p.billingPeriod] || "month");
  return money(p.price, p.currency) + per;
}
function featureTags(features) {
  const box = el("div");
  const entries = Object.entries(features || {});
  if (!entries.length) { box.append(el("span", "none", "muted small")); return box; }
  for (const [k, v] of entries) box.append(el("span", v === true ? k : v === false ? k + ": no" : k + ": " + v, "tag"));
  return box;
}
/** Small editor: one row per feature (name + value). Values: a number, yes/no, or text. */
function featureEditor(container, initial) {
  container.replaceChildren();
  const rows = el("div");
  const add = (k = "", v = "") => {
    const r = el("div", null, "feat");
    const name = el("input"); name.placeholder = "name, e.g. max_participants"; name.value = k; name.pattern = "[a-z][a-z0-9_]{0,39}";
    const val = el("input"); val.placeholder = "value: 300, yes, no or text"; val.value = v === true ? "yes" : v === false ? "no" : String(v);
    r.append(name, val, btn("Remove", () => r.remove(), "link"));
    rows.append(r);
  };
  for (const [k, v] of Object.entries(initial || {})) add(k, v);
  const acts = el("div", null, "feat-actions");
  acts.append(btn("+ Add feature", () => add()), el("span", "Examples: max_participants = 300 · recording = yes · support = email", "muted small"));
  container.append(rows, acts);
  return () => {
    const out = {};
    for (const r of rows.querySelectorAll(".feat")) {
      const [n, v] = r.querySelectorAll("input"); const k = n.value.trim(); const raw = v.value.trim();
      if (!k) continue;
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(k)) throw new Error("Feature name \"" + k + "\": use lowercase letters, digits and _ (e.g. max_participants)");
      out[k] = /^(yes|true)$/i.test(raw) ? true : /^(no|false)$/i.test(raw) ? false : raw !== "" && !isNaN(Number(raw)) ? Number(raw) : raw;
    }
    return out;
  };
}
let readPlanFeatures = () => ({});

/** Developer tools > Plans: the plans as pricing cards, the way a pricing page shows them to buyers. */
function showPlanCards(plans) {
  const box = $("plans-preview"); if (!box) return;
  const live = plans.filter((p) => !p.retired);
  if (!live.length) { box.replaceChildren(el("div", "Add a plan below: it shows here as a pricing card.", "card muted small")); return; }
  box.replaceChildren(...live.map((p) => {
    const card = el("article", null, "price-card");
    const top = el("div", null, "pc-top"); top.append(el("span", p.product || p.plan, "pc-name"), pill(TYPE_LABEL[p.type] || p.type, p.type === "addon" ? "wait" : "info"));
    const price = el("div", null, "pc-price");
    const amt = p.type === "usage" ? p.unitPrice : p.price;
    price.append(el("span", Number(amt).toLocaleString(undefined, { maximumFractionDigits: 2 }), "pc-amount"), el("span", p.currency || "ETB", "pc-cur"),
      el("span", p.type === "usage" ? "per " + p.unit : (p.type === "per_user" ? "per user / " : "/ ") + (PERIOD[p.billingPeriod] || "month"), "pc-per"));
    card.append(top, el("code", p.plan, "pc-id"), price);
    if (p.trialDays) card.append(iconText("clock", p.trialDays + "-day free trial", "span", "pc-trial"));
    if (p.type === "per_user" && p.minQuantity > 1) card.append(el("div", "at least " + p.minQuantity + " users", "pc-note"));
    const ul = el("ul"); const f = Object.entries(p.features || {});
    if (!f.length) ul.append(el("li", "Everything in " + (p.product || p.plan)));
    for (const [k, v] of f) { const li = el("li", v === true || v === false ? k.replace(/_/g, " ") : k.replace(/_/g, " ") + ": " + v); if (v === false) li.className = "no"; ul.append(li); }
    card.append(ul);
    return card;
  }));
}

// ---------------------------------------------------------------- tabs
const loaders = {
  async start() {
    await loadAll();
    const s = state;
    const delivered = s.deliveries.filter((d) => d.status === "delivered");
    let testOk = false; try { testOk = sessionStorage.getItem("bb_dev_test_ok") === s.me.integrator; } catch { /* ignore */ }
    const steps = [
      { title: "Register your webhook URL", how: s.webhook && s.webhook.url ? "Registered: " + s.webhook.url : "The HTTPS address on your backend where Tana sends events.", done: !!(s.webhook && s.webhook.url), guide: "webhook", tab: "webhook", act: "Set webhook" },
      { title: "Check the signature and send a test", how: "Your endpoint checks X-Signature with the signing secret and answers 2xx.", done: testOk || delivered.length > 0, guide: "verify", tab: "webhook", act: "Send a test" },
      { title: "Add your plans", how: s.plans.length ? s.plans.length + " plan(s) on sale." : "What your product sells, e.g. Basic monthly, Pro yearly.", done: s.plans.length > 0, guide: "plans", tab: "plans", act: "Add plans" },
      { title: "Make a test sale", how: s.customers.length ? s.customers.length + " customer(s) created." : "Create a customer and a subscription; your server gets the payment page.", done: s.customers.length > 0, guide: "sell", tab: "sale", act: "Test a sale" },
      { title: "Turn access on when subscription.activated arrives", how: "When the payment is confirmed, Your webhook gets subscription.activated: turn the user's access on.", done: delivered.some((d) => d.type === "subscription.activated"), guide: "events", tab: "webhook", act: "Webhook log" },
      { title: "Go live", how: "All ticks green? Ask your Tana admin for a live key and set your production webhook with it.", done: s.me.key.env === "live", guide: "checklist" },
    ];
    const first = steps.findIndex((x) => !x.done);
    $("steps").replaceChildren(...steps.map((x, i) => {
      const li = el("li", null, x.done ? "done" : i === first ? "current" : "");
      const tick = el("span", x.done ? null : String(i + 1), "tick"); if (x.done) tick.append(icon("check"));
      const txt = el("div"); txt.append(el("b", x.title), el("span", x.how, "how"));
      const acts = el("div", null, "acts");
      const g = el("a", "Guide"); g.href = "/docs/#" + x.guide; g.target = "_blank"; g.rel = "noopener"; acts.append(g);
      if (x.tab) acts.append(btn(x.act, () => openTab(x.tab), i === first ? "primary" : ""));
      li.append(tick, txt, acts);
      return li;
    }));
    renderKey(s.me);
  },

  async webhook() {
    const w = await api("/v1/webhook");
    state.webhook = w;
    $("webhook-form").url.value = w.url || "";
    $("secret").textContent = secretShown ? w.signingSecret : "••••••••••••••••";
    $("secret-show").textContent = secretShown ? "Hide" : "Show";
    await loadDeliveries();
  },

  async plans() {
    const order = { flat: 0, per_user: 1, usage: 2, addon: 3 };
    const plans = (await api("/v1/plans")).plans.sort((x, y) => (order[x.type] - order[y.type]) || (x.price - y.price));
    state.plans = plans;
    const body = $("plans-body");
    if (!readPlanFeatures.ready) { readPlanFeatures = featureEditor($("plan-features"), {}); readPlanFeatures.ready = true; showPlanFields(); }
    showPlanCards(plans);
    if (!plans.length) return emptyRow(body, 6, "No plans yet. Add your first plan below.");
    body.replaceChildren(...plans.map((p) => {
      const acts = el("td");
      acts.append(btn("Change price", async () => {
        const v = prompt("New " + (p.type === "per_user" ? "price per user" : p.type === "usage" ? "fixed fee" : "price") + " for " + p.plan + " in " + p.currency + " (applies to new buyers at once):", String(p.price));
        if (v === null) return;
        const reason = prompt("Why? (kept in the audit log)") || "";
        await api("/v1/plans/" + encodeURIComponent(p.plan) + "/price", "POST", { price: Number(v), reason });
        note("Price changed. New buyers pay the new price; existing subscribers keep theirs.");
        await loaders.plans();
      }, "link"));
      acts.append(btn("Features", () => editFeatures(p), "link"));
      acts.append(btn("Retire", async () => {
        if (!confirm("Stop selling " + p.plan + "? Existing subscribers keep it.")) return;
        await api("/v1/plans/" + encodeURIComponent(p.plan) + "/retire", "POST", { retired: true });
        note(p.plan + " retired."); await loaders.plans();
      }, "link"));
      return tr(td(el("code", p.plan)), td(pill(TYPE_LABEL[p.type] || p.type, p.type === "addon" ? "wait" : "info")), td(p.product), td(priceText(p) + (p.trialDays ? " · " + p.trialDays + "-day trial" : "")), td(featureTags(p.features)), acts);
    }));
  },

  async sale() {
    const plans = (await api("/v1/plans")).plans;
    state.plans = plans;
    const main = plans.filter((p) => p.type !== "addon"), addons = plans.filter((p) => p.type === "addon");
    const sel = $("sale-plan");
    sel.replaceChildren(...main.map((p) => { const o = el("option", p.product + " · " + priceText(p)); o.value = p.plan; return o; }));
    if (!main.length) { const o = el("option", "Add a plan first"); o.value = ""; sel.append(o); }
    const box = $("sale-addons");
    box.replaceChildren();
    if (addons.length) {
      box.append(el("b", "Add-ons (optional): how many of each?"));
      for (const a of addons) {
        const r = el("div", null, "addon-row");
        const n = el("input"); n.type = "number"; n.min = "0"; n.step = "1"; n.value = "0"; n.dataset.plan = a.plan; n.addEventListener("input", saleTotal);
        r.append(n, el("span", a.product + " · " + priceText(a)));
        box.append(r);
      }
    }
    const f = $("sale-form");
    if (!f.externalKey.value) f.externalKey.value = "test-user-" + Math.random().toString(36).slice(2, 8);
    salePlanChanged();
  },

  async customers() {
    const list = (await api("/v1/customers")).customers;
    state.customers = list;
    const body = $("customers-body");
    if (!list.length) return emptyRow(body, 5, "No customers yet. Use \"Test a sale\" or call POST /v1/customers from your backend.");
    body.replaceChildren(...list.map((c) => tr(
      td(c.name), td(el("code", c.externalKey)), td(el("code", c.id)),
      td(c.lastEvent ? c.lastEvent + " · " + when(c.lastEventAt) : "customer.created · " + when(c.createdAt)),
      td(btn("Check access", async () => {
        const r = await api("/v1/customers/" + encodeURIComponent(c.id) + "/entitlements");
        const box = el("div", null, "card result");
        const ok = r.access === "full";
        const paid = (r.subscriptions || []).some((x) => x.active);
        box.append(el("h2", c.name + ": " + (!paid ? "nothing active yet" : "access " + r.access)),
          el("p", !paid ? "No paid (or trial) subscription yet, so no features. They appear after the first payment, together with the subscription.activated webhook."
            : ok ? "Give this user the features below." : r.access === "none" ? "Do not give this user access." : "Give limited access and remind the user to pay.", "muted"));
        box.append(el("b", "Features (plan + add-ons added up)"), featureTags(r.features));
        const pre = el("pre", JSON.stringify(r, null, 2)); box.append(pre);
        $("access-result").replaceChildren(box);
      }, "link")),
    )));
  }
};

async function loadDeliveries() {
    const list = (await api("/v1/deliveries?limit=100")).deliveries;
    state.deliveries = list;
    const body = $("deliveries-body");
    if (!list.length) return emptyRow(body, 6, "No webhooks sent yet.");
    const kind = { delivered: "ok", pending: "wait", failed: "bad" };
    const label = { delivered: "delivered", pending: "waiting", failed: "failed" };
    const rows = [];
    for (const d of list) {
      const acts = el("td");
      const detail = tr(td(el("pre", JSON.stringify({ id: d.id, type: d.type, data: d.data }, null, 2)))); detail.hidden = true; detail.firstChild.colSpan = 6;
      acts.append(btn("Body", () => { detail.hidden = !detail.hidden; }, "link"));
      if (d.status !== "delivered") acts.append(btn("Send again", async () => { await api("/v1/deliveries/" + d.id + "/resend", "POST"); note("Queued. It is sent within a few seconds."); setTimeout(() => loadDeliveries().catch(showError), 4000); }, "link"));
      const answer = d.lastHttpStatus ? "HTTP " + d.lastHttpStatus : d.lastError ? d.lastError : d.status === "pending" && !state.me.callbackUrl ? "no webhook URL yet" : "";
      const st = td(pill(label[d.status] || d.status, kind[d.status] || "info"));
      if (d.nextAttemptAt && d.status === "pending") st.append(el("div", "next try " + when(d.nextAttemptAt), "muted small"));
      rows.push(tr(td(when(d.createdAt)), td(el("code", d.type)), st, td(d.attempts), td(answer, "small"), acts), detail);
    }
    body.replaceChildren(...rows);
}

function renderKey(me) {
    const k = me.key;
    const facts = [
      ["System", me.integrator], ["Product", me.project], ["Environment", k.env === "live" ? "Live (real customers and money)" : "Sandbox (test wallet only, no real money)"],
      ["Rate limit", k.rateLimitPerMin + " requests per minute"], ["Expires", k.expiresAt ? when(k.expiresAt) : "never"],
      ["Last 24 hours", me.last24h.calls + " calls, " + me.last24h.errors + " errors"],
      ["Webhooks", me.deliveries.delivered + " delivered, " + me.deliveries.pending + " waiting, " + me.deliveries.failed + " failed"],
    ];
    $("key-info").replaceChildren(...facts.flatMap(([a, b]) => [el("dt", a), el("dd", b)]));
}


async function openTab(name) {
  if (name === "mykeys") { apiKey = null; setStored(null); $("app").hidden = true; return showKeysPage(); }
  if (!loaders[name]) name = "start";
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll("#app main > section").forEach((s) => { s.hidden = s.id !== "tab-" + name; });
  if (location.hash.slice(1) !== name) history.replaceState(null, "", "#" + name);
  $("error").textContent = "";
  try { await loaders[name](); } catch (e) { showError(e); }
}

// ---------------------------------------------------------------- events
$("nav").addEventListener("click", (e) => { const t = e.target.closest("button"); if (t && t.dataset.tab) openTab(t.dataset.tab); });
$("signout").addEventListener("click", () => signOut());

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  const key = new FormData(e.target).get("key");
  try { await signIn(String(key)); } catch (err) { apiKey = null; $("login-error").textContent = err.status === 401 || /not valid/.test(err.message) ? "This key is not valid. Check that you copied all of it." : err.message; signOut(); }
});

$("webhook-form").addEventListener("submit", (e) => {
  e.preventDefault();
  run(async () => {
    const r = await api("/v1/webhook", "PUT", { url: e.target.url.value.trim() });
    note("Webhook URL saved. Now send a test webhook."); state.webhook = r; await loaders.webhook();
  });
});
$("secret-show").addEventListener("click", () => run(async () => { secretShown = !secretShown; await loaders.webhook(); }));
$("secret-copy").addEventListener("click", () => run(async () => {
  const w = state.webhook || await api("/v1/webhook");
  await navigator.clipboard.writeText(w.signingSecret); note("Signing secret copied.");
}));
$("test-webhook").addEventListener("click", (e) => run(async () => {
  const out = $("test-result");
  out.replaceChildren(el("span", "Sending…", "muted"));
  const r = await api("/v1/webhooks/test", "POST");
  if (r.ok) {
    try { sessionStorage.setItem("bb_dev_test_ok", state.me.integrator); } catch { /* ignore */ }
    out.replaceChildren(pill("delivered", "ok"), document.createTextNode(" Your endpoint answered HTTP " + r.status + ". The connection works."));
  } else {
    out.replaceChildren(pill("failed", "bad"), document.createTextNode(" " + (r.error || ("Your endpoint answered HTTP " + r.status + ". It must answer 2xx."))));
  }
}, e.currentTarget));

function planType() { return $("plan-form").querySelector("input[name=type]:checked").value; }
function showPlanFields() {
  const t = planType(), form = $("plan-form");
  form.querySelectorAll("[data-for]").forEach((n) => {
    const on = n.dataset.for.split(" ").includes(t);
    n.hidden = !on;
    n.querySelectorAll("input").forEach((i) => { i.required = on && ["price", "userPrice", "addonPrice", "unit", "unitPrice"].includes(i.name); });
  });
  planPreview();
}
function planInput() {
  const f = new FormData($("plan-form")), t = planType();
  const body = { plan: f.get("plan"), type: t, product: f.get("product"), billingPeriod: f.get("billingPeriod"), description: f.get("description") || undefined };
  if (t === "flat") body.price = Number(f.get("price"));
  if (t === "per_user") { body.price = Number(f.get("userPrice")); body.minQuantity = Number(f.get("minUsers") || 1); }
  if (t === "addon") body.price = Number(f.get("addonPrice"));
  if (t === "usage") { body.unit = f.get("unit"); body.unitPrice = Number(f.get("unitPrice")); body.price = Number(f.get("usageFee") || 0); }
  if (t !== "addon") body.trialDays = Number(f.get("trialDays") || 0);
  return body;
}
function planPreview() {
  const b = planInput();
  const p = { ...b, pricePer: "users", currency: "ETB", minQuantity: b.minQuantity || 1 };
  const ok = b.type === "usage" ? b.unit && b.unitPrice : b.price;
  $("plan-preview").textContent = ok ? "Customers see: " + (b.product || "this plan") + " · " + priceText(p)
    + (b.type === "per_user" && p.minQuantity > 1 ? " (the smallest bill is " + money(b.price * p.minQuantity) + ")" : "") : "";
}
$("plan-types").addEventListener("change", showPlanFields);
$("plan-form").addEventListener("input", planPreview);
$("plan-form").addEventListener("submit", (e) => {
  e.preventDefault();
  run(async () => {
    const body = { ...planInput(), features: readPlanFeatures() };
    await api("/v1/plans", "POST", body);
    const t = planType();
    e.target.reset(); e.target.querySelector("input[value=" + t + "]").checked = true;
    readPlanFeatures = featureEditor($("plan-features"), {}); readPlanFeatures.ready = true; showPlanFields();
    note("Plan " + body.plan + " added. It can be sold right away."); await loaders.plans();
  }, e.submitter);
});

function editFeatures(p) {
  const box = el("div", null, "card");
  box.append(el("h2", "Features of " + p.plan), el("p", "Changing features does not change any price, so it is safe to change. Your backend sees the new list in the next webhook and in entitlements.", "muted small"));
  const holder = el("div"); box.append(holder);
  const read = featureEditor(holder, p.features);
  box.append(btn("Save features", async () => {
    await api("/v1/plans/" + encodeURIComponent(p.plan) + "/features", "PUT", { features: read() });
    $("features-edit").replaceChildren(); note("Features of " + p.plan + " saved."); await loaders.plans();
  }, "primary"), btn("Cancel", () => $("features-edit").replaceChildren(), "link"));
  $("features-edit").replaceChildren(box);
  box.scrollIntoView({ behavior: "smooth", block: "center" });
}

function salePlan() { return state.plans.find((p) => p.plan === $("sale-plan").value); }
function salePlanChanged() {
  const p = salePlan(), qbox = $("sale-qty-box"), q = $("sale-qty");
  qbox.hidden = !(p && p.type === "per_user");
  if (p && p.type === "per_user") { q.min = String(p.minQuantity || 1); if (!q.value || Number(q.value) < p.minQuantity) q.value = String(p.minQuantity || 1); }
  saleTotal();
}
function saleTotal() {
  const p = salePlan(); const out = $("sale-total");
  if (!p) { out.textContent = ""; return; }
  const qty = p.type === "per_user" ? Number($("sale-qty").value || p.minQuantity || 1) : 1;
  let total = p.type === "usage" ? p.price : p.price * qty;
  const parts = [p.type === "per_user" ? money(p.price) + " × " + qty + " users" : p.type === "usage" ? (p.price ? money(p.price) + " fixed fee" : "nothing now (pay per use)") : money(p.price)];
  for (const n of $("sale-addons").querySelectorAll("input[data-plan]")) {
    const k = Number(n.value || 0); if (!k) continue;
    const a = state.plans.find((x) => x.plan === n.dataset.plan); total += a.price * k; parts.push(money(a.price) + " × " + k + " " + a.product);
  }
  out.textContent = "First bill: " + parts.join(" + ") + " = " + money(total) + (p.trialDays ? " (after a " + p.trialDays + "-day free trial)" : "");
}
$("sale-plan").addEventListener("change", salePlanChanged);
$("sale-qty").addEventListener("input", saleTotal);

/** Paying: your server asks for the provider's payment page and sends the buyer there (no Tana page). */
function payLinkBox(box, sub) {
  if (sub.invoice && sub.invoice.amountDue > 0) {
    const out = el("div");
    const pay = btn("Get the payment page (" + money(sub.invoice.amountDue, sub.invoice.currency) + ")", async () => {
      const body = { channel: (sub.payWith || [])[0], returnUrl: location.origin + "/dev/#webhook" };
      const r = await api("/v1/invoices/" + sub.invoice.id + "/pay", "POST", body);
      out.replaceChildren(callLog([["POST", "/v1/invoices/" + sub.invoice.id + "/pay", body, r]]));
      if (r.redirectUrl) window.open(r.redirectUrl, "_blank", "noopener");
    }, "primary");
    box.append(el("p", "Your server calls POST /v1/invoices/{id}/pay and sends the buyer to the redirectUrl it gets back (telebirr, Chapa, ...). Then watch the Webhook log for subscription.activated.", "muted"), pay, out);
  } else box.append(el("p", "Nothing to pay now (free plan, trial, or pay per use). Access starts now.", "muted"));
}
function callLog(lines) { return el("pre", lines.map(([m, path, body, res]) => m + " " + path + (body ? "\n" + JSON.stringify(body, null, 2) : "") + "\n→ " + JSON.stringify(res, null, 2)).join("\n\n")); }

/** After a test sale: the follow-up calls a product makes (more users, an add-on, report use). */
function manageBox(sub, plan) {
  const box = el("div", null, "card result");
  box.append(el("h2", "Try the next calls on this subscription"));
  const out = el("div");
  const form = (label, input, action) => { const w = el("div", null, "manage"); const l = el("label", label); l.append(input); w.append(l, btn(action.text, action.fn, "primary")); return w; };
  const num = (v, min) => { const i = el("input"); i.type = "number"; i.min = String(min); i.step = "any"; i.value = String(v); return i; };
  if (plan.type === "per_user") {
    const q = num(sub.quantity, plan.minQuantity);
    box.append(form("Number of users", q, { text: "Change", fn: async () => {
      const body = { quantity: Number(q.value) };
      const r = await api("/v1/subscriptions/" + sub.id + "/quantity", "POST", body);
      out.replaceChildren(el("p", "Changed from " + r.previousQuantity + " to " + r.quantity + " users. More users: an extra bill for the rest of this period. Fewer: a credit. Webhook: subscription.quantity_changed.", "muted"));
      payLinkBox(out, r); out.append(callLog([["POST", "/v1/subscriptions/" + sub.id + "/quantity", body, r]]));
    } }));
  }
  const addons = state.plans.filter((p) => p.type === "addon");
  if (addons.length && plan.type !== "addon") {
    const sel = el("select"); for (const a of addons) { const o = el("option", a.product + " · " + priceText(a)); o.value = a.plan; sel.append(o); }
    box.append(form("Buy an add-on later", sel, { text: "Add", fn: async () => {
      const body = { plan: sel.value, quantity: 1 };
      const r = await api("/v1/subscriptions/" + sub.id + "/addons", "POST", body);
      out.replaceChildren(el("p", "Add-on added. The bill covers the rest of this period only.", "muted")); payLinkBox(out, r);
      out.append(callLog([["POST", "/v1/subscriptions/" + sub.id + "/addons", body, r]]));
    } }));
  }
  if (plan.type === "usage") {
    const amt = num(1, 0.01);
    box.append(form("Report use (" + plan.unit + ")", amt, { text: "Report", fn: async () => {
      const body = { subscriptionId: sub.id, amount: Number(amt.value), id: "test-" + Date.now() };
      const r = await api("/v1/usage", "POST", body);
      const t = await api("/v1/usage/" + sub.id);
      out.replaceChildren(el("p", "So far this month: " + t.total + " " + t.unit + " = " + money(t.cost, t.currency) + ". Billed at the end of the month.", "muted"));
      out.append(callLog([["POST", "/v1/usage", body, r], ["GET", "/v1/usage/" + sub.id, null, t]]));
    } }));
  }
  if (box.childElementCount === 1) return null;
  box.append(out);
  return box;
}

$("sale-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  // Messages go right under the button (the page is long: the top of the page may be out of sight).
  const say = (kind, title, text) => {
    const b = el("div", null, "sale-banner " + kind); b.setAttribute("role", kind === "bad" ? "alert" : "status");
    b.append(el("b", title), document.createTextNode(" " + text));
    $("sale-result").replaceChildren(b); b.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  run(async () => {
    const plan = salePlan();
    if (!plan) throw new Error("Add a plan first (step 2).");
    const customer = { externalKey: f.get("externalKey"), name: f.get("name"), email: f.get("email"), ...(f.get("tin") ? { tin: f.get("tin") } : {}) };
    let c;
    try { c = await api("/v1/customers", "POST", customer); }
    catch (x) {
      if (x.status === 409) return say("bad", "Not created.", String(x.message).replace(/ \[HTTP 409\]$/, ""));
      throw x;
    }
    if (c.existing) return say("bad", "Not created.", "A customer with the user id " + customer.externalKey + " already exists. Use another user id.");
    const addons = [...$("sale-addons").querySelectorAll("input[data-plan]")].filter((n) => Number(n.value) > 0).map((n) => ({ plan: n.dataset.plan, quantity: Number(n.value) }));
    const body = { customerId: c.id, planName: plan.plan, ...(plan.type === "per_user" ? { quantity: Number(f.get("quantity")) } : {}), ...(addons.length ? { addons } : {}) };
    const sub = await api("/v1/subscriptions", "POST", body);
    const ok = el("div", null, "sale-banner ok"); ok.setAttribute("role", "status");
    ok.append(iconText("circleCheck", "Created.", "b"), document.createTextNode(" Customer " + customer.name + " (" + customer.email + ") with plan " + plan.plan +
      ". Your webhook gets customer.created and the bill (invoice.issued) in a few seconds; subscription.activated comes " +
      (plan.trialDays > 0 || !(Number(plan.price) > 0) ? "now too (free plan or trial)." : "when the first bill is paid.")));
    const box = el("div", null, "card result");
    box.append(el("h2", "Done. This is what your backend gets back"));
    payLinkBox(box, sub);
    box.append(el("h2", "The calls"));
    box.append(callLog([["POST", "/v1/customers", customer, c], ["POST", "/v1/subscriptions", body, sub]]));
    const m = manageBox(sub, plan);
    $("sale-result").replaceChildren(...(m ? [ok, box, m] : [ok, box]));
    ok.scrollIntoView({ block: "nearest", behavior: "smooth" });
    watchSaleWebhooks(ok, c.id);
    note("Created: " + customer.name + " on " + plan.plan);
    e.target.externalKey.value = "test-user-" + Math.random().toString(36).slice(2, 8);
    e.target.email.value = ""; // a new sale needs a new email (one customer per email)
  }, e.submitter);
});

/**
 * The sale itself (customer, subscription) is between your backend and Tana, so it works even when your webhook
 * server is down. The WEBHOOKS about it go to your server afterwards: watch them for 30 s and say how they went.
 */
async function watchSaleWebhooks(banner, customerId) {
  const line = el("div", "Checking the webhooks to your server...", "small"); banner.append(line);
  const env = state.me && state.me.key && state.me.key.env === "live" ? "live" : "test";
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let d = [];
    try { d = (await api("/v1/deliveries?limit=30")).deliveries.filter((x) => x.data && x.data.customerId === customerId); } catch { return; }
    const bad = d.filter((x) => x.status !== "delivered" && (x.attempts > 0 || x.status === "failed"));
    if (bad.length) {
      const last = bad[0];
      line.className = "small sale-webhook-bad";
      line.replaceChildren(icon("alert")); line.append(" But your webhook server did not accept them: " + (last.lastHttpStatus ? "it answered HTTP " + last.lastHttpStatus : last.lastError || "no answer") +
        ". Tana keeps retrying; after the last try it shows Retry in My product > Jobs (" + (env === "test" ? "switch to TEST data" : "live data") + ").");
      return;
    }
    if (d.length && d.every((x) => x.status === "delivered")) { line.className = "small"; line.replaceChildren(iconText("check", "Your webhook server received them (" + d.map((x) => x.type).join(", ") + ").")); return; }
    if (d.length && !state.me.callbackUrl && d.every((x) => x.status === "pending" && !x.attempts)) { line.textContent = "Webhooks are waiting: set your webhook URL in 1. Webhook."; }
  }
  line.textContent = "Webhooks are still on their way: see 1. Webhook > Webhook log.";
}

$("deliveries-refresh").addEventListener("click", (e) => run(() => loadDeliveries(), e.currentTarget));

// ---------------------------------------------------------------- developer account and key requests
// The team is signed in to Kaui: there is no separate portal session any more.
const devToken = "kaui";
function setDevToken() { /* sign-in and sign-out are Kaui's */ }

async function dapi(path, method = "GET", body) {
  const res = await fetch("/team/dev" + path, {
    method, credentials: "same-origin", headers: { "X-CSRF-Token": CSRF, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  // Signed out (another tab signed out or in as someone else, or the sign-in expired): Kaui answers 401, or sends
  // its sign-in page instead of data. Go to the sign-in page instead of showing a broken page.
  const signedOut = res.status === 401 || (res.redirected && /\/users\/sign_in/.test(res.url));
  if (signedOut) { toSignIn(); throw new Error("Your sign-in ended (maybe you signed out or in as someone else in another tab). Please sign in again."); }
  if (!/json/.test(res.headers.get("content-type") || "")) throw new Error("Kaui gave an unexpected answer [HTTP " + res.status + "]. Reload the page; if it stays, sign out and in again.");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || "Request failed [HTTP " + res.status + "]");
  return data;
}


let team = { products: [] };

/** "My apps": the team's key requests. The team's dashboard (customers, subscriptions, invoices, payments) is Kaui. */
async function showKeysPage() {
  $("login").hidden = true; $("app").hidden = true; $("team").hidden = false; $("signout").hidden = false;
  $("keys-error").textContent = "";
  history.replaceState(null, "", "#keys");
  try {
    const [me, kaui] = await Promise.all([dapi("/me"), dapi("/kaui")]);
    const who = $("who"); who.hidden = false; who.replaceChildren(el("span", me.email + " · " + me.organization));
    $("dev-org").textContent = me.organization;
    team.products = kaui.products || [];
    $("no-product").hidden = team.products.length > 0;
    const reqs = await loadApps();
    showKaui(kaui, reqs);
    showStatus(await dapi("/status").catch(() => null));
    await loadContacts().catch((e) => { $("notify-box").replaceChildren(el("p", "Notifications: " + e.message, "error")); });
  } catch (e) { $("keys-error").textContent = e.message; }
}

/** Where the team works every day: Kaui, signed in with the same email and password, its own product only. */
function showKaui(k, requests) {
  const box = $("kaui-box");
  // Only while there is something to do (a key to collect); after that the menu on the left says it all.
  const waiting = (requests || []).some((r) => r.status === "approved" && r.keyReady);
  box.hidden = !k.products.length || !waiting;
  if (box.hidden) return;
  const link = el("a", "Open My product", "button primary"); link.href = "/team?page=overview"; link.target = "_top";
  const keyWaiting = (requests || []).some((r) => r.status === "approved" && r.keyReady);
  const names = k.products.map((p) => p.name).join(", ");
  const steps = el("ol", null, "next-steps");
  const step = (done, text) => { const li = el("li"); if (done) li.append(icon("check")); li.append(document.createTextNode(text)); if (done) li.className = "done"; steps.append(li); };
  step(!keyWaiting, keyWaiting ? "Click Show my key in the table below and save it on your server (it is shown once)." : "Key saved on your server.");
  step(false, "Open Developer tools (menu on the left) with the key: set your webhook, add your plans, make a test sale.");
  step(false, "Open Overview, Subscribers, Invoices and Payments in the menu on the left: your customers, subscriptions, invoices and payments.");
  box.replaceChildren(el("h2", (keyWaiting ? "Approved! " : "") + "Your dashboard for " + names + " is ready"), steps, link);
}

/**
 * What is going on now: a Tana problem (INSA has been told), and webhook trouble in the team's own apps, each
 * with what to do. Nothing is shown while everything works. (Live apps are also emailed after an hour.)
 */
function showStatus(s) {
  const box = $("status-box");
  box.replaceChildren();
  if (!s) return;
  for (const x of s.system || []) {
    box.append(el("div", null, "card status-card down"));
    box.lastChild.append(el("h2", "Tana is having a problem"), el("p", x.message + " Our team has been told and is working on it."),
      el("p", x.since ? "Since " + when(x.since) + ". This message goes away by itself when it is fixed." : "This message goes away by itself when it is fixed.", "muted small"));
  }
  for (const a of s.apps || []) {
    const card = el("div", null, "card status-card " + (a.test ? "test" : "warn"));
    const tools = btn("Open Developer tools", () => askKeyAndOpen(), "primary");
    card.append(el("h2", "Webhook trouble: " + a.app + " (" + a.product + (a.test ? ", TEST" : "") + ")"), el("p", a.message));
    if (a.lastError) card.append(el("p", "Last answer from your endpoint: " + a.lastError, "small"));
    card.append(el("p", a.waitingUrl && !a.failed && !a.retrying
      ? "Set your webhook URL in Developer tools > Webhook. The waiting events go out right after."
      : "Make sure your webhook URL answers HTTP 2xx, then press Send again in Developer tools > Webhook log (or My product > Tasks). Nothing is lost: waiting webhooks are kept.", "small"));
    card.append(el("p", (a.since ? "Since " + when(a.since) + ". " : "") + (a.test
      ? "This is your test app: no email is sent about it."
      : "If it lasts over an hour your team is emailed, and again when it works."), "muted small"), tools);
    box.append(card);
  }
}

/**
 * Notifications (like Stripe or GitHub): who in the team gets Tana's emails, and which ones.
 * The sign-in email is always there; extra addresses get a confirmation link first.
 */
async function loadContacts() {
  const c = await dapi("/contacts");
  const box = $("notify-box");
  const head = el("div", null, "row pad");
  head.append(el("h2", "Notifications"));
  const intro = el("p", "Who gets emails about webhook trouble and Tana outages.", "muted small");
  const kids = [head, intro];
  if (!c.mailReady) kids.push(el("p", "Email is not set up on this server yet: the list is kept, emails go out once it is.", "note small"));

  const body = el("tbody");
  for (const x of c.contacts) {
    const who = td(null); who.append(el("div", x.email));
    who.append(el("div", x.isAccount ? "your sign-in email" : (x.label || ""), "muted small"));
    const box2 = (key, label) => {
      const l = el("label", null, "check"); const i = el("input"); i.type = "checkbox"; i.checked = !!x[key];
      i.addEventListener("change", () => run(async () => { await dapi("/contacts/" + x.id + "/update", "POST", { [key]: i.checked }); }));
      l.append(i, document.createTextNode(" " + label)); return l;
    };
    const gets = td(null); gets.append(box2("webhooks", "Webhook trouble"), box2("incidents", "Tana outages"));
    const st = td(x.confirmed ? pill("Confirmed", "ok") : pill("Waiting for confirmation", "wait"));
    const acts = td(null);
    if (x.confirmed) acts.append(btn("Send test email", async () => { await dapi("/contacts/" + x.id + "/test", "POST"); await loadContacts(); }, "link"));
    else acts.append(btn("Send the link again", async () => { await dapi("/contacts/" + x.id + "/resend", "POST"); await loadContacts(); }, "link"));
    if (!x.isAccount) acts.append(btn("Remove", async () => { if (confirm("Remove " + x.email + "?")) { await dapi("/contacts/" + x.id + "/remove", "POST"); await loadContacts(); } }, "link"));
    body.append(tr(who, gets, st, acts));
  }
  const table = el("table"); const th = el("thead"); th.append(tr(td("Contact"), td("Gets"), td("Status"), td("")));
  table.append(th, body);
  const wrap = el("div", null, "table-wrap"); wrap.append(table); kids.push(wrap);

  // Add a contact
  const form = el("form", null, "row add-contact");
  const email = el("input"); email.type = "email"; email.required = true; email.placeholder = "oncall@your-team.insa.gov.et"; email.setAttribute("aria-label", "Email to add");
  const label = el("input"); label.maxLength = 60; label.placeholder = "Name or role (optional)"; label.setAttribute("aria-label", "Name or role");
  const add = el("button", "Add contact", "primary"); add.type = "submit";
  form.append(email, label, add);
  const msg = el("p", "", "small");
  form.addEventListener("submit", (e) => { e.preventDefault(); run(async () => {
    await dapi("/contacts", "POST", { email: email.value, label: label.value });
    await loadContacts();
    $("notify-box").querySelector(".add-msg").textContent = "Added. We emailed " + email.value + " a confirmation link: it gets nothing until it is clicked.";
  }, add); });
  msg.className = "small add-msg";
  if (c.contacts.length <= c.max) kids.push(el("h3", "Add a contact", "small-head"), form, msg);

  // History
  if (c.history.length) {
    const d = el("details"); d.append(el("summary", "Emails sent recently (" + c.history.length + ")"));
    const hb = el("tbody");
    for (const h of c.history) hb.append(tr(td(when(h.at)), td(h.to), td(h.subject), td(h.sent ? pill("sent", "ok") : pill("not sent", "bad"))));
    const ht = el("table"); ht.append(hb); const hw = el("div", null, "table-wrap"); hw.append(ht); d.append(hw);
    kids.push(d);
  }
  box.replaceChildren(...kids);
}

async function loadApps() {
    const [products, reqs] = await Promise.all([dapi("/products"), dapi("/key-requests")]);
    const sel = $("app-product");
    const keep = sel.value;
    // One key per product: hide products that already have a waiting request or an active key.
    const taken = new Set(reqs.requests.filter((r) => r.status === "pending" || r.keyActive).map((r) => r.projectId));
    const free = products.products.filter((p) => !taken.has(p.id));
    const fresh = el("option", "My product is new (not in the list)"); fresh.value = "new";
    sel.replaceChildren(...free.map((p) => { const o = el("option", p.name); o.value = p.id; return o; }), fresh);
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    showNewProduct();
    $("app-form-done").hidden = true;
    renderApps(reqs.requests);
    if (products.kauiUrl) $("kaui-link").href = products.kauiUrl;
    return reqs.requests;
}
function showNewProduct() { $("new-product").hidden = $("app-product").value !== "new"; }
$("app-product").addEventListener("change", showNewProduct);
$("team-nav").addEventListener("click", (e) => { const b = e.target.closest("button[data-pane]"); if (!b) return;
  if (b.dataset.pane === "tools") askKeyAndOpen(); else showPane(b.dataset.pane); });

// ---------------- AI assistants (MCP): one-click MCP key and the set-up for each client ----------------
function showPane(name) {
  for (const p of ["keys", "mcp"]) $("pane-" + p).hidden = p !== name;
  document.querySelectorAll("#team-nav button[data-pane]").forEach((b) => b.classList.toggle("active", b.dataset.pane === name));
  if (name === "mcp") showMcp().catch((x) => { $("keys-error").textContent = x.message; });
}
const MCP_BASE = ((document.querySelector('meta[name="tana-api"]') || {}).content || location.origin).replace(/\/$/, "");
let mcpShown = { key: null, access: "read" };
const MCP_CLIENTS = [
  ["claude-code", "Claude Code CLI", "Run in a terminal", () => `claude mcp add --transport http tana ${mcpUrl()} \\\n  --header "Authorization: Bearer ${mcpKeyText()}"`,
    "Then type /mcp in Claude Code: tana shows as connected."],
  ["claude-desktop", "Claude Desktop", "Settings > Developer > Edit config. The file: macOS ~/Library/Application Support/Claude/claude_desktop_config.json, Windows %APPDATA%\\Claude\\claude_desktop_config.json. Restart Claude Desktop afterwards",
    () => JSON.stringify({ mcpServers: { tana: { command: "npx", args: ["-y", "mcp-remote", mcpUrl(), "--header", "Authorization:Bearer ${TANA_MCP_KEY}"], env: { TANA_MCP_KEY: mcpKeyText() } } } }, null, 2),
    "Needs Node.js. Claude Desktop reaches the server through the small mcp-remote helper (stdio)."],
  ["vscode", "VS Code", ".vscode/mcp.json in your project", () => JSON.stringify({ servers: { tana: { type: "http", url: mcpUrl(), headers: { Authorization: "Bearer " + mcpKeyText() } } } }, null, 2),
    "Use the tools in Copilot Chat, Agent mode. Do not commit this file while it holds the key."],
  ["cursor", "Cursor", "~/.cursor/mcp.json", () => JSON.stringify({ mcpServers: { tana: { url: mcpUrl(), headers: { Authorization: "Bearer " + mcpKeyText() } } } }, null, 2),
    "Restart Cursor, then turn tana on in Settings > MCP."],
  ["codex", "Codex", "~/.codex/config.toml (Windows: %USERPROFILE%\\.codex\\config.toml)", () => [`[mcp_servers.tana]`, `command = "npx"`,
    `args = ["-y", "mcp-remote", "${mcpUrl()}", "--header", "Authorization:Bearer \${TANA_MCP_KEY}"]`, `env = { TANA_MCP_KEY = "${mcpKeyText()}" }`].join("\n"),
    "Needs Node.js (for mcp-remote). Start Codex again: /mcp lists tana."],
  ["custom", "Custom SDK / code", "Any MCP client (TypeScript SDK shown)", () => [
    `import { Client } from "@modelcontextprotocol/sdk/client/index.js";`, `import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";`, ``,
    `const client = new Client({ name: "my-agent", version: "1.0.0" });`, `await client.connect(new StreamableHTTPClientTransport(new URL("${mcpUrl()}"), {`,
    `  requestInit: { headers: { Authorization: "Bearer " + process.env.TANA_MCP_KEY } },   // ${mcpShown.key ? "the MCP key you just made" : "your MCP key"}`, `}));`,
    `const { tools } = await client.listTools();`, `const plans = await client.callTool({ name: "list_plans", arguments: {} });`].join("\n"),
    "Transport: Streamable HTTP (POST JSON-RPC 2.0). Protocol versions 2025-06-18, 2025-03-26, 2024-11-05."],
];
let mcpTab = "claude-code";
const mcpUrl = () => MCP_BASE + (mcpShown.access === "read" ? "/mcp/readonly" : "/mcp");
const mcpKeyText = () => mcpShown.key || "YOUR_MCP_KEY";
function drawMcpConfig() {
  const c = MCP_CLIENTS.find((x) => x[0] === mcpTab);
  const file = { "claude-desktop": "claude_desktop_config.json", vscode: ".vscode/mcp.json", cursor: "~/.cursor/mcp.json", codex: "config.toml" }[c[0]];
  $("mcp-config-title").replaceChildren(document.createTextNode("Configure in " + c[1]), ...(file ? [document.createTextNode(" "), el("code", "(" + file + ")")] : []));
  $("mcp-config-how").textContent = c[2] + ".";
  $("mcp-config-code").textContent = c[3]();
  $("mcp-config-key").textContent = mcpShown.key ? "Your new key is filled in above. " + c[4] : "Generate an MCP key above and it is filled in here. " + c[4];
  document.querySelectorAll("#mcp-tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.c === mcpTab)));
}
async function showMcp() {
  if (!$("mcp-tabs").children.length) {
    for (const c of MCP_CLIENTS) { const b = el("button", c[1]); b.type = "button"; b.dataset.c = c[0]; b.setAttribute("role", "tab"); b.addEventListener("click", () => { mcpTab = c[0]; drawMcpConfig(); }); $("mcp-tabs").append(b); }
    $("mcp-open").addEventListener("click", () => { $("mcp-form").hidden = false; $("mcp-form").scrollIntoView({ block: "nearest", behavior: "smooth" }); });
    $("mcp-cancel").addEventListener("click", () => { $("mcp-form").hidden = true; });
    $("mcp-copy").addEventListener("click", async () => { const t = $("mcp-config-code").textContent; try { await navigator.clipboard.writeText(t); $("mcp-copy").lastChild.textContent = "Copied"; } catch { $("mcp-copy").lastChild.textContent = "Select and copy"; } setTimeout(() => { $("mcp-copy").lastChild.textContent = "Copy"; }, 1600); });
    $("mcp-form").addEventListener("submit", async (e) => {
      e.preventDefault(); const f = new FormData(e.target), btn = e.target.querySelector("button.primary"); $("mcp-form-msg").textContent = ""; btn.disabled = true;
      try {
        const out = await dapi("/mcp-keys", "POST", { appId: f.get("appId"), name: f.get("name"), env: f.get("env"), access: f.get("access") });
        mcpShown = { key: out.key, access: out.access };
        const box = $("mcp-new"); box.hidden = false; box.className = "mcp-key";
        const code = el("code", out.key), copy = el("button", "Copy key"); copy.type = "button";
        copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(out.key); copy.textContent = "Copied"; } catch { copy.textContent = "Select it"; } });
        const row = el("div", null, "row"); row.append(code, copy);
        box.replaceChildren(el("b", "Your new MCP key (" + (out.env === "live" ? "live data" : "test data") + ", " + (out.access === "read" ? "read only" : "read and change") + "): save it now, it is shown only once."), row,
          el("p", "It works only with Tana's MCP server, not with the API (your server keeps its API key). It is filled in the set-up below. Keep it out of chats and shared files; revoke it below when you stop using it.", "muted small"));
        e.target.hidden = true; e.target.reset(); drawMcpConfig(); await loadMcpKeys();
        box.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (x) { $("mcp-form-msg").textContent = x.message; } finally { btn.disabled = false; }
    });
  }
  const r = await dapi("/key-requests");
  const apps = (r.requests || []).filter((a) => a.projectId && a.status !== "rejected");
  $("mcp-app").replaceChildren(...apps.map((a) => { const o = el("option", a.app + " · " + (a.product || a.projectId) + (a.status === "approved" ? "" : " (waiting for approval: test only)")); o.value = a.id; return o; }));
  $("mcp-open").disabled = !apps.length;
  if (!apps.length) $("mcp-open").title = "Create an app in My apps first";
  drawMcpConfig(); await loadMcpKeys();
}
async function loadMcpKeys() {
  const r = await dapi("/mcp-keys"), body = $("mcp-keys-body");
  if (!r.keys.length) { const c = el("td", "No MCP keys yet. Click Generate MCP key above.", "muted"); c.colSpan = 7; body.replaceChildren(el("tr")); body.firstChild.append(c); return; }
  body.replaceChildren(...r.keys.map((k) => {
    const tr = el("tr"), act = el("td");
    if (k.active) { const b = el("button", "Revoke"); b.type = "button"; b.addEventListener("click", async () => { if (!confirm("Revoke " + k.name + "? Assistants using it stop working at once.")) return;
      b.disabled = true; try { await dapi("/mcp-keys/" + k.id + "/revoke", "POST", {}); await loadMcpKeys(); } catch (x) { b.disabled = false; alert(x.message); } }); act.append(b); }
    else act.append(el("span", "Revoked", "pill bad"));
    for (const v of [k.name, k.app, null, k.access === "read" ? "Read only" : "Read and change", null, new Date(k.createdAt).toLocaleDateString()]) tr.append(el("td", v));
    tr.children[2].append(el("span", k.env === "live" ? "Live" : "Test", "pill " + (k.env === "live" ? "info" : "wait")));
    tr.children[4].append(el("code", k.prefix + "…"));
    tr.append(act); return tr;
  }));
}

/** One row per app: waiting for INSA, key to collect once, active, or rejected (ask again). */
function renderApps(list) {
  list = list || [];
  const body = $("apps-body");
  if (!list.length) return emptyRow(body, 5, "No apps yet. Create one below.");
  // One key per product: no "Ask again" while that product already has a waiting request or an active key.
  const slot = (r) => r.projectId || "new:" + String(r.product || "").toLowerCase();
  const taken = new Set(list.filter((r) => r.status === "pending" || r.keyActive).map(slot));
  const STATE = { pending: ["Waiting for approval", "wait"], approved: ["Approved", "ok"], rejected: ["Rejected", "bad"] };
  body.replaceChildren(...list.map((a) => {
    const [label, kind] = STATE[a.status] || [a.status, ""];
    const st = td(pill(label, kind));
    if (a.status === "rejected" && a.note) st.append(el("div", "Reason: " + a.note, "muted small"));
    const key = el("td");
    // Live key: real customers and money, after INSA approved the app.
    const live = el("div", null, "key-line"); live.append(el("span", "Live", "key-tag live"));
    if (a.status === "approved" && a.keyReady) live.append(btn("Show my key", async () => {
      const k = await dapi("/key-requests/" + a.id + "/reveal", "POST");
      revealKey(k.key, "live"); await showKeysPage();
    }, "primary"));
    else if (a.status === "approved") {
      live.append(el("code", (a.keyPrefix || "") + "..."), btn("Open tools", () => askKeyAndOpen(a, "live"), "link"));
      if (a.keyActive) live.append(btn("Get a new key", () => rollKey(a, "live"), "link"));
      if (a.oldKey) live.append(el("div", "Old key " + a.oldKey.prefix + "... still works until " + when(a.oldKey.until), "muted small"));
    }
    else if (a.status === "rejected" && !taken.has(slot(a))) live.append(btn("Ask again", () => askAgain(a), "link"));
    else if (a.status === "pending") live.append(el("span", "after approval", "muted small"));
    key.append(live);
    // Test key (sandbox): fake money in the product's TEST copy, at once, no INSA approval.
    if (a.status !== "rejected") {
      const t = a.test, test = el("div", null, "key-line"); test.append(el("span", "Test", "key-tag test"));
      if (t && t.ready) test.append(btn("Show my test key", async () => {
        const k = await dapi("/key-requests/" + a.id + "/reveal", "POST", { env: "test" });
        revealKey(k.key, "test"); await showKeysPage();
      }, "primary"));
      else if (t && t.active) {
        test.append(el("code", (t.prefix || "") + "..."), btn("Open tools", () => askKeyAndOpen({ ...a, keyPrefix: t.prefix }, "test"), "link"),
          btn("Get a new test key", () => rollKey({ ...a, keyPrefix: t.prefix }, "test"), "link"));
        if (t.oldKey) test.append(el("div", "Old test key " + t.oldKey.prefix + "... still works until " + when(t.oldKey.until), "muted small"));
      }
      else if (a.projectId) test.append(btn("Get a test key", async () => { await dapi("/key-requests/" + a.id + "/test-key", "POST"); await showKeysPage(); }, "link"));
      else test.append(el("span", "when your product is created", "muted small"));
      key.append(test);
    }
    const prod = td(a.product); if (!a.projectId && a.newProduct) prod.append(el("div", "new product", "muted small"));
    return tr(td(a.app || ""), prod, td(when(a.createdAt)), st, key);
  }));
}

function revealKey(key, env = "live") {
  const box = el("div", null, "card new-key" + (env === "test" ? " test-key" : ""));
  const copy = btn("Copy", async () => { await navigator.clipboard.writeText(key); copy.textContent = "Copied"; });
  box.append(el("h2", (env === "test" ? "Your TEST key" : "Your key") + ". Copy it now: it is not shown again."), el("code", key),
    el("p", env === "test"
      ? "Use it while you build. It works on your product's TEST copy only: test buyers, fake money (the test wallet), TEST invoices. In Kaui choose My product > Switch to test data to see them."
      : "Put it in your server's settings (never in a web page or mobile app). Your server sends it in the X-API-Key header. It works with real customers and real money.", "muted small"),
    el("div", null, "row"));
  box.lastChild.append(copy, btn("Open the tools with this key", () => signIn(key), "primary"));
  $("reveal-box").replaceChildren(box);
}

/**
 * Roll key: a new key for this app at once (no waiting for INSA). The old key keeps working for the time chosen,
 * so the live website does not break while the team puts the new key on its server.
 */
function rollKey(a, env = "live") {
  const what = env === "test" ? "test key" : "key";
  const box = el("form", null, "card");
  const pick = el("select"); pick.setAttribute("aria-label", "When the old key stops");
  for (const [v, t] of [["24h", "In 24 hours (recommended)"], ["1h", "In 1 hour"], ["7d", "In 7 days"], ["now", "Right now (my key was leaked)"]]) {
    const o = el("option", t); o.value = v; pick.append(o);
  }
  const msg = el("p", "", "error");
  const go = el("button", "Make the new key", "primary"); go.type = "submit";
  const row = el("div", null, "row"); row.append(pick, go, btn("Cancel", () => $("reveal-box").replaceChildren(), "link"));
  box.append(el("h2", "Get a new " + what + " for " + (a.app || "this app")),
    el("p", "Use this if you lost your " + what + " or think someone else has it. You get a new one at once; it does not need to be approved again.", "muted small"),
    el("p", "When should the old " + what + " (" + (a.keyPrefix || "") + "...) stop working? Until then both work, so you have time to put the new one on your server.", "muted small"),
    row, msg);
  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    go.disabled = true; msg.textContent = "";
    try {
      const k = await dapi("/key-requests/" + a.id + "/roll", "POST", { overlap: pick.value, env });
      revealKey(k.key, env);
      $("reveal-box").firstChild.append(el("p", pick.value === "now" ? "The old key stopped working now." : "The old key " + k.oldKey.prefix + "... works until " + when(k.oldKey.until) + ", then it stops.", "note"));
      await loadApps();
    } catch (x) { msg.textContent = x.message; }
    finally { go.disabled = false; }
  });
  $("reveal-box").replaceChildren(box);
  box.scrollIntoView({ block: "nearest" });
  pick.focus();
}

/** Ask INSA again after a rejection: a box on the page, not a browser pop-up. */
function askAgain(a) {
  const box = el("form", null, "card");
  const input = el("input"); input.value = a.purpose || ""; input.minLength = 10; input.maxLength = 500;
  input.setAttribute("aria-label", "What changed");
  const msg = el("p", "", "error");
  const go = el("button", "Send for approval", "primary"); go.type = "submit";
  const row = el("div", null, "row"); row.append(input, go);
  box.append(el("h2", "Ask again for " + (a.app || "this app")), el("p", "What changed? Say it in one sentence (at least 10 letters).", "muted small"), row, msg);
  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const purpose = input.value.trim();
    if (purpose.length < 10) { msg.textContent = "Please write at least 10 letters."; return; }
    go.disabled = true; msg.textContent = "";
    try {
      await dapi("/apps", "POST", { name: a.app, projectId: a.projectId || "new", newProduct: a.projectId ? undefined : a.newProduct, purpose, webhookUrl: a.webhookUrl || undefined });
      await loadApps();
      $("reveal-box").replaceChildren(el("p", "Sent for approval again. Status: Waiting for approval.", "card note"));
    } catch (x) { msg.textContent = x.message; }
    finally { go.disabled = false; }
  });
  $("reveal-box").replaceChildren(box);
  box.scrollIntoView({ block: "nearest" });
  input.focus();
}

/** A box on the page (not a browser pop-up, which the browser may block) to paste the saved key. */
function askKeyAndOpen(a, env = "live") {
  const box = el("form", null, "card");
  const input = el("input"); input.type = "password"; input.placeholder = "birtu_live_..."; input.autocomplete = "off";
  input.setAttribute("aria-label", "Your saved API key");
  const msg = el("p", "", "error");
  const go = el("button", "Open the tools", "primary"); go.type = "submit";
  const row = el("div", null, "row"); row.append(input, go);
  box.append(el("h2", "Open the tools" + (a && a.app ? " for " + a.app : "") + (env === "test" ? " (test key)" : "")),
    el("p", "Paste the full key you copied when you clicked Show my key" + (a && a.keyPrefix ? " (it starts with " + a.keyPrefix + ")" : "") + ".", "muted small"),
    row, msg,
    el("p", "Lost the key? It cannot be shown again. Click Get a new key (or Get a new test key) in the table above: you get a new one at once.", "muted small"));
  box.addEventListener("submit", async (e) => {
    e.preventDefault();
    const k = input.value.trim();
    msg.textContent = "";
    if (!k) { msg.textContent = "Please paste your key first."; return; }
    if (a && a.keyPrefix && !k.startsWith(a.keyPrefix)) { msg.textContent = "This is not the key of " + (a.app || "this app") + ". It must start with " + a.keyPrefix + "."; return; }
    go.disabled = true;
    try { await signIn(k); }
    catch (x) { apiKey = null; msg.textContent = /invalid|revoked|expired/i.test(x.message) ? "This key does not work (wrong, or revoked). Check you pasted all of it." : x.message; }
    finally { go.disabled = false; }
  });
  $("reveal-box").replaceChildren(box);
  box.scrollIntoView({ block: "nearest" });
  input.focus();
}

for (const b of document.querySelectorAll("[data-show]")) {
  b.addEventListener("click", () => { $("signin-form").hidden = b.dataset.show !== "signin-form"; $("signup-form").hidden = b.dataset.show !== "signup-form"; });
}
function accountForm(id, path) {
  $(id).addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = e.target.querySelector(".error"); err.textContent = "";
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await dapi(path, "POST", f);
      setDevToken(r.token); e.target.reset(); await showKeysPage();
    } catch (x) { err.textContent = x.message; }
  });
}
accountForm("signin-form", "/login");
accountForm("signup-form", "/signup");

$("app-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("keys-error").textContent = "";
  const button = e.submitter || e.target.querySelector("button[type=submit]");
  if (button.disabled) return; // a second click while the first is still working
  const msg = $("app-form-msg");
  const say = (text, ok) => { msg.textContent = text; msg.className = "wide " + (ok ? "card note" : "error"); msg.scrollIntoView({ block: "nearest" }); };
  const f = Object.fromEntries(new FormData(e.target));
  // Plain-word checks here, so nothing is blocked silently by the browser.
  if ((f.name || "").trim().length < 2) return say("Please type an app name (at least 2 letters).");
  if (!f.projectId) return say("Choose your product, or My product is new.");
  const isNew = f.projectId === "new";
  if (isNew && (f.npName || "").trim().length < 2) return say("Please type your new product's name.");
  if (isNew && (f.npSeller || "").trim().length < 2) return say("Please type the legal seller name printed on VAT invoices.");
  if (isNew && !/^[0-9]{6,15}$/.test((f.npTin || "").trim())) return say("The seller TIN must be 6 to 15 digits.");
  if ((f.purpose || "").trim().length < 10) return say("Please say what the app does (at least 10 letters).");
  if (f.webhookUrl && !/^https?:\/\/\S+$/.test(f.webhookUrl)) return say("The webhook URL must start with https:// (or leave it empty).");
  button.disabled = true; say("Sending...", true);
  try {
    await dapi("/apps", "POST", { name: f.name, projectId: f.projectId, purpose: f.purpose, webhookUrl: f.webhookUrl || undefined,
      newProduct: isNew ? { name: f.npName, sellerName: f.npSeller, sellerTin: f.npTin } : undefined });
    e.target.reset();
    await loadApps();
    showNewProduct();
    msg.textContent = ""; msg.className = "wide";
    const done = el("p", isNew
      ? "Sent for approval. When your product is created and the app approved, you get both keys here: a test key (fake money) and the live key."
      : "Sent for approval. Your test key is ready now: click Show my test key in the table above and start building. When the app is approved, click Show my key for the live key.", "card note");
    $("reveal-box").replaceChildren(done); done.scrollIntoView({ block: "nearest" });
  } catch (x) { say(x.message); }
  finally { button.disabled = false; }
});

// Resume in this tab: the tools if a key is open, otherwise the account page. A link to a tools tab
// (#webhook, #plans, ... or #tools) asks for the key first, then opens that tab.
(async () => {
  const wanted = location.hash.slice(1);
  const k = getStored();
  if (k) { try { await signIn(k); return; } catch { apiKey = null; setStored(null); } }
  if (devToken) await showKeysPage();
  if (wanted === "mcp" && devToken) showPane("mcp");
  if (wanted === "tools" || TOOL_TABS.includes(wanted)) { pendingTab = TOOL_TABS.includes(wanted) ? wanted : "start"; askKeyAndOpen(); }
})();
