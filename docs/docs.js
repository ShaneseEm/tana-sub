"use strict";
["pageswap","pagereveal"].forEach(function(t){window.addEventListener(t,function(e){var v=e.viewTransition;if(v){[v.ready,v.finished,v.updateCallbackDone].forEach(function(p){if(p)p.catch(function(){});});}});});
// Tana docs, every page: the top bar (search, Guide / API reference / MCP, light or dark, Open Tana),
// the search window (Ctrl+K or /: the guide, the MCP page and every API endpoint), and for the guide and MCP pages
// the left menu, "On this page", copy buttons and tabs. The API reference page draws the rest itself (api.js).
// Served by Kaui on the system's own site (kaui/controllers/docs_controller.rb).
(function () {
  const NAV = [
    { title: "Overview", items: [["Introduction", "/docs", "intro"], ["How it works", "/docs", "flow"]] },
    { title: "Get started", items: [["1. Get your key", "/docs", "key"], ["2. Receive webhooks", "/docs", "webhook"], ["3. Add your plans", "/docs", "plans"],
      ["4. Sell a plan", "/docs", "sell"], ["5. React to webhooks", "/docs", "events"], ["Before going live", "/docs", "checklist"]] },
    { title: "API reference", items: [["Introduction", "/docs/api", "introduction"], ["Authentication", "/docs/api", "authentication"], ["Test and live data", "/docs/api", "test-and-live"],
      ["Errors", "/docs/api", "errors"], ["Limits and retries", "/docs/api", "limits"], ["All endpoints", "/docs/api", "all-endpoints"]] },
    { title: "AI assistants (MCP)", items: [["Connect your assistant", "/docs/mcp", "connect"], ["Overview", "/docs/mcp", "overview"], ["Try it", "/docs/mcp", "try"],
      ["Tools", "/docs/mcp", "tools"], ["Safety", "/docs/mcp", "safety"], ["Troubleshooting", "/docs/mcp", "help"], ["Protocol details", "/docs/mcp", "protocol"]] },
  ];
  const TOP = [["Guide", "/docs"], ["API reference", "/docs/api"], ["MCP", "/docs/mcp"]];
  const PAGES = [["/docs", "Guide"], ["/docs/api", "API reference"], ["/docs/mcp", "AI assistants (MCP)"]];
  // Old one-page links still land on the right place.
  const MOVED = { access: "/docs/api", manage: "/docs/api", extras: "/docs/api", invoices: "/docs/api", rules: "/docs/api", reference: "/docs/api", basics: "/docs/api",
    mcp: "/docs/mcp#overview", "mcp-setup": "/docs/mcp#connect", "mcp-tools": "/docs/mcp#tools", "mcp-safety": "/docs/mcp#safety", "mcp-help": "/docs/mcp#help", live: "/docs#checklist" };
  const here = location.pathname.replace(/\/+$/, "") || "/docs";
  const page = /\/api$/.test(here) ? "/docs/api" : /\/mcp$/.test(here) ? "/docs/mcp" : "/docs";
  const hash = decodeURIComponent(location.hash.slice(1));
  if (page === "/docs" && hash && MOVED[hash] && !document.getElementById(hash)) { const t = MOVED[hash]; location.replace(t.includes("#") ? t : t + "#" + hash); return; }

  const svg = (d) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ICON = window.BB_ICON = {
    logo: '<path d="M7.5 4.5v15"/><path d="M7.5 4.5h5a3.75 3.75 0 0 1 0 7.5h-5"/><path d="M7.5 12h6a3.75 3.75 0 0 1 0 7.5H10.5"/><path d="m12.5 17.5-2 2 2 2"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>', menu: '<path d="M4 6h16M4 12h16M4 18h16"/>', arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
    hash: '<path d="M5 9h14M5 15h14M10 3 8 21M16 3l-2 18"/>', bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01M9 17h6"/>',
    chev: '<path d="m6 9 6 6 6-6"/>', right: '<path d="m9 6 6 6-6 6"/>', copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/>', lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', play: '<path d="M7 4v16l13-8z"/>',
    shield: '<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/>', alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    filter: '<path d="M4 5h16l-6 8v6l-4-2v-4z"/>',
  };
  window.BB_SVG = svg;
  { const l = document.createElement("link"); l.rel = "icon"; l.href = "/insa-static/assets/tana-icon.png"; document.head.append(l); }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ---- the API address in the examples (the API itself; Kaui puts it in <meta name="birtu-api">) ----
  const api = (document.querySelector('meta[name="birtu-api"]')?.content || "").replace(/\/$/, "");
  window.BB_API_BASE = api && !api.includes("{{") ? api : location.origin;
  document.querySelectorAll(".base").forEach((n) => { n.textContent = window.BB_API_BASE; });

  // ---- light / dark (light unless chosen) ----
  const root = document.documentElement;
  let theme = null; try { theme = localStorage.getItem("bb-docs-theme"); } catch (e) { /* private mode */ }
  if (theme === "dark") root.dataset.theme = "dark";
  const isDark = () => root.dataset.theme === "dark";

  // ---- top bar ----
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const top = document.createElement("header"); top.className = "d-top";
  top.innerHTML = `<div class="d-top-in">
    <button class="d-icon-btn d-menu-btn" type="button" aria-label="Menu" aria-expanded="false">${svg(ICON.menu)}</button>
    <a class="d-brand" href="/docs"><span class="mark"><img class="bb-logo" src="/insa-static/assets/tana-logo.png" alt="" aria-hidden="true"></span>Tana <small>Docs</small></a>
    <button class="d-search-btn" type="button" aria-label="Search the docs">${svg(ICON.search)}<span>Search the docs</span><kbd>${mac ? "⌘" : "Ctrl"} K</kbd></button>
    <nav class="d-nav" aria-label="Documentation">${TOP.map(([t, h]) => `<a href="${h}"${h === page ? ' class="on" aria-current="page"' : ""}>${t}</a>`).join("")}
      <span class="d-sep" aria-hidden="true"></span>
      <button class="d-icon-btn d-theme" type="button" aria-label="Light or dark"></button>
      <a class="d-open" href="/">Open<span class="long"> Tana</span> ${svg(ICON.arrow)}</a></nav></div>`;
  const themeBtn = top.querySelector(".d-theme");
  const paintTheme = () => { themeBtn.innerHTML = svg(isDark() ? ICON.sun : ICON.moon); themeBtn.title = isDark() ? "Light mode" : "Dark mode"; };
  themeBtn.addEventListener("click", () => { if (isDark()) delete root.dataset.theme; else root.dataset.theme = "dark"; try { localStorage.setItem("bb-docs-theme", isDark() ? "dark" : "light"); } catch (e) { /* */ } paintTheme(); });
  paintTheme();
  const menuBtn = top.querySelector(".d-menu-btn");
  menuBtn.addEventListener("click", () => { const open = document.body.classList.toggle("menu-open"); menuBtn.setAttribute("aria-expanded", String(open)); });
  window.BB_CLOSE_MENU = () => { document.body.classList.remove("menu-open"); menuBtn.setAttribute("aria-expanded", "false"); };
  document.body.prepend(top);

  // ---------------- search ----------------
  const box = document.createElement("div"); box.className = "d-search"; box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-label", "Search the docs");
  box.innerHTML = `<div class="d-search-box"><div class="d-search-field">${svg(ICON.search)}<input type="search" placeholder="Search the guide, API endpoints and MCP" aria-label="Search" autocomplete="off" spellcheck="false"><kbd>Esc</kbd></div>
    <div class="d-search-list" role="listbox"></div>
    <div class="d-search-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> to move</span><span><kbd>Enter</kbd> to open</span><span><kbd>Esc</kbd> to close</span></div></div>`;
  document.body.append(box);
  const q = box.querySelector("input"), list = box.querySelector(".d-search-list");
  let index = null, building = null, hits = [], sel = 0;
  const loadScript = (src) => new Promise((ok, no) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = no; document.head.append(s); });
  // The words of a part of the page, with a space between elements, without buttons and "#" links.
  const plain = (el) => { const c = el.cloneNode(true); c.querySelectorAll(".copy, .anchor, button, [role=tablist]").forEach((x) => x.remove()); c.querySelectorAll("*").forEach((x) => x.append(" ")); return c.textContent; };
  const sectionsOf = (doc, url, label, scope) => {
    const out = [];
    const heads = [...(scope || doc).querySelectorAll("h1[id], h2[id], h3[id]")];
    heads.forEach((h, i) => {
      let text = "", n = h.nextElementSibling;
      while (n && !/^H[123]$/.test(n.tagName) && text.length < 1500) { text += " " + plain(n); n = n.nextElementSibling; }
      const title = h.dataset.toc || h.textContent.replace(/#$/, "").trim();
      out.push({ kind: label, title, url: url + "#" + h.id, text: text.replace(/\s+/g, " ").trim(), icon: label === "AI assistants (MCP)" ? "bot" : "doc" });
    });
    return out;
  };
  async function buildIndex() {
    if (index) return index;
    if (building) return building;
    building = (async () => {
      const items = [];
      for (const [url, label] of PAGES) {
        try {
          const doc = url === page ? document : new DOMParser().parseFromString(await (await fetch(url, { credentials: "same-origin" })).text(), "text/html");
          const scope = url === "/docs/api" ? doc.querySelector("#api-intro") : doc.querySelector("article");
          if (scope) items.push(...sectionsOf(doc, url, label, scope).map((x) => url === "/docs/api" ? Object.assign(x, { kind: "API reference" }) : x));
        } catch (e) { /* that page is not reachable: search the rest */ }
      }
      try { if (!window.TANA_API) await loadScript("/docs-static/api-spec.js"); } catch (e) { /* */ }
      for (const ep of (window.TANA_API?.endpoints || [])) {
        const fields = [...(ep.params || []), ...(ep.query || []), ...(ep.body || [])].map((f) => f.name + " " + f.desc).join(" ");
        items.push({ kind: "Endpoints", title: ep.title, url: "/docs/api#" + ep.id, method: ep.method, path: ep.path, icon: "hash",
          text: (ep.desc || "").replace(/<[^>]+>/g, "") + " " + ep.group + " " + (ep.scope || "") + " " + fields });
      }
      index = items.map((x) => Object.assign(x, { _t: x.title.toLowerCase(), _p: (x.path || "").toLowerCase(), _x: x.text.toLowerCase() }));
      return index;
    })();
    return building;
  }
  const words = (s) => s.toLowerCase().split(/[^a-z0-9_.\/{}:-]+/).filter(Boolean);
  function score(x, ws) {
    let sc = 0;
    for (const w of ws) {
      let s = 0;
      if (x._t.includes(w)) s += 10 + (new RegExp("(^|\\W)" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(x._t) ? 6 : 0);
      if (x._p.includes(w)) s += 9;
      if (x._x.includes(w)) s += 2 + Math.min(3, x._x.split(w).length - 2);
      if (!s) return 0; // every word must be found
      sc += s;
    }
    return sc + (x.kind === "Endpoints" ? 1 : 0);
  }
  const mark = (text, ws) => { let h = esc(text); for (const w of ws) h = h.replace(new RegExp("(" + esc(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "gi"), "<mark>$1</mark>"); return h; };
  const snippet = (x, ws) => {
    if (!x.text) return "";
    const low = x.text.toLowerCase(); let at = -1; for (const w of ws) { const i = low.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
    const from = Math.max(0, at - 50), s = (from ? "…" : "") + x.text.slice(from, from + 150) + (x.text.length > from + 150 ? "…" : "");
    return mark(s, ws);
  };
  function render() {
    const ws = words(q.value);
    if (!ws.length) {
      list.innerHTML = `<div class="d-search-group">Popular</div>` + ["Start a subscription", "Check access", "Receive webhooks", "Connect your assistant", "Errors"].map((t, i) =>
        `<a class="d-search-item${i === 0 ? " on" : ""}" data-q="${t}" role="option"><span class="ico">${svg(ICON.search)}</span><span><b>${t}</b></span></a>`).join("");
      hits = [...list.querySelectorAll("a")]; sel = 0;
      hits.forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); q.value = a.dataset.q; render(); q.focus(); }));
      return;
    }
    const found = index.map((x) => [score(x, ws), x]).filter((r) => r[0] > 0).sort((a, b) => b[0] - a[0]).slice(0, 24).map((r) => r[1]);
    if (!found.length) { list.innerHTML = `<div class="d-search-empty">No results for <b>${esc(q.value)}</b>. Try other words, for example <i>invoice</i>, <i>webhook</i> or <i>cancel</i>.</div>`; hits = []; return; }
    const order = []; for (const x of found) if (!order.includes(x.kind)) order.push(x.kind);
    list.innerHTML = order.map((k) => `<div class="d-search-group">${k}</div>` + found.filter((x) => x.kind === k).slice(0, 8).map((x) =>
      `<a class="d-search-item" role="option" href="${x.url}"><span class="ico">${x.method ? `<span class="m ${x.method.toLowerCase()}" style="min-width:0;height:auto;padding:0;background:none">${x.method === "DELETE" ? "DEL" : x.method}</span>` : svg(ICON[x.icon] || ICON.doc)}</span>
        <span><b>${mark(x.title, ws)}</b>${x.path ? `<small><code>${mark(x.path, ws)}</code></small>` : ""}<small>${snippet(x, ws)}</small></span></a>`).join("")).join("");
    hits = [...list.querySelectorAll("a")]; sel = 0; hits[0]?.classList.add("on");
    hits.forEach((a) => a.addEventListener("click", () => closeSearch()));
  }
  const move = (d) => { if (!hits.length) return; hits[sel]?.classList.remove("on"); sel = (sel + d + hits.length) % hits.length; hits[sel].classList.add("on"); hits[sel].scrollIntoView({ block: "nearest" }); };
  async function openSearch() {
    box.classList.add("open"); document.body.style.overflow = "hidden"; q.focus(); q.select();
    if (!index) { list.innerHTML = `<div class="d-search-empty">Loading…</div>`; await buildIndex(); }
    render();
  }
  function closeSearch() { box.classList.remove("open"); document.body.style.overflow = ""; }
  window.BB_SEARCH = openSearch;
  top.querySelector(".d-search-btn").addEventListener("click", openSearch);
  box.addEventListener("mousedown", (e) => { if (e.target === box) closeSearch(); });
  q.addEventListener("input", () => { if (index) render(); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); } else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Enter" && hits[sel]) { e.preventDefault(); hits[sel].click(); if (hits[sel]?.href) location.href = hits[sel].href; }
    else if (e.key === "Escape") closeSearch();
  });
  document.addEventListener("keydown", (e) => {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable;
    if ((e.key === "k" || e.key === "K") && (e.ctrlKey || e.metaKey)) { e.preventDefault(); box.classList.contains("open") ? closeSearch() : openSearch(); }
    else if (e.key === "/" && !typing && !box.classList.contains("open")) { e.preventDefault(); openSearch(); }
    else if (e.key === "Escape" && box.classList.contains("open")) closeSearch();
  });
  window.addEventListener("hashchange", closeSearch);

  // ---------------- copy buttons and tabs (all pages) ----------------
  window.BB_COPY = (pre) => {
    if (pre.querySelector(".copy")) return;
    const b = document.createElement("button"); b.type = "button"; b.className = "copy"; b.textContent = "Copy";
    b.addEventListener("click", async () => {
      const text = [...pre.childNodes].filter((n) => n !== b).map((n) => n.textContent).join("").replace(/^→.*$/gm, "").trimEnd();
      try { await navigator.clipboard.writeText(text); b.textContent = "Copied"; b.classList.add("done"); } catch (e) { b.textContent = "Select and copy"; }
      setTimeout(() => { b.textContent = "Copy"; b.classList.remove("done"); }, 1600);
    });
    pre.append(b);
  };
  const tabs = (scope) => scope.querySelectorAll(".tabs").forEach((tb, n) => {
    if (tb.querySelector('[role="tablist"]')) return;
    const panes = [...tb.querySelectorAll(":scope > section")];
    const tl = document.createElement("div"); tl.setAttribute("role", "tablist");
    const show = (i) => panes.forEach((p, j) => { p.hidden = i !== j; tl.children[j].setAttribute("aria-selected", String(i === j)); tl.children[j].tabIndex = i === j ? 0 : -1; });
    panes.forEach((p, i) => {
      const t = document.createElement("button"); t.type = "button"; t.setAttribute("role", "tab"); t.id = `tab-${n}-${i}`; t.textContent = p.dataset.tab;
      p.setAttribute("role", "tabpanel"); p.setAttribute("aria-labelledby", t.id);
      t.addEventListener("click", () => show(i));
      t.addEventListener("keydown", (e) => { if (e.key === "ArrowRight" || e.key === "ArrowLeft") { const k = (i + (e.key === "ArrowRight" ? 1 : panes.length - 1)) % panes.length; show(k); tl.children[k].focus(); } });
      tl.append(t);
    });
    tb.prepend(tl); show(0);
  });
  window.BB_DECORATE = (scope) => {
    scope.querySelectorAll("pre").forEach(window.BB_COPY);
    scope.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
      const pre = b.closest("section, .card, article")?.querySelector("pre"), label = b.querySelector("span"), was = label.textContent;
      const text = pre ? [...pre.childNodes].filter((x) => !(x.classList && x.classList.contains("copy"))).map((x) => x.textContent).join("").trimEnd() : "";
      try { await navigator.clipboard.writeText(text); label.textContent = "Copied"; } catch (e) { label.textContent = "Select and copy"; }
      setTimeout(() => { label.textContent = was; }, 1600);
    }));
    tabs(scope);
    scope.querySelectorAll("table").forEach((t) => { if (!t.parentElement.classList.contains("table")) { const d = document.createElement("div"); d.className = "table"; t.replaceWith(d); d.append(t); } });
  };

  // ---------------- guide and MCP pages: left menu, the page, "On this page" ----------------
  const article = document.querySelector("article");
  if (!article) return; // the API reference page lays itself out (api.js)
  const side = document.createElement("aside"); side.className = "d-side"; side.setAttribute("aria-label", "Sections");
  side.innerHTML = NAV.map((g) => `<div class="d-group"><span>${g.title}</span><ul>${g.items.map(([t, p, id]) =>
    `<li><a href="${p}#${id}" data-page="${p}" data-id="${id}">${t}</a></li>`).join("")}</ul></div>`).join("");
  side.addEventListener("click", (e) => { if (e.target.closest("a")) window.BB_CLOSE_MENU(); });
  const main = document.createElement("main"); main.className = "d-main"; main.id = "content";
  const toc = document.createElement("nav"); toc.className = "d-toc"; toc.setAttribute("aria-label", "On this page");
  const heads = [...article.querySelectorAll("h2[id], h3[id]")];
  toc.innerHTML = "<span>On this page</span><ul>" + heads.map((h) => `<li><a href="#${h.id}" class="${h.tagName === "H3" ? "sub" : ""}">${h.dataset.toc || h.textContent}</a></li>`).join("") + "</ul>";
  heads.forEach((h) => { const a = document.createElement("a"); a.className = "anchor"; a.href = "#" + h.id; a.textContent = "#"; a.setAttribute("aria-label", "Link to this section"); h.append(a); });
  const pi = PAGES.findIndex(([p]) => p === page);
  const pager = document.createElement("div"); pager.className = "d-pager";
  if (pi > 0) pager.innerHTML += `<a class="prev" href="${PAGES[pi - 1][0]}"><span>Previous</span><b>${PAGES[pi - 1][1]}</b></a>`;
  if (pi < PAGES.length - 1) pager.innerHTML += `<a class="next" href="${PAGES[pi + 1][0]}"><span>Next</span><b>${PAGES[pi + 1][1]}</b></a>`;
  article.append(pager);
  const wrap = document.createElement("div"); wrap.className = "d-wrap";
  article.replaceWith(wrap); main.append(article); wrap.append(side, main, toc);
  window.BB_DECORATE(article);

  const flat = NAV.flatMap((g) => g.items.map(([t, p, id]) => ({ t, p, id })));
  const tocLinks = [...toc.querySelectorAll("a")], sideLinks = [...side.querySelectorAll("a")];
  const sections = flat.filter((x) => x.p === page).map((x) => document.getElementById(x.id)).filter(Boolean);
  const spy = () => {
    const y = window.scrollY + 110, bottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 4;
    let cur = null; for (const h of heads) if (h.offsetTop <= y) cur = h; if (bottom) cur = heads[heads.length - 1];
    tocLinks.forEach((a) => a.classList.toggle("on", !!cur && a.getAttribute("href") === "#" + cur.id));
    let sec = sections[0]; for (const s of sections) if (s.offsetTop <= y) sec = s; if (bottom) sec = sections[sections.length - 1];
    sideLinks.forEach((a) => { const on = a.dataset.page === page && sec && a.dataset.id === sec.id; a.classList.toggle("on", !!on); if (on) a.setAttribute("aria-current", "location"); else a.removeAttribute("aria-current"); });
  };
  let raf = 0; window.addEventListener("scroll", () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(spy); }, { passive: true });
  window.addEventListener("hashchange", spy); spy();
  if (hash) { const t = document.getElementById(hash); if (t) setTimeout(() => t.scrollIntoView(), 0); }
})();
