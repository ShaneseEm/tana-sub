"use strict";
// INSA pages of the admin console. They run inside Kaui (/insa/app) and talk to Tana through Kaui's server
// (/insa/api), which adds the Kaui login and the product chosen in Kaui. All data is written with textContent, never
// innerHTML, so customer-supplied names cannot inject markup.
const $ = (id) => document.getElementById(id);
let currentProject = "";
let projectList = [];
let testProducts = new Set(); // products used only by INSA's automatic tests: hidden everywhere
let me = null;
const API = "/insa/api";
const csrf = () => { const m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ""; };
const authHeaders = () => ({ "X-CSRF-Token": csrf() });
/** Address of a gateway page (product portal, API guide), which is on the gateway's own server. */
const gw = (path) => ((me && me.publicUrl) ? me.publicUrl.replace(/\/$/, "") : location.origin) + path;

// Main menu: the everyday flow (product -> API key -> plans -> customers -> invoices).
// The 4th field "more" puts a page behind the "More" button so the menu stays short.
const TABS = [
  ["overview", "Overview", "view"], ["products", "Products", "view"], ["keys", "App requests", "view"],
  ["plans", "Plans", "view"], ["customers", "Customers", "view"], ["invoices", "Invoices", "view"],
  ["integrators", "Webhooks", "view", "more"], ["payments", "Payments", "view", "more"], ["deliveries", "Deliveries", "view", "more"], ["grace", "Grace period", "view", "more"],
  ["tasks", "Tasks", "view", "more"], ["jobs", "Jobs", "view", "more"], ["apilogs", "API logs", "view", "more"], ["health", "Health", "view", "more"],
  ["reports", "Reports", "reports", "more"], ["audit", "Audit log", "audit", "more"], ["staff", "Staff", "users.manage", "more"],
];
let showMore = false;
const can = (perm) => !!me && me.permissions.includes(perm);
/** "Retry all": the result in words. */
function retryAllText(r) {
  if (!r.tried) return "Nothing to retry.";
  return "Sent " + r.tried + " again: " + r.delivered + " delivered" + (r.failed ? ", " + r.failed + " failed again" + (r.lastError ? " (" + r.lastError + ")" : "") : "") + (r.noUrl ? ", " + r.noUrl + " waiting for a URL" : "") + ".";
}
/** Jobs > Details: the customer, where it is sent, the data, and every try (automatic and by hand). */
async function webhookDetails(id, tr) {
  const d = await api("/ops/webhooks/" + id);
  const cell = el("td"); cell.colSpan = 8;
  const facts = el("dl", null, "facts");
  for (const [k, v] of [["Event", d.type + " (id " + d.id + ")"], ["Customer", d.customer ? [d.customer.name, d.customer.email, d.customer.externalKey && "product's id " + d.customer.externalKey].filter(Boolean).join(" \u00b7 ") : "\u2014"],
    ["App", d.app], ["Sent to", d.sentTo || "no webhook URL yet"], ["Next automatic try", d.nextAutomaticTry ? when(d.nextAutomaticTry) : d.status === "failed" ? "none: gave up (use Retry)" : "\u2014"]])
    facts.append(el("dt", k), el("dd", v));
  const tb = el("tbody");
  if (!d.tries.length) tb.append(row("No tries yet."));
  for (const x of d.tries) tb.append(row(when(x.at), x.byHand ? "by hand (" + (x.by || "") + ")" : "automatic", td(pill(x.delivered ? "delivered" : "failed", x.delivered ? "ok" : "bad"),
    el("span", x.delivered ? "" : " " + (x.httpStatus ? "HTTP " + x.httpStatus : "") + (x.error ? " " + x.error : ""), "muted")), x.ms + " ms"));
  const t = el("table"); const th = el("thead"); th.append(row("When", "By", "Result", "Time")); t.append(th, tb);
  const pre = el("pre", JSON.stringify(d.data, null, 2), "payload");
  cell.append(facts, el("h4", "Data sent"), pre, el("h4", "Every try (" + d.tries.length + ")"), t);
  tr.replaceChildren(cell); tr.hidden = false; tr.className = "details-row";
}
/** Set by "See in Jobs" on the Tasks page: the item to highlight on the Jobs page. */
let jobsFocus = null;

async function api(path, options = {}) {
  // Every call is scoped to the product chosen in the top bar.
  const unscoped = ["/projects", "/me", "/users"].includes(path) || path.startsWith("/users/") || path.startsWith("/key-requests");
  const scoped = currentProject && !unscoped ? path + (path.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(currentProject) : path;
  const res = await fetch(API + scoped, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...authHeaders(), ...(options.headers || {}) },
  });
  // A session that ended: Kaui answers 401 or with its sign-in page. Open the sign-in page for the whole window.
  if (res.status === 401 || (res.redirected && /\/users\/sign_in/.test(res.url))) { window.top.location.href = "/users/sign_in?expired=1"; throw new Error("Your session ended. Please sign in again."); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body.error && body.error.message) || "Request failed (" + res.status + ")");
  return body;
}
const post = (path, data, method = "POST") => api(path, { method, body: JSON.stringify(data || {}) });

const money = (n, cur) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + (cur || "ETB");
const minor = (m, cur) => money(Number(m || 0) / 100, cur);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };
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

const pill = (text, kind) => el("span", text, "pill " + (kind || ""));
const td = (...kids) => { const c = el("td"); c.append(...kids.map((k) => (typeof k === "string" ? document.createTextNode(k) : k))); return c; };
const row = (...cells) => { const tr = el("tr"); tr.append(...cells.map((c) => (c instanceof HTMLElement && c.tagName === "TD" ? c : td(c == null ? "" : c)))); return tr; };
const button = (text, cls, fn) => { const b = el("button", text, cls || "link"); b.type = "button"; b.addEventListener("click", () => Promise.resolve(fn()).catch(showError)); return b; };
const when = (d) => (d ? new Date(d).toLocaleString() : "");
const day = (d) => (d ? new Date(d).toLocaleDateString() : "");
const stageKind = { CLEAR: "ok", GRACE: "warn", LIMITED: "warn", SUSPENDED: "bad", CANCELLED: "bad" };
const payKind = { SUCCESS: "ok", PENDING: "warn", PAYMENT_FAILURE: "bad", PLUGIN_FAILURE: "bad", UNKNOWN: "bad", paid: "ok", pending: "warn", open: "info", failed: "bad", expired: "", cancelled: "" };
const empty = (tbody, cols, text) => { const c = el("td", text, "muted"); c.colSpan = cols; const tr = el("tr"); tr.append(c); tbody.replaceChildren(tr); };
function showError(e) { $("page-error").textContent = e.message || String(e); window.scrollTo({ top: 0, behavior: "smooth" }); }
function note(text) { $("page-note").textContent = text; setTimeout(() => { if ($("page-note").textContent === text) $("page-note").textContent = ""; }, 10000); }
$("page-note").addEventListener("click", () => { $("page-note").textContent = ""; });
function ask(question, min = 5) {
  const v = prompt(question);
  if (v === null) return null;
  if (v.trim().length < min) { showError(new Error("Please give at least " + min + " characters.")); return null; }
  return v.trim();
}


const loaders = {
  async overview() {
    const o = await api("/overview");
    const d = o.dashboard;
    const cur = projectList.find((p) => p.id === o.project);
    $("ov-project").textContent = cur ? cur.name : o.project;
    const stat = (label, value, sub, kind) => { const c = el("div", null, "card stat " + (kind || "")); c.append(el("div", label, "label"), el("div", value, "value"), el("div", sub || "", "sub")); return c; };
    // Four numbers always; the others only when something is wrong (not zero).
    const extra = [
      d.failedPayments30d ? stat("Failed payments (30 days)", String(d.failedPayments30d), "", "red") : null,
      o.delivery.failed ? stat("Webhooks not delivered", String(o.delivery.failed), o.delivery.retrying + " retrying", "red") : null,
      o.transfersToReview ? stat("Bank transfers to check", String(o.transfersToReview), "", "orange") : null,
    ].filter(Boolean);
    $("stats").replaceChildren(
      stat("Revenue this month", minor(d.revenueThisMonthMinor, d.currency), "paid invoices", "green"),
      stat("Active subscribers", String(d.activeSubscriptions), d.inTrial ? d.inTrial + " in free trial" : ""),
      stat("Late payers", String(d.overdue.customers), minor(d.overdue.amountMinor, d.currency) + " owed", d.overdue.customers ? "orange" : ""),
      stat("Cancelled (30 days)", d.churn30d.cancelled + " (" + d.churn30d.ratePct + "%)", ""),
      ...extra,
    );
    const rev = $("revenue-body");
    if (!d.revenueByMonth.length) empty(rev, 3, "No tax invoices yet.");
    else rev.replaceChildren(...d.revenueByMonth.slice().reverse().map((m) => row(m.month, td(minor(m.netMinor, d.currency)), td(minor(m.grossMinor, d.currency)))));
    rev.querySelectorAll("td:nth-child(n+2)").forEach((c) => c.classList.add("num"));
    const stages = Object.entries(d.overdue.byStage).filter(([, n]) => n > 0);
    if (!stages.length) empty($("stage-body"), 2, "Everyone has paid.");
    else $("stage-body").replaceChildren(...stages.map(([s, n]) => { const r = row(td(pill(s, stageKind[s])), String(n)); r.lastChild.className = "num"; return r; }));
    // Needs attention: one line per KIND of problem (like a dashboard), not one card per failed webhook.
    // The details, with Why / Effect / What to do and Retry all, are on Operations > Tasks.
    const groups = new Map();
    for (const a of o.alerts) { const g = groups.get(a.kind) || { kind: a.kind, items: [], first: a }; g.items.push(a); groups.set(a.kind, g); }
    const KIND = { delivery_failed: ["Webhooks not delivered", "Tana gave up sending them: the product's server refused or did not answer.", "jobs"],
      no_webhook_url: ["Apps without a webhook URL", "Their events wait: nothing can be sent until the product team saves a URL.", "tasks"],
      reconciliation_mismatch: ["Payment reconciliation differences", "The provider's statement and Tana's records do not match.", "payments"] };
    $("alerts").replaceChildren(...(groups.size ? [...groups.values()].map((g) => {
      const [title, why, tab] = KIND[g.kind] || [g.kind.replace(/^system_/, "").replace(/_/g, " "), g.first.message, "tasks"];
      const c = el("div", null, "card alert attn-row");
      const text = el("div");
      const head = el("div", null, "attn-head"); head.append(el("strong", title), el("span", String(g.items.length), "attn-count"));
      text.append(head, el("div", g.items.length === 1 ? g.first.message : why, "muted small"), el("div", "Latest " + when(g.items[0].createdAt) + (g.items.some((x) => x.emailed) ? " · emailed" : ""), "when"));
      c.append(text);
      const acts = el("div", null, "actions");
      { const b = button("Open " + (tab === "jobs" ? "Jobs" : tab === "payments" ? "Payments" : "Tasks"), "primary", () => openTab(tab)); b.append(icon("arrow")); acts.append(b); }
      if (can("support")) acts.append(button(g.items.length > 1 ? "Dismiss all " + g.items.length : "Dismiss", "link", async () => {
        if (g.items.length > 1 && !confirm("Dismiss all " + g.items.length + " alerts of this kind?")) return;
        for (const a of g.items) await post("/alerts/" + a.id + "/dismiss");
        await loaders.overview();
      }));
      c.append(acts);
      return c;
    }) : [iconText("circleCheck", "Nothing needs attention.", "p", "empty-ok")]));
  },

  async products() {
    await loadProjects();
    $("products-body").replaceChildren(...projectList.map((p) => {
      const act = el("td");
      if (p.id === currentProject) act.append(pill("this tenant", "info"));
      return row(p.name, p.id, p.invoiceCode || "(none)", p.sellerTin, (p.vatRateBp / 100) + "%", p.pricesIncludeVat ? "include VAT" : "before VAT", act);
    }));
    const cur = projectList.find((p) => p.id === currentProject);
    const f = $("settings-form");
    if (cur) { f.bankDetails.value = cur.bankDetails || ""; f.sellerAddress.value = cur.sellerAddress || "";
      f.allowDuplicateEmails.checked = !!cur.allowDuplicateEmails; f.allowSameSubscription.checked = !!cur.allowSameSubscription; }
    f.querySelectorAll("input,textarea,button").forEach((x) => { x.disabled = !can("products.manage"); });
    $("product-form").hidden = !can("products.manage");
  },

  async customers() {
    const rows = await api("/customers");
    const body = $("customers-body");
    if (!rows.length) return empty(body, 6, "No customers yet.");
    body.replaceChildren(...rows.map((c) => {
      const name = td(el("div", c.name || "(no name)"), el("div", c.email || c.externalKey || "", "muted"));
      const sub = td(c.subscriptionState ? pill(c.subscriptionState + (c.phase === "TRIAL" ? " (trial)" : ""), c.subscriptionState === "ACTIVE" ? "ok" : "bad") : "none");
      const stage = td(pill(c.stage, stageKind[c.stage]));
      if (c.graceExtendedUntil) stage.append(el("div", "extended to " + day(c.graceExtendedUntil), "muted small"));
      const bal = td(money(c.balance, c.currency)); bal.className = "num";
      return row(name, c.plan || "none", sub, stage, bal, td(button("Open", "link", () => openCustomer(c.id))));
    }));
  },

  async plans() {
    const plans = await api("/plans");
    const current = projectList.find((p) => p.id === currentProject);
    $("plans-product").textContent = current ? "of " + current.name : "";
    $("plan-form").hidden = !can("plans.manage");
    const period = { MONTHLY: "month", QUARTERLY: "quarter", ANNUAL: "year" };
    if (!plans.length) { $("plans").replaceChildren(el("p", "This product has no plans yet. Add the first one below.", "muted")); return; }
    $("plans").replaceChildren(...plans.sort((a, b) => a.retired - b.retired || a.price - b.price).map((p) => {
      const c = el("div", null, "card plan" + (p.retired ? " retired" : ""));
      const head = el("div", p.product, "product");
      if (p.retired) head.append(document.createTextNode(" "), pill("retired", "bad"));
      const kind = { flat: "Fixed price", per_user: "Per user", addon: "Add-on", usage: "Pay per use" }[p.type] || "";
      if (kind) head.append(document.createTextNode(" "), pill(kind, p.type === "addon" ? "warn" : "info"));
      const each = p.type === "per_user" ? " per user" : p.type === "addon" ? " each" : "";
      if (p.type === "usage") c.append(el("div", money(p.unitPrice, p.currency), "price"), el("div", "per " + p.unit + (p.price ? " + " + money(p.price, p.currency) + " per " + (period[p.billingPeriod] || "") : "") + ", billed after use", "period"));
      else c.append(el("div", money(p.price, p.currency), "price"), el("div", each.trim() ? each.trim() + " per " + (period[p.billingPeriod] || p.billingPeriod) : "per " + (period[p.billingPeriod] || p.billingPeriod), "period"));
      if (p.type === "per_user" && p.minQuantity > 1) c.append(el("div", "at least " + p.minQuantity + " users", "trial"));
      const feats = Object.entries(p.features || {});
      if (feats.length) c.append(el("div", feats.map(([k, v]) => v === true ? k : k + ": " + (v === false ? "no" : v)).join(" · "), "muted small"));
      if (p.trialDays) c.append(el("div", p.trialDays + "-day free trial", "trial"));
      c.append(el("code", p.plan));
      if (can("plans.manage")) {
        const actions = el("div", null, "actions");
        actions.append(button("Change price", "link", async () => {
          const v = prompt("New price in " + p.currency + " for " + p.plan + ".\nNew buyers pay this; existing subscribers keep " + money(p.price, p.currency) + ".", String(p.price));
          if (v === null) return;
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) throw new Error("Enter a price of zero or more.");
          const reason = ask("Why is the price changing? (kept in the audit log)");
          if (!reason) return;
          await post("/plans/" + encodeURIComponent(p.plan) + "/price", { price: n, reason });
          note("Price changed. New buyers pay the new price; existing subscribers keep theirs.");
          await loaders.plans();
        }));
        actions.append(button(p.retired ? "Sell again" : "Retire", "link", async () => {
          if (!p.retired && !confirm("Retire " + p.plan + "? New customers can no longer buy it. Existing subscribers are not affected.")) return;
          await post("/plans/" + encodeURIComponent(p.plan) + "/retire", { retired: !p.retired });
          await loaders.plans();
        }));
        c.append(actions);
      }
      return c;
    }));
  },

  async grace() {
    const g = await api("/grace");
    $("grace-meta").textContent = g.isDefault ? "default policy" : "saved by " + g.updatedBy + " on " + when(g.updatedAt);
    const meaning = { GRACE: "Full access", LIMITED: "Limited features, no plan changes", SUSPENDED: "No access, data kept", CANCELLED: "No access, ended by policy" };
    $("grace-body").replaceChildren(...Object.entries(g.policy.stages).map(([stage, s]) => {
      const on = el("input"); on.type = "checkbox"; on.name = stage + ".enabled"; on.checked = s.enabled;
      const dayIn = el("input"); dayIn.type = "number"; dayIn.min = "1"; dayIn.max = "365"; dayIn.name = stage + ".day"; dayIn.value = s.day || ""; dayIn.className = "short";
      const tell = el("input"); tell.type = "checkbox"; tell.name = stage + ".notify"; tell.checked = s.notifyIntegrator;
      return row(td(pill(stage, stageKind[stage])), meaning[stage], td(on), td(dayIn), td(tell));
    }));
    const f = $("grace-form");
    f.querySelectorAll("input,button").forEach((x) => { x.disabled = !can("grace.manage"); });
  },

  async invoices(sync) {
    const r = await api("/invoices" + (sync ? "?sync=1" : ""));
    const ok = r.integrity.seriesWithGaps === 0 && r.integrity.unbalancedLedgerTxns === 0;
    $("inv-integrity").textContent = ok ? "numbering gap-free, ledger balanced" : "INTEGRITY PROBLEM: " + JSON.stringify(r.integrity);
    const body = $("invoices-body");
    if (!r.invoices.length) return empty(body, 8, "No invoices yet. Use Refresh from billing.");
    const kinds = { tax: ["Tax invoice", "ok"], proforma: ["Proforma", "info"], credit_note: ["Credit note", "warn"] };
    const credited = new Set(r.invoices.filter((i) => i.creditFor).map((i) => i.creditFor));
    body.replaceChildren(...r.invoices.map((i) => {
      const act = td(button("PDF", "link", () => openBlob("/invoices/" + i.id + "/pdf")));
      if (i.kind === "tax" && !credited.has(i.id) && can("finance")) {
        act.append(button("Credit note", "link", async () => {
          const reason = ask("Reason for the credit note against " + i.number + " (this cannot be undone):");
          if (!reason) return;
          const refund = confirm("Also refund " + minor(i.totalMinor, i.currency) + " to the customer?\n\nOK = refund the money now and issue the credit note.\nCancel = issue the credit note only (a correction, no money moves).");
          const out = await post("/invoices/" + i.id + "/credit-note", { reason, refund });
          note(refund ? "Refunded and credit note " + (out.creditNote || "") + " issued." : "Credit note issued.");
          await loaders.invoices();
        }));
      }
      const num = td(el("div", i.number)); if (i.creditForNumber) num.append(el("div", "credits " + i.creditForNumber, "muted"));
      const buyer = td(el("div", i.buyerName), el("div", i.buyerTin ? "TIN " + i.buyerTin : "no TIN", "muted"));
      const cells = [td(minor(i.netMinor, i.currency)), td(minor(i.vatMinor, i.currency)), td(minor(i.totalMinor, i.currency))];
      cells.forEach((c) => { c.className = "num"; });
      return row(num, td(pill(kinds[i.kind][0], kinds[i.kind][1])), buyer, day(i.issuedAt), ...cells, act);
    }));
  },

  async payments() {
    const [channels, transfers, checkouts, recon, pays] = await Promise.all([api("/payment-channels"), api("/bank-transfers"), api("/checkouts"), api("/reconciliation"), api("/payments")]);
    $("channels").replaceChildren(...channels.map((c) => {
      const card = el("div", null, "card channel " + (c.ready ? "ready" : "off"));
      card.append(el("strong", c.label), pill(c.ready ? "ready" : "not connected", c.ready ? "ok" : ""));
      if (c.note) card.append(el("div", c.note, "muted small"));
      return card;
    }));
    $("recon-channel").replaceChildren(...channels.map((c) => { const o = el("option", c.label); o.value = c.id; return o; }));
    $("recon-form").hidden = !can("finance");
    const tb = $("transfers-body");
    if (!transfers.length) empty(tb, 7, "No bank transfers submitted.");
    else tb.replaceChildren(...transfers.map((t) => {
      const act = el("td");
      if (can("finance")) {
        act.append(button("Proof", "link", () => openBlob("/bank-transfers/" + t.id + "/proof")));
        if (t.status === "submitted") {
          act.append(button("Confirm payment", "link", async () => {
            const reason = ask("What did you check? (e.g. found ref " + t.reference + " on the CBE statement of today)");
            if (!reason) return;
            if (!confirm("Confirm this bank transfer? The invoice is marked paid now.")) return;
            await post("/bank-transfers/" + t.id + "/confirm", { reason });
            note("Payment confirmed. The invoice is paid.");
            await loaders.payments();
          }));
          act.append(button("Reject", "link", async () => {
            const reason = ask("Why is this transfer rejected?");
            if (!reason) return;
            await post("/bank-transfers/" + t.id + "/reject", { reason });
            await loaders.payments();
          }));
        }
      }
      const amt = td(minor(t.amountMinor, t.currency)); amt.className = "num";
      return row(when(t.submittedAt), t.payer, t.reference, t.invoiceNumber || "", amt, td(pill(t.status.replace("_", " "), t.status === "approved" ? "ok" : t.status === "rejected" ? "bad" : "warn")), act);
    }));
    const cb = $("checkouts-body");
    if (!checkouts.length) empty(cb, 6, "No pay links yet.");
    else cb.replaceChildren(...checkouts.map((c) => { const a = td(minor(c.amountMinor, c.currency)); a.className = "num"; return row(when(c.createdAt), c.channel || "(not started)", c.providerRef || "", a, td(pill(c.status, payKind[c.status])), td(el("span", c.lastError || "", "muted small"))); }));
    const rb = $("recon-body");
    if (!recon.length) empty(rb, 8, "No reconciliation runs yet. The automatic daily check also appears here.");
    else rb.replaceChildren(...recon.map((r) => {
      const cells = [r.matched, r.mismatched, r.missingInStatement, r.unknownInStatement].map((n) => { const c = td(String(n)); c.className = "num" + (n && n !== r.matched ? " bad-text" : ""); return c; });
      return row(when(r.runAt), r.source, r.runBy, ...cells, td(r.items.length ? button("Details", "link", () => alert(r.items.map((i) => i.result + "  " + i.ref + (i.ours ? "  ours " + (i.ours / 100).toFixed(2) : "") + (i.statement ? "  statement " + (i.statement / 100).toFixed(2) : "")).join("\n"))) : ""));
    }));
    const pb = $("payments-body");
    if (!pays.length) empty(pb, 6, "No payments yet.");
    else pb.replaceChildren(...pays.map((p) => { const a = td(money(p.amount, p.currency)); a.className = "num"; return row(String(p.number), when(p.date), p.type || "", p.method || "plugin", td(pill(p.status, payKind[p.status])), a); }));
  },

  async integrators() {
    const rows = await api("/integrators");
    const box = $("integrators");
    $("integrator-form").hidden = !can("integrators.manage");
    if (!rows.length) { box.replaceChildren(el("p", "No integrators yet.", "muted")); return; }
    box.replaceChildren(...rows.map((i) => {
      const card = el("div", null, "card integrator");
      const h = el("h3", i.name);
      h.append(i.callbackUrl ? pill("webhook", "ok") : pill("no webhook URL yet: events are waiting", "warn"));
      if (i.receivesPortalSignups) h.append(pill("receives portal sign-ups", "info"));
      if (i.requireSignature) h.append(pill("signed requests required", "info"));
      if (i.pending) h.append(pill(i.pending + " waiting", "warn"));
      if (i.failed) h.append(pill(i.failed + " failed", "bad"));
      const form = el("form");
      const field = (label, input, cls) => { const l = el("label", label + " ", cls); l.append(input); return l; };
      const url = el("input"); url.type = "url"; url.placeholder = "https://partner.example/billing-events"; url.value = i.callbackUrl || "";
      const cname = el("input"); cname.value = i.contactName || ""; cname.maxLength = 100;
      const cmail = el("input"); cmail.type = "email"; cmail.value = i.contactEmail || "";
      const sig = el("input"); sig.type = "checkbox"; sig.checked = !!i.requireSignature;
      const sigL = el("label", null, "check"); sigL.append(sig, document.createTextNode(" Require signed API requests"));
      const save = el("button", "Save", "primary"); save.type = "submit";
      form.append(field("Webhook URL (https)", url, "grow"), field("Contact name", cname), field("Contact email", cmail), sigL, save);
      const msg = el("div", "", "note muted");
      form.addEventListener("submit", async (e) => {
        e.preventDefault(); msg.textContent = "";
        try { await post("/integrators/" + i.id, { callbackUrl: url.value, contactName: cname.value, contactEmail: cmail.value, requireSignature: sig.checked }); await loaders.integrators(); }
        catch (err) { msg.textContent = err.message; msg.className = "note error"; }
      });
      if (!can("integrators.manage")) form.querySelectorAll("input,select,button").forEach((x) => { x.disabled = true; });
      const secretRow = el("div", null, "note");
      if (can("integrators.manage")) secretRow.append(button("Show signing secret", "link", async () => {
        const r = await api("/integrators/" + i.id + "/secret");
        secretRow.replaceChildren(el("span", "Signing secret (webhooks and signed requests): ", "muted"), el("code", r.webhookSecret, "secret"));
      }));
      card.append(h, form, secretRow, msg);
      return card;
    }));
  },

  // ---- operations (gateway/src/operations.ts) ----
  async tasks() {
    const t = await api("/ops/tasks");
    const box = $("ops-attention");
    if (!t.attention.length) box.replaceChildren(iconText("circleCheck", "Nothing needs attention.", "p", "empty-ok"));
    else box.replaceChildren(...t.attention.map((a) => {
      const c = el("div", null, "card ops-item ops-" + a.kind);
      const text = el("div"); text.append(el("strong", a.title));
      // Why / Effect / What to do / the items involved (items without them keep their one-line detail)
      const dl = el("dl", null, "ops-why");
      for (const [k, v] of [["Why", a.reason], ["Effect", a.effect], ["What to do", a.todo]]) if (v) dl.append(el("dt", k), el("dd", v));
      text.append(dl.children.length ? dl : el("div", a.detail, "muted"));
      if (a.items && a.items.length) {
        const ul = el("ul", null, "ops-items");
        for (const i of a.items) { const li = el("li"); li.append(el("span", i.label)); if (i.detail) li.append(el("span", " \u2014 " + i.detail, "muted")); if (i.at) li.append(el("span", " \u00b7 " + when(i.at), "muted")); ul.append(li); }
        if (a.more) ul.append(el("li", "and " + a.more + " more", "muted"));
        text.append(ul);
      } else if (a.at) text.append(el("div", when(a.at), "muted small"));
      const result = el("div", null, "small"); text.append(result);
      const act = el("div", null, "actions");
      if (a.action === "retry_all" && can("support")) act.append(button("Retry all (" + a.count + ")", "primary", async () => {
        result.textContent = "Sending them again now...";
        const r = await post("/ops/webhooks/retry-all", { appId: a.ref });
        result.textContent = retryAllText(r); setTimeout(() => loaders.tasks().catch(() => {}), 5000);
      }));
      if (a.action === "dismiss" && can("support")) act.append(button("Dismiss", "link", async () => { await post("/alerts/" + a.ref + "/dismiss"); await loaders.tasks(); }));
      const go = { late_buyers: "customers", bank_transfers: "payments", app_requests: "keys" }[a.kind];
      if (go) act.append(button("Open", "link", () => openTab(go)));
      // Problems in the machine's work: open the exact item on the Jobs page (highlighted there).
      const inJobs = { webhook_failed: "webhook", jobs_failed: "scheduled", stuck_payments: "payments" }[a.kind];
      if (inJobs) act.append(button("See in Jobs", "link", () => { jobsFocus = { part: inJobs, id: a.ref }; openTab("jobs"); }));
      c.append(text, act);
      return c;
    }));
    $("task-form").hidden = !can("support");
    const body = $("todo-body");
    if (!t.todo.length) return empty(body, 4, "No tasks yet.");
    body.replaceChildren(...t.todo.map((x) => {
      const act = el("td");
      if (!x.done && can("support")) act.append(button("Done", "link", async () => { await post("/ops/tasks/" + x.id + "/done"); await loaders.tasks(); }));
      else if (x.done) act.append(el("span", "done by " + x.doneBy, "muted small"));
      const text = td(x.text); if (x.done) text.className = "muted done";
      return row(when(x.createdAt), text, x.by, act);
    }));
  },

  async jobs() {
    const focus = jobsFocus; jobsFocus = null;
    const j = await api("/ops/jobs");
    const w = j.webhooks;
    const stat = (v, l, k) => { const b = el("div", null, "stat " + (k || "")); b.append(el("div", String(v), "v"), el("div", l, "l")); return b; };
    const rt = w.rating || { rate: null, label: "No webhooks yet", level: "none" };
    const rating = stat(rt.rate === null ? "–" : rt.rate + "%", "delivery rating: " + rt.label, rt.level === "good" ? "ok" : rt.level === "none" ? "" : rt.level);
    rating.title = rt.rate === null ? "No webhook finished in the last 24 hours" : rt.delivered + " delivered, " + rt.failed + " failed in the last 24 hours (99%+ Excellent, 95%+ Good, 80%+ Fair)";
    $("jobs-stats").replaceChildren(rating, stat(w.queued, "webhooks queued"), stat(w.retrying, "retrying", w.retrying ? "warn" : ""), stat(w.failed, "failed", w.failed ? "bad" : ""),
      stat(w.delivered24h, "delivered, 24 h", "ok"), stat(j.scheduled.filter((x) => x.status === "waiting").length, "scheduled jobs waiting"), stat(j.paymentChecks.length, "payment checks"));
    const label = { pending: ["queued", "warn"], retrying: ["retrying", "warn"], failed: ["failed", "bad"], waiting_url: ["waiting for URL", "warn"] };
    const wb = $("jobs-webhooks");
    const failedN = w.items.filter((e) => e.status === "failed").length;
    const all = $("jobs-retry-all"); all.replaceChildren();
    if (failedN && can("support")) {
      const res = el("span", null, "small");
      all.append(button("Retry all failed (" + failedN + ")", "primary", async () => {
        res.textContent = " Sending them again now..."; const r = await post("/ops/webhooks/retry-all", {});
        res.textContent = " " + retryAllText(r); setTimeout(() => loaders.jobs().catch(() => {}), 5000);
      }), res);
    }
    if (!w.items.length) empty(wb, 8, "Queue is empty: every event was delivered.");
    else wb.replaceChildren(...w.items.flatMap((e) => {
      const [l, k] = label[e.status] || [e.status, ""];
      const status = td(pill(l, k)), lastSpan = el("span", e.lastError || (e.lastStatus ? "HTTP " + e.lastStatus : ""), "muted"), tries = td(String(e.attempts));
      const details = el("tr"); details.hidden = true;
      const act = el("td");
      // Retry = send this webhook again NOW (same event) and show the product server's answer right here.
      if (can("support")) act.append(button("Retry", "link", async () => {
        if (e.status === "waiting_url") { showError(new Error(e.app + " has no webhook URL yet: nowhere to send it. The product team sets it (Jobs page or Developer tools).")); return; }
        lastSpan.textContent = "sending...";
        const r = await post("/ops/webhooks/" + e.id + "/retry");
        status.replaceChildren(pill(r.delivered ? "delivered" : r.status, r.delivered ? "ok" : "bad"));
        lastSpan.className = r.delivered ? "" : "bad";
        lastSpan.replaceChildren(iconText(r.delivered ? "check" : "x", (r.delivered ? "Delivered now: HTTP " + r.httpStatus : "Not delivered: " + (r.httpStatus ? "HTTP " + r.httpStatus : r.error)) + " (" + r.ms + " ms, by hand)"));
        tries.textContent = String(Number(tries.textContent) + 1);
        if (!details.hidden) await webhookDetails(e.id, details);
      }));
      act.append(button("Details", "link", async () => { if (!details.hidden) { details.hidden = true; return; } await webhookDetails(e.id, details); }));
      const r = row(e.type, e.customerName || (e.customerId ? e.customerId.slice(0, 8) + "..." : ""), e.app, status, tries,
        e.status === "failed" || e.status === "waiting_url" ? "" : when(e.nextAttemptAt), td(lastSpan), act);
      if (focus && focus.part === "webhook" && focus.id === e.id) { r.classList.add("focus"); setTimeout(() => r.scrollIntoView({ block: "center" }), 50); }
      return [r, details];
    }));
    const sb = $("jobs-scheduled");
    if (!j.scheduled.length) empty(sb, 5, "No scheduled jobs.");
    else sb.replaceChildren(...j.scheduled.map((x) => {
      const act = el("td");
      if (x.status === "failed" && can("support")) act.append(button("Retry", "link", async () => { await post("/ops/jobs/" + x.id + "/retry"); await loaders.jobs(); }));
      return row(x.kind, x.customerId ? td(button("Open", "link", () => openCustomer(x.customerId))) : "", when(x.runAt),
        td(pill(x.status, { done: "ok", failed: "bad", waiting: "warn", running: "warn" }[x.status])), act);
    }));
    const pb = $("jobs-payments");
    if (!j.paymentChecks.length) empty(pb, 5, "No payments waiting for a provider.");
    else pb.replaceChildren(...j.paymentChecks.map((c) => row(when(c.startedAt), c.channel || "", c.providerRef || "", money(Number(c.amountMinor) / 100, c.currency), td(el("span", c.lastError || "", "muted")))));
  },

  /** System health (gateway health.ts): every part, with what is wrong; system alerts at the top. */
  async health() {
    const h = await api("/ops/health");
    const LV = { ok: ["working", "ok"], warn: ["needs a look", "warn"], fail: ["NOT WORKING", "bad"], off: ["not set up", ""] };
    const n = (lv) => h.checks.filter((c) => c.level === lv).length;
    const stat = (v, l, k) => { const b = el("div", null, "stat " + (k || "")); b.append(el("div", String(v), "v"), el("div", l, "l")); return b; };
    $("health-stats").replaceChildren(stat(n("ok"), "working", "ok"), stat(n("warn"), "need a look", n("warn") ? "warn" : ""), stat(n("fail"), "not working", n("fail") ? "bad" : ""), stat(n("off"), "not set up"));
    $("health-at").textContent = "checked " + when(h.at);
    const box = $("health-alerts");
    box.replaceChildren(...h.alerts.map((a) => { const c = el("div", null, "card alert bad"); c.append(el("strong", "Open alert: "), document.createTextNode(a.message + " (since " + when(a.createdAt) + (a.emailed ? ", emailed" : "") + ")")); return c; }));
    const body = $("health-body");
    body.replaceChildren(...h.checks.map((c) => { const [t, k] = LV[c.level] || [c.level, ""]; return row(c.label, td(pill(t, k)), c.detail, c.ms != null ? c.ms + " ms" : ""); }));
    $("health-notes").textContent = (h.emailTo ? "Alerts are emailed to " + h.emailTo + "." : "Alert emails are OFF (set SMTP_URL and ALERT_EMAIL_TO): alerts only show here and in Tasks.")
      + (h.monitorToken ? " Your monitor polls /health/ready with HEALTH_TOKEN." : " Set HEALTH_TOKEN and let your monitoring tool poll /health/ready every minute: a gateway that is down cannot send its own alert.");
  },
  async apilogs() {
    const sel = $("api-app"), keep = sel.value;
    const q = new URLSearchParams(); if (keep) q.set("app", keep); if ($("api-errors").checked) q.set("errors", "1");
    const l = await api("/ops/api-logs" + (q.toString() ? "?" + q : ""));
    sel.replaceChildren(el("option", "All apps"), ...l.apps.map((a) => { const o = el("option", a); o.value = a; return o; })); sel.options[0].value = ""; sel.value = keep;
    const s = l.last24h;
    const stat = (v, lbl, k) => { const b = el("div", null, "stat " + (k || "")); b.append(el("div", String(v), "v"), el("div", lbl, "l")); return b; };
    $("api-stats").replaceChildren(stat(s.calls, "calls, 24 h"), stat(s.errors, "errors, 24 h", s.errors ? "bad" : "ok"), stat(s.avgMs + " ms", "average time"), stat(s.p95Ms + " ms", "95% faster than"));
    const body = $("api-body");
    if (!l.calls.length) return empty(body, 6, keep || $("api-errors").checked ? "No calls match." : "No API calls yet.");
    body.replaceChildren(...l.calls.map((c) => row(when(c.at), td(c.app, el("div", c.key, "muted small")), td(el("code", c.method + " " + c.route)),
      td(pill(String(c.status), c.status >= 500 ? "bad" : c.status >= 400 ? "warn" : "ok")), c.ms + " ms", td(el("span", c.error || "", "muted")))));
  },

  async deliveries() {
    const [rows, ov] = await Promise.all([api("/deliveries"), api("/overview")]);
    const d = ov.delivery;
    $("del-summary").textContent = d.failed + " failed, " + d.retrying + " retrying, " + d.waitingForWebhookUrl + " waiting for a webhook URL";
    const body = $("deliveries-body");
    if (!rows.length) return empty(body, 8, "No events yet.");
    const kind = { acked: "ok", pending: "warn", failed: "bad" };
    const label = { acked: "delivered", pending: "waiting", failed: "failed" };
    body.replaceChildren(...rows.map((e) => {
      const last = e.lastError ? e.lastError : (e.lastStatus ? "HTTP " + e.lastStatus : (e.status === "pending" && !e.attempts ? "waiting to be sent" : ""));
      const act = el("td");
      if (e.status !== "acked" && can("support")) act.append(button("Replay", "link", async () => { await post("/deliveries/" + e.id + "/replay"); await loaders.deliveries(); }));
      return row(e.seq, e.type, e.integrator, td(pill(label[e.status] || e.status, kind[e.status])), String(e.attempts), td(el("span", last, "muted")), when(e.createdAt), act);
    }));
  },

  async keys() {
    const [reqs, r, integs] = await Promise.all([api("/key-requests"), api("/keys"), api("/integrators").catch(() => [])]);
    const all = (reqs.requests || []).filter((q) => !testProducts.has(q.projectId));
    // 1. Waiting for INSA (all products): one card per request with Approve / Reject.
    const pending = all.filter((q) => q.status === "pending");
    setBadge(pending.length);
    $("requests").replaceChildren(...(pending.length ? pending.map((q) => {
      const c = el("div", null, "card request");
      const text = el("div");
      text.append(el("div", q.app || "(no name)", "req-app"),
        el("div", (q.developer.organization || q.developer.name) + " · " + q.developer.email + " · for " + (q.product || q.projectId), "muted"),
        !q.projectId && q.newProduct ? el("div", "NEW PRODUCT: " + q.newProduct.name + " · seller " + q.newProduct.sellerName + " · TIN " + q.newProduct.sellerTin, "req-new") : "",
        el("div", q.purpose || "", "req-purpose"),
        el("div", "Asked " + when(q.createdAt), "muted small"));
      const act = el("div", null, "actions");
      if (can("keys.manage")) {
        act.append(button(!q.projectId && q.newProduct ? "Create product and approve" : "Approve", "primary", async () => {
          const fresh = !q.projectId && q.newProduct;
          if (!confirm(fresh ? "Create the new product " + q.newProduct.name + " (seller " + q.newProduct.sellerName + ", TIN " + q.newProduct.sellerTin + ") and approve " + (q.app || "this app") + "? Its live key is made now and shown once to the team."
            : "Approve " + (q.app || "this app") + "? Its live key is made now and shown once to the team.")) return;
          const r = await post("/key-requests/" + q.id + "/approve");
          note(r.productCreated ? "Product " + q.newProduct.name + " created and app approved. The team sees its key in Kaui > My apps." : "Approved. The team sees its key in Kaui > My apps.");
          await loaders.keys();
        }), button("Reject", "danger", async () => {
          const why = ask("Why are you rejecting it? The team sees this.", 3); if (!why) return;
          await post("/key-requests/" + q.id + "/reject", { note: why }); await loaders.keys();
        }));
      }
      c.append(text, act);
      return c;
    }) : [el("p", "Nothing is waiting.", "muted")]));
    // 2. Approved apps of this product, with Revoke.
    const cur = projectList.find((p) => p.id === currentProject);
    $("keys-product").textContent = cur ? "of " + cur.name : "";
    const hook = new Map((Array.isArray(integs) ? integs : integs.integrators || []).map((i) => [i.name, i]));
    const body = $("keys-body");
    const keys = r.keys.filter((k) => k.env === "live");
    if (!keys.length) empty(body, 6, "No approved apps for this product yet.");
    else body.replaceChildren(...keys.map((k) => {
      const expired = k.expiresAt && new Date(k.expiresAt) < new Date();
      const st = td(pill(k.revokedAt ? "revoked" : expired ? "expired" : "active", k.revokedAt || expired ? "bad" : "ok"));
      const act = el("td");
      if (!k.revokedAt && !expired && can("keys.manage")) {
        act.append(button("Revoke", "danger", async () => {
          if (!confirm("Revoke the key of " + k.integrator + "? Their system stops working with it at once.")) return;
          await post("/keys/" + k.id + "/revoke"); await loaders.keys();
        }));
      }
      const h = hook.get(k.integrator);
      const wh = td(h && h.callbackUrl ? pill("connected", "ok") : pill("not set yet", "warn"));
      if (h && h.callbackUrl) wh.append(el("div", h.callbackUrl, "muted small"));
      const use = k.usage7d ? k.usage7d.calls + " calls, " + k.usage7d.errors + " errors" : "not used yet";
      return row(k.integrator, k.prefix + "...", wh, use, st, act);
    }));
    // 3. Earlier decisions (all products).
    const done = all.filter((q) => q.status !== "pending");
    if (!done.length) empty($("decided-body"), 6, "None yet.");
    else $("decided-body").replaceChildren(...done.map((q) => row(q.developer.organization || q.developer.email, q.app || "", q.product || q.projectId,
      td(pill(q.status, q.status === "approved" ? "ok" : "bad"), q.note ? el("div", q.note, "muted small") : ""), q.decidedBy || "", when(q.decidedAt))));
  },

  async reports() {
    const kinds = await api("/reports");
    const sel = $("report-kind");
    if (!sel.children.length) sel.append(...Object.entries(kinds).map(([k, v]) => { const o = el("option", v); o.value = k; return o; }));
    const f = $("report-form");
    if (!f.from.value) { const now = new Date(); f.to.value = now.toISOString().slice(0, 10); f.from.value = new Date(now.getFullYear(), 0, 1).toISOString().slice(0, 10); }
    await showReport();
  },

  async audit() { await searchAudit(); },

  async staff() {
    const r = await api("/users");
    $("staff-body").replaceChildren(...r.users.map((u) => {
      const roleSel = el("select");
      for (const ro of r.roles) { const o = el("option", ro.replace("_", " ")); o.value = ro; o.selected = ro === u.role; roleSel.append(o); }
      roleSel.addEventListener("change", async () => { try { await post("/users/" + u.id, { role: roleSel.value }); note("Role changed. Their sessions were ended."); } catch (e) { showError(e); roleSel.value = u.role; } });
      const status = u.disabled ? pill("disabled", "bad") : u.lockedUntil && new Date(u.lockedUntil) > new Date() ? pill("locked", "warn") : pill("active", "ok");
      const act = td(
        button(u.disabled ? "Enable" : "Disable", "link", async () => { await post("/users/" + u.id, { disabled: !u.disabled }); await loaders.staff(); }),
      );
      return row(u.username, u.displayName, td(roleSel), td(status), act);
    }));
  },
};

// ---- helpers used by several tabs ----
async function openCustomer(id) {
  const c = await api("/customers/" + id);
  $("cd-title").textContent = c.name || "Customer";
  const body = $("cd-body");
  const section = (title, ...kids) => { const s = el("section"); s.append(el("h3", title), ...kids); return s; };
  const table = (head, rows) => { const t = el("table"); const h = el("tr"); h.append(...head.map((x) => el("th", x))); const th = el("thead"); th.append(h); const tb = el("tbody"); tb.append(...(rows.length ? rows : [row(td(el("span", "none", "muted")))])); t.append(th, tb); const w = el("div", null, "table-wrap"); w.append(t); return w; };
  const facts = el("p", c.email + "  |  owes " + money(c.balance, c.currency) + "  |  integrator: " + (c.integrator || "none") + "  |  id " + c.id, "muted small");
  const actions = el("div", null, "actions");
  if (can("support")) {
    actions.append(button("Extend grace / restore access", "primary", async () => {
      const days = prompt("Pause grace enforcement for how many days (1 to 90)? Service is restored now and the clock resumes afterwards.", "7");
      if (!days) return;
      const reason = ask("Reason (kept in the audit log):"); if (!reason) return;
      const r = await post("/customers/" + id + "/extend-grace", { days: Number(days), reason });
      note("Grace extended until " + when(r.until) + ".");
      await openCustomer(id);
    }));
    if (c.graceExtensions.some((x) => !x.ended)) actions.append(button("End extension now", "link", async () => { await post("/customers/" + id + "/end-extension"); await openCustomer(id); }));
  }
  body.replaceChildren(facts, actions,
    section("Subscriptions", table(["Plan", "State", "Phase", "Started", "Paid through"], c.subscriptions.map((s) => row(s.plan, s.state, s.phase, s.startDate || "", s.chargedThroughDate || "")))),
    section("Invoices", table(["Number", "Type", "Total", "Issued", ""], c.invoices.map((i) => row(i.number, i.kind, minor(i.totalMinor, i.currency), day(i.issuedAt),
      td(button("PDF", "link", () => openBlob("/invoices/" + i.id + "/pdf"))))))),
    section("Payments", table(["Created", "Channel", "Status", "Amount", "Note"], c.payments.map((p) => row(when(p.created_at), p.channel || "", p.status, minor(p.amount_minor), p.last_error || "")))),
    section("Grace extensions", table(["Until", "Reason", "By", "Ended"], c.graceExtensions.map((x) => row(when(x.until), x.reason, x.by_whom, x.ended ? "yes" : "no")))),
    section("Cancellations", table(["When", "Policy", "Reason", "By"], c.cancellations.map((x) => row(when(x.at), x.policy, x.reason, x.by_whom)))),
    section("Tags", el("p", c.tags.map((t) => t.tag).join(", ") || "none", "muted")),
    section("History", table(["When", "Who", "What"], c.history.map((h) => row(when(h.at), h.actor, h.action)))),
  );
  if (!$("customer-dialog").open) $("customer-dialog").showModal();
}

async function openBlob(path) {
  const res = await fetch(API + path + (path.includes("?") ? "&" : "?") + "project=" + encodeURIComponent(currentProject), { headers: authHeaders() });
  if (!res.ok) throw new Error("Could not open the file (" + res.status + ")");
  const url = URL.createObjectURL(await res.blob());
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function showReport() {
  const f = $("report-form");
  const r = await api("/reports/" + f.kind.value + "?from=" + f.from.value + "&to=" + f.to.value);
  const h = el("tr"); h.append(...r.columns.map((c) => el("th", c)));
  $("report-head").replaceChildren(h);
  const body = $("report-body");
  const rows = r.rows.map((x) => row(...x.map(String)));
  if (r.totals) { const t = row(...r.totals.map(String)); t.className = "total"; rows.push(t); }
  if (!r.rows.length) empty(body, r.columns.length, "No rows in this period."); else body.replaceChildren(...rows);
}
async function searchAudit() {
  const f = $("audit-form");
  const q = new URLSearchParams();
  for (const k of ["actor", "object", "action", "from", "to"]) if (f[k].value) q.set(k, f[k].value);
  if (f.all.checked) q.set("all", "1");
  const rows = await api("/audit?" + q.toString());
  const body = $("audit-body");
  if (!rows.length) return empty(body, 5, "No entries match.");
  body.replaceChildren(...rows.map((a) => row(when(a.at), a.actor, a.action, a.object, td(el("span", a.detail ? JSON.stringify(a.detail).slice(0, 200) : "", "muted small")))));
}

// ---- product selection and tabs ----
let currentTab = "overview";
async function loadProjects() {
  const all = await api("/projects");
  testProducts = new Set(all.filter((p) => p.internal).map((p) => p.id));
  projectList = all.filter((p) => !p.internal);
  if (!projectList.some((p) => p.id === currentProject)) currentProject = projectList.length ? projectList[0].id : "";
}
/** Shows how many app requests wait for INSA on the "App requests" tab. */
function setBadge(n) {
  const b = document.querySelector('#tabs button[data-tab="keys"]'); if (!b) return;
  b.textContent = "App requests"; if (n) b.append(" ", el("span", String(n), "badge"));
}
function buildTabs() {
  const visible = TABS.filter(([, , perm]) => can(perm));
  const buttons = visible.map(([id, label, , more]) => { const b = el("button", label); b.dataset.tab = id; if (more) b.classList.add("more-tab"); return b; });
  if (visible.some((t) => t[3])) { const m = el("button", "More"); m.id = "more-toggle"; buttons.push(m); }
  $("tabs").replaceChildren(...buttons);
  applyMore();
}
function applyMore() {
  const current = TABS.find((t) => t[0] === currentTab);
  const open = showMore || !!(current && current[3]);
  document.querySelectorAll("#tabs .more-tab").forEach((b) => { b.hidden = !open; });
  const m = $("more-toggle"); if (m) m.textContent = open ? "Less" : "More";
}
async function openTab(name) {
  if (!TABS.some(([id, , perm]) => id === name && can(perm))) name = "overview";
  currentTab = name;
  if (location.hash.slice(1) !== name) history.replaceState(null, "", "#" + name);
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  applyMore();
  document.querySelectorAll("main.page > section").forEach((s) => { s.hidden = s.id !== "tab-" + name; });
  $("page-error").textContent = "";
  try { await loaders[name](); } catch (e) { showError(e); }
}

// ---- event wiring ----
$("tabs").addEventListener("click", (e) => {
  if (e.target.id === "more-toggle") { showMore = !showMore; if (!showMore && TABS.some((t) => t[0] === currentTab && t[3])) { openTab("overview"); return; } applyMore(); return; }
  if (e.target.dataset.tab) openTab(e.target.dataset.tab);
});
const onSubmit = (id, fn) => $(id).addEventListener("submit", async (e) => { e.preventDefault(); $("page-error").textContent = ""; try { await fn(new FormData(e.target), e.target); } catch (err) { showError(err); } });

onSubmit("product-form", async (f, form) => {
  const created = await post("/projects", { id: f.get("id"), name: f.get("name"), invoiceCode: f.get("invoiceCode"), sellerTin: f.get("sellerTin"),
    vatRateBp: Math.round(Number(f.get("vat")) * 100), pricesIncludeVat: f.get("pricesIncludeVat") === "on" });
  form.reset(); await loaders.products();
  note(created.name + " is created. To work on it: sign out of Kaui, sign in again and choose " + created.name + " in the tenant list.");
});
onSubmit("settings-form", async (f) => {
  await post("/projects/" + encodeURIComponent(currentProject) + "/settings", { bankDetails: f.get("bankDetails"), sellerAddress: f.get("sellerAddress"),
    allowDuplicateEmails: f.get("allowDuplicateEmails") === "on", allowSameSubscription: f.get("allowSameSubscription") === "on" });
  note("Settings saved."); await loaders.products();
});
onSubmit("plan-form", async (f, form) => {
  const type = f.get("type");
  await post("/plans", { planId: f.get("planId"), product: f.get("product"), billingPeriod: f.get("billingPeriod"), price: Number(f.get("price")), trialDays: Number(f.get("trialDays")),
    type, ...(type === "per_user" ? { minQuantity: Number(f.get("minQuantity") || 1) } : {}), ...(type === "usage" ? { unit: f.get("unit"), unitPrice: Number(f.get("unitPrice")) } : {}) });
  form.reset(); await loaders.plans();
});
onSubmit("grace-form", async (f) => {
  const stages = {};
  for (const s of ["GRACE", "LIMITED", "SUSPENDED", "CANCELLED"]) stages[s] = { enabled: f.get(s + ".enabled") === "on", day: Number(f.get(s + ".day") || 0), notifyIntegrator: f.get(s + ".notify") === "on" };
  await post("/grace", { stages }, "PUT");
  note("Grace policy saved and loaded into the billing engine."); await loaders.grace();
});
onSubmit("integrator-form", async (f, form) => { await post("/integrators", { name: f.get("name") }); form.reset(); await loaders.integrators(); });
onSubmit("recon-form", async (f, form) => {
  const file = f.get("file");
  if (!file || !file.size) throw new Error("Choose a CSV file");
  const r = await post("/reconciliation", { channel: f.get("channel"), csv: await file.text() });
  form.reset();
  note("Reconciled: " + r.matched + " matched, " + r.mismatched + " amount differs, " + r.missingInStatement + " missing in statement, " + r.unknownInStatement + " unknown.");
  await loaders.payments();
});
onSubmit("report-form", () => showReport());
onSubmit("task-form", async (f) => { await post("/ops/tasks", { text: f.get("text") }); $("task-form").reset(); await loaders.tasks(); });
$("jobs-refresh").addEventListener("click", () => loaders.jobs().catch(showError));
$("health-refresh").addEventListener("click", () => loaders.health().catch(showError));
$("api-refresh").addEventListener("click", () => loaders.apilogs().catch(showError));
$("api-app").addEventListener("change", () => loaders.apilogs().catch(showError));
$("api-errors").addEventListener("change", () => loaders.apilogs().catch(showError));
const reportFile = (fmt) => { const f = $("report-form"); return openBlob("/reports/" + f.kind.value + "?from=" + f.from.value + "&to=" + f.to.value + "&format=" + fmt).catch(showError); };
$("report-csv").addEventListener("click", async () => {
  const f = $("report-form");
  const res = await fetch(API + "/reports/" + f.kind.value + "?from=" + f.from.value + "&to=" + f.to.value + "&format=csv&project=" + encodeURIComponent(currentProject), { headers: authHeaders() });
  if (!res.ok) return showError(new Error("Could not download (" + res.status + ")"));
  const a = el("a"); a.href = URL.createObjectURL(await res.blob()); a.download = currentProject + "-" + f.kind.value + "-" + f.from.value + "-" + f.to.value + ".csv"; a.click();
});
$("report-pdf").addEventListener("click", () => reportFile("pdf"));
onSubmit("audit-form", () => searchAudit());
$("audit-check").addEventListener("click", async () => {
  try {
    const v = await api("/audit/verify");
    $("audit-verify").textContent = v.ok ? "chain intact: " + v.checked + " entries verified" + (v.legacyRows ? " (" + v.legacyRows + " older entries predate the chain)" : "") : "CHAIN BROKEN: " + v.problem;
    $("audit-verify").className = v.ok ? "ok-text" : "bad-text";
  } catch (e) { showError(e); }
});
onSubmit("staff-form", async (f, form) => {
  await post("/users", { username: f.get("username"), displayName: f.get("displayName"), role: f.get("role") });
  form.reset(); note("Added. When " + f.get("username") + " signs in to Kaui, the admin pages use this role."); await loaders.staff();
});
$("del-refresh").addEventListener("click", () => openTab("deliveries"));
$("inv-sync").addEventListener("click", () => loaders.invoices(true).catch(showError));
$("cd-close").addEventListener("click", () => $("customer-dialog").close());
async function start() {
  me = await api("/me");
  $("who").textContent = me.name + " (" + me.role.replace("_", " ") + ")";
  if (me.project) currentProject = me.project; // the product (tenant) chosen in Kaui
  for (const a of document.querySelectorAll('a[href^="/dev/"]')) a.href = gw(a.getAttribute("href")); // the docs (/docs) are on this same site
  buildTabs();
  await loadProjects();
  api("/key-requests").then((r) => setBadge((r.requests || []).filter((q) => q.status === "pending" && !testProducts.has(q.projectId)).length)).catch(() => {});
  // Kaui's INSA menu opens a page directly: /insa?page=keys -> #keys
  await openTab(location.hash.slice(1) || "overview");
}
window.addEventListener("hashchange", () => { if (me && location.hash.slice(1) !== currentTab) openTab(location.hash.slice(1)); });
start().catch((e) => { $("tabs").replaceChildren(); showError(e); });

// Plan form: show only the fields of the chosen plan type.
function showPlanTypeFields() {
  const t = $("plan-type").value;
  document.querySelectorAll("#plan-form [data-type]").forEach((n) => { n.hidden = n.dataset.type !== t; n.querySelectorAll("input").forEach((i) => { i.required = !n.hidden && i.name !== "minQuantity"; }); });
  $("plan-price-label").textContent = { flat: "Price (ETB)", per_user: "Price per user (ETB)", addon: "Price of one (ETB)", usage: "Fixed fee (ETB, 0 if none)" }[t];
}
$("plan-type").addEventListener("change", showPlanTypeFields);
showPlanTypeFields();
