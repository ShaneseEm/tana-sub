"use strict";
// The API reference page (/docs/api): left, the endpoints by group with a filter; middle, the page (an overview
// section from api.html, or one endpoint from api-spec.js); right, Try it (with a TEST key, through this site's
// /docs/try proxy), the response, and code samples in six languages. Pages are #ids: #create-customer, #errors, ...
(function () {
  const A = window.TANA_API, svg = window.BB_SVG, I = window.BB_ICON, BASE = window.BB_API_BASE;
  if (!A || !svg) return;
  const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const store = (k, v) => { try { if (v === undefined) return sessionStorage.getItem(k); if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) { return null; } };
  const keep = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } };
  const badge = (m) => `<span class="m ${m.toLowerCase()}">${m === "DELETE" ? "DEL" : m}</span>`;
  // Old one-page links.
  const ALIAS = { basics: "introduction", access: "get-entitlements", manage: "change-plan", extras: "change-quantity", invoices: "get-invoice", rules: "errors", reference: "all-endpoints" };
  const introEl = document.getElementById("api-intro");
  const intros = [...introEl.querySelectorAll("section[data-id]")];

  // ---------------- layout ----------------
  const wrap = document.createElement("div"); wrap.className = "a-wrap";
  wrap.innerHTML = `<aside class="a-side" aria-label="Endpoints"><div class="a-filter">${svg(I.filter)}<input type="search" placeholder="Filter endpoints" aria-label="Filter endpoints"></div><nav></nav></aside>
    <main class="a-main" id="content"><div></div></main><aside class="a-try" aria-label="Try it"></aside>`;
  introEl.after(wrap);
  const side = wrap.querySelector(".a-side nav"), filter = wrap.querySelector(".a-filter input"), main = wrap.querySelector(".a-main > div"), right = wrap.querySelector(".a-try");
  const groupsHtml = [{ id: "intro", title: "Overview", items: A.intro.map((x) => ({ id: x.id, title: x.title })) }, ...A.groups].map((g) => `
    <div class="a-group" data-group="${g.id}"><button class="a-gtitle" type="button" aria-expanded="true">${svg(I.chev)}${esc(g.title)}</button>
    <ul class="a-glist">${g.items.map((e) => `<li><a href="#${e.id}" data-id="${e.id}" data-q="${esc((e.title + " " + (e.path || "") + " " + (e.method || "") + " " + g.title).toLowerCase())}"><span>${esc(e.title)}</span>${e.method ? badge(e.method) : ""}</a></li>`).join("")}</ul></div>`).join("");
  side.innerHTML = groupsHtml + `<p class="a-none" hidden>No endpoint matches.</p>`;
  side.querySelectorAll(".a-gtitle").forEach((b) => b.addEventListener("click", () => { const open = b.getAttribute("aria-expanded") !== "true"; b.setAttribute("aria-expanded", String(open)); b.nextElementSibling.hidden = !open; }));
  side.addEventListener("click", (e) => { if (e.target.closest("a")) window.BB_CLOSE_MENU(); });
  filter.addEventListener("input", () => {
    const ws = filter.value.toLowerCase().split(/\s+/).filter(Boolean); let any = false;
    side.querySelectorAll(".a-group").forEach((g) => {
      let shown = 0;
      g.querySelectorAll("li").forEach((li) => { const ok = ws.every((w) => li.firstElementChild.dataset.q.includes(w)); li.hidden = !ok; if (ok) shown++; });
      g.hidden = !shown; if (shown) any = true;
      if (ws.length) { g.querySelector(".a-gtitle").setAttribute("aria-expanded", "true"); g.querySelector(".a-glist").hidden = false; }
    });
    side.querySelector(".a-none").hidden = any;
  });

  // ---------------- fields ----------------
  const fieldHtml = (f) => `<div class="a-field"><div class="a-field-top"><b>${esc(f.name)}</b><span class="t">${esc(f.type)}</span>${f.required ? '<span class="req">Required</span>' : '<span class="opt">Optional</span>'}</div>
    <p>${/[.!?)]$/.test(f.desc) ? f.desc : f.desc + "."}${f.enum ? ` One of: ${f.enum.map((v) => `<code>${esc(v)}</code>`).join(", ")}.` : ""}${f.example !== undefined && typeof f.example !== "object" && !f.enum ? ` Example: <code>${esc(f.example)}</code>` : ""}</p></div>`;
  const json = (v) => typeof v === "string" ? v : JSON.stringify(v, null, 2);
  const sampleBody = (ep) => { if (!ep.body) return undefined; const o = {}; for (const f of ep.body) if (f.example !== undefined && (f.required || f.name !== "retired")) o[f.name] = f.example; return o; };
  const sclass = (s) => (s >= 500 ? "s5" : s >= 400 ? "s4" : "");

  // ---------------- code samples ----------------
  const LANGS = [["curl", "cURL"], ["javascript", "JavaScript"], ["python", "Python"], ["php", "PHP"], ["java", "Java"], ["csharp", "C#"]];
  const sq = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  const code = (lang, m, url, body) => {
    const b = body === undefined ? null : JSON.stringify(body, null, 2), b1 = body === undefined ? null : JSON.stringify(body);
    switch (lang) {
      case "curl": return [`curl --request ${m} \\`, `  --url ${sq(url)} \\`, `  --header "X-API-Key: $TANA_KEY"${b ? " \\" : ""}`, ...(b ? [`  --header "Content-Type: application/json" \\`, `  --data ${sq(b1)}`] : [])].join("\n");
      case "javascript": return [`const res = await fetch(${JSON.stringify(url)}, {`, `  method: "${m}",`, `  headers: {`, `    "X-API-Key": process.env.TANA_KEY,${b ? "" : ""}`,
        ...(b ? [`    "Content-Type": "application/json",`] : []), `  },`, ...(b ? [`  body: JSON.stringify(${b.replace(/\n/g, "\n  ")}),`] : []), `});`, `const data = await res.json();`, `console.log(res.status, data);`].join("\n");
      case "python": return [`import os`, `import requests`, ``, `res = requests.${m.toLowerCase()}(`, `    ${JSON.stringify(url)},`, `    headers={"X-API-Key": os.environ["TANA_KEY"]},`,
        ...(b ? [`    json=${b.replace(/\btrue\b/g, "True").replace(/\bfalse\b/g, "False").replace(/\bnull\b/g, "None").replace(/\n/g, "\n    ")},`] : []), `)`, `print(res.status_code, res.json())`].join("\n");
      case "php": return [`<?php`, `$ch = curl_init(${JSON.stringify(url)});`, `curl_setopt_array($ch, [`, `    CURLOPT_CUSTOMREQUEST => "${m}",`, `    CURLOPT_RETURNTRANSFER => true,`,
        `    CURLOPT_HTTPHEADER => ["X-API-Key: " . getenv("TANA_KEY")${b ? ', "Content-Type: application/json"' : ""}],`, ...(b ? [`    CURLOPT_POSTFIELDS => ${sq(b1)},`] : []), `]);`,
        `$data = json_decode(curl_exec($ch), true);`, `echo curl_getinfo($ch, CURLINFO_HTTP_CODE), PHP_EOL;`, `print_r($data);`].join("\n");
      case "java": return [`HttpClient client = HttpClient.newHttpClient();`, `HttpRequest request = HttpRequest.newBuilder(URI.create(${JSON.stringify(url)}))`, `    .header("X-API-Key", System.getenv("TANA_KEY"))`,
        ...(b ? [`    .header("Content-Type", "application/json")`] : []), `    .method("${m}", ${b ? `HttpRequest.BodyPublishers.ofString(${JSON.stringify(b1)})` : "HttpRequest.BodyPublishers.noBody()"})`, `    .build();`,
        `HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());`, `System.out.println(response.statusCode() + " " + response.body());`].join("\n");
      case "csharp": return [`using var client = new HttpClient();`, `client.DefaultRequestHeaders.Add("X-API-Key", Environment.GetEnvironmentVariable("TANA_KEY"));`,
        `var request = new HttpRequestMessage(new HttpMethod("${m}"), ${JSON.stringify(url)});`, ...(b ? [`request.Content = new StringContent(${JSON.stringify(b1)}, Encoding.UTF8, "application/json");`] : []),
        `var response = await client.SendAsync(request);`, `Console.WriteLine($"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}");`].join("\n");
    }
    return "";
  };
  const lines = (t) => t.split("\n").map((l) => `<span class="ln">${esc(l) || " "}</span>`).join("");
  function codeCard(get) {
    const card = document.createElement("div"); card.className = "a-card a-code";
    card.innerHTML = `<div class="a-card-h">Code samples<span class="sp"></span><select aria-label="Language">${LANGS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>
      <button class="tiny" type="button" title="Copy">${svg(I.copy)}Copy</button></div><pre></pre>`;
    const sel = card.querySelector("select"), pre = card.querySelector("pre"), cp = card.querySelector(".tiny");
    sel.value = keep("bb-docs-lang") || "curl";
    const draw = () => { const { m, url, body } = get(); pre.innerHTML = lines(code(sel.value, m, url, body)); };
    sel.addEventListener("change", () => { keep("bb-docs-lang", sel.value); draw(); });
    cp.addEventListener("click", async () => { try { await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, "")); cp.lastChild.textContent = "Copied"; } catch (e) { cp.lastChild.textContent = "Select it"; } setTimeout(() => { cp.lastChild.textContent = "Copy"; }, 1500); });
    draw();
    return { card, draw };
  }

  // ---------------- one endpoint ----------------
  function endpoint(ep) {
    const all = A.endpoints, i = all.findIndex((x) => x.id === ep.id), prev = all[i - 1], next = all[i + 1];
    main.innerHTML = `<nav class="d-crumbs" aria-label="Breadcrumb"><a href="#introduction">API reference</a>${svg(I.right)}<span>${esc(ep.group)}</span></nav>
      <h1>${esc(ep.title)}</h1>
      <div class="a-meta"><span>${svg(I.key)}${ep.scope ? `Permission: <code>${esc(ep.scope)}</code>` : "Any key"}</span><span>${svg(I.shield)}Test and live keys</span>${ep.danger ? `<span class="danger">${svg(I.alert)}Cannot be undone</span>` : ""}</div>
      <div class="a-bar">${badge(ep.method)}<code>${esc(ep.path)}</code><button type="button" title="Copy the URL" aria-label="Copy the URL">${svg(I.copy)}</button></div>
      <p>${ep.desc}</p>
      <h2 class="a-h">Security</h2>
      <div class="a-box a-sec">${svg(I.lock)}<div><b>API key</b> in the header <code>X-API-Key</code><p>Your app's key from <b>My apps</b>. Test keys start with <code>birtu_test_</code>. See <a href="#authentication">Authentication</a>.</p></div></div>
      ${ep.params ? `<h2 class="a-h">Path parameters</h2><div class="a-box">${ep.params.map(fieldHtml).join("")}</div>` : ""}
      ${ep.query ? `<h2 class="a-h">Query parameters</h2><div class="a-box">${ep.query.map(fieldHtml).join("")}</div>` : ""}
      ${ep.body ? `<h2 class="a-h">Request body <small>application/json</small></h2><div class="a-box">${ep.body.map(fieldHtml).join("")}</div><pre>${esc(json(sampleBody(ep)))}</pre>` : ""}
      <h2 class="a-h">Responses</h2>
      ${ep.responses.map((r, k) => `<div class="a-resp"><button type="button" aria-expanded="${k === 0}"><i class="dot ${sclass(r.status)}"></i>${r.status}<span>${esc(r.desc)}</span>${svg(I.chev)}</button>
        <div${k === 0 ? "" : " hidden"}><pre>${esc(json(r.example))}</pre></div></div>`).join("")}
      <div class="a-pager">${prev ? `<a class="prev" href="#${prev.id}"><span>Previous</span><b>${badge(prev.method)}${esc(prev.title)}</b></a>` : ""}${next ? `<a class="next" href="#${next.id}"><span>Next</span><b>${esc(next.title)}${badge(next.method)}</b></a>` : ""}</div>`;
    main.querySelector(".a-bar button").addEventListener("click", async (e) => { try { await navigator.clipboard.writeText(BASE + ep.path); e.currentTarget.title = "Copied"; } catch (x) { /* */ } });
    main.querySelectorAll(".a-resp > button").forEach((b) => b.addEventListener("click", () => { const open = b.getAttribute("aria-expanded") !== "true"; b.setAttribute("aria-expanded", String(open)); b.nextElementSibling.hidden = !open; }));
    main.querySelectorAll("pre").forEach(window.BB_COPY);
    tryPanel(ep);
    document.title = ep.title + " · API reference · Tana docs";
  }

  // ---------------- Try it ----------------
  function tryPanel(ep) {
    const fields = [...(ep.params || []).map((f) => Object.assign({ in: "path" }, f)), ...(ep.query || []).map((f) => Object.assign({ in: "query" }, f))];
    const body = sampleBody(ep);
    right.innerHTML = `<div class="a-card"><div class="a-card-h">${svg(I.play)}Try it</div>
      <div class="a-sub">Authentication</div>
      <div class="a-in"><label for="t-key">X-API-Key <span class="req">*</span></label><div class="a-keywrap"><input id="t-key" type="password" placeholder="birtu_test_…" autocomplete="off" spellcheck="false"><button type="button" aria-label="Show the key">${svg(I.eye)}</button></div></div>
      <p class="a-hint">A <b>test</b> key only: Try it never touches real data. Kept in this tab until you close it.</p>
      <div class="a-sub">URL</div><div class="a-in"><label>Base URL</label><span class="ro">${esc(BASE)}</span></div>
      ${fields.length ? `<div class="a-sub">Parameters</div>` + fields.map((f) => `<div class="a-in"><label for="t-${f.name}">${esc(f.name)}${f.required ? ' <span class="req">*</span>' : ""}</label><input id="t-${f.name}" data-in="${f.in}" data-name="${f.name}" placeholder="${esc(f.type)}" value="${esc(f.example ?? "")}" spellcheck="false"></div>`).join("") : ""}
      ${body !== undefined ? `<div class="a-sub">Body</div><div class="a-bodywrap"><textarea class="a-body" spellcheck="false" aria-label="Request body (JSON)">${esc(JSON.stringify(body, null, 2))}</textarea></div>` : ""}
      <div class="a-go"><button type="button">${svg(I.play)}Try it</button><small></small></div></div>
      <div class="a-card"><div class="a-card-h">Response<span class="sp"></span></div><div class="a-respbox"></div></div>`;
    const key = right.querySelector("#t-key"), go = right.querySelector(".a-go button"), note = right.querySelector(".a-go small"), out = right.querySelector(".a-respbox"), ta = right.querySelector(".a-body");
    key.value = store("bb-docs-key") || "";
    key.addEventListener("input", () => store("bb-docs-key", key.value.trim() || null));
    right.querySelector(".a-keywrap button").addEventListener("click", () => { key.type = key.type === "password" ? "text" : "password"; });
    const build = () => {
      let path = ep.path; const q = new URLSearchParams(); let missing = [];
      right.querySelectorAll("input[data-in]").forEach((x) => {
        const v = x.value.trim(), f = fields.find((y) => y.name === x.dataset.name);
        if (!v) { if (f.required) missing.push(f.name); if (x.dataset.in === "path") path = path.replace("{" + f.name + "}", "{" + f.name + "}"); return; }
        if (x.dataset.in === "path") path = path.replace("{" + f.name + "}", encodeURIComponent(v)); else q.set(f.name, v);
      });
      let b; if (ta) { try { b = ta.value.trim() ? JSON.parse(ta.value) : undefined; } catch (e) { b = Symbol.for("bad"); } }
      return { path: path + ([...q].length ? "?" + q : ""), body: b, missing };
    };
    const { card, draw } = codeCard(() => { const r = build(); return { m: ep.method, url: BASE + r.path, body: typeof r.body === "symbol" ? sampleBody(ep) : r.body }; });
    right.append(card);
    right.querySelectorAll("input[data-in], .a-body").forEach((x) => x.addEventListener("input", draw));
    // examples of each documented answer, until a real one comes
    const showExamples = (active) => {
      out.innerHTML = `<p class="empty">Click <b>Try it</b> to send a request and see the answer here. Documented answers:</p><div class="a-chips">${ep.responses.map((r) =>
        `<button type="button" class="a-chip${active === r.status ? " on" : ""}" data-s="${r.status}"><i class="dot ${sclass(r.status)}"></i>${r.status}</button>`).join("")}</div>` +
        (active ? `<pre>${esc(json(ep.responses.find((r) => r.status === active).example))}</pre>` : "");
      out.querySelectorAll(".a-chip").forEach((c) => c.addEventListener("click", () => showExamples(Number(c.dataset.s))));
    };
    showExamples(ep.responses[0].status);
    go.addEventListener("click", async () => {
      const k = key.value.trim(), r = build();
      note.textContent = "";
      if (!/^birtu_test_[A-Za-z0-9_.-]{8,200}$/.test(k)) { note.textContent = k ? "Use a test key (birtu_test_…): live keys are not accepted here." : "Paste your test key first."; key.focus(); return; }
      if (r.missing.length) { note.textContent = "Fill in: " + r.missing.join(", "); return; }
      if (typeof r.body === "symbol") { note.textContent = "The body is not valid JSON."; ta.focus(); return; }
      go.disabled = true; note.textContent = "Sending…";
      const t0 = performance.now();
      try {
        const res = await fetch("/docs/try" + r.path, { method: ep.method, headers: Object.assign({ "X-API-Key": k, Accept: "application/json" }, r.body !== undefined ? { "Content-Type": "application/json" } : {}),
          body: r.body !== undefined && ep.method !== "GET" ? JSON.stringify(r.body) : undefined, credentials: "omit" });
        const ms = Math.round(performance.now() - t0), type = res.headers.get("content-type") || "";
        let shown;
        if (type.includes("json")) { const t = await res.text(); try { shown = esc(JSON.stringify(JSON.parse(t), null, 2)); } catch (e) { shown = esc(t); } }
        else if (type.includes("pdf")) { const blob = await res.blob(); const u = URL.createObjectURL(blob); shown = `PDF, ${Math.round(blob.size / 1024)} KB. <a href="${u}" download="invoice.pdf">Download it</a>`; }
        else shown = esc((await res.text()).slice(0, 4000));
        out.innerHTML = `<div><span class="a-status ${sclass(res.status)}"><i class="dot ${sclass(res.status)}"></i>${res.status} ${esc(res.statusText || "")}</span><span class="a-time">${ms} ms</span></div><pre>${shown}</pre>`;
        note.textContent = "";
      } catch (e) {
        out.innerHTML = `<div><span class="a-status s0">Not sent</span></div><pre>${esc(e.message)}</pre>`; note.textContent = "";
      } finally { go.disabled = false; }
    });
  }

  // ---------------- an overview section ----------------
  function intro(sec, scrollTo) {
    main.innerHTML = ""; const c = sec.cloneNode(true); c.removeAttribute("id"); main.append(c);
    main.querySelectorAll(".base").forEach((n) => { n.textContent = BASE; });
    if (sec.dataset.id === "all-endpoints") {
      main.querySelector("#all-endpoints-table").innerHTML = `<table class="a-ep-table"><tr><th>Endpoint</th><th>Does</th></tr>${A.groups.map((g) =>
        `<tr class="group"><td colspan="2">${esc(g.title)}</td></tr>` + g.items.map((e) => `<tr><td><a href="#${e.id}">${badge(e.method)}<code>${esc(e.path)}</code></a></td><td>${esc(e.title)}</td></tr>`).join("")).join("")}</table>`;
    }
    window.BB_DECORATE(main);
    right.innerHTML = `<div class="a-card"><div class="a-card-h">${svg(I.play)}Your first request</div><div class="a-respbox"><p class="empty" style="text-align:left;padding:0">Check your key: this call answers with your app, its product and whether the key is for test or live data. Open any endpoint to try it here.</p></div></div>`;
    const me = A.endpoints.find((e) => e.id === "get-me");
    right.append(codeCard(() => ({ m: me.method, url: BASE + me.path })).card);
    document.title = (sec.querySelector("h1")?.textContent || "API reference") + " · Tana docs";
    if (scrollTo) { const t = main.querySelector("#" + CSS.escape(scrollTo)); if (t) setTimeout(() => t.scrollIntoView(), 0); }
  }

  // ---------------- router ----------------
  function route() {
    let id = decodeURIComponent(location.hash.slice(1)) || "introduction"; id = ALIAS[id] || id;
    const ep = A.endpoints.find((e) => e.id === id);
    let active = id;
    if (ep) endpoint(ep);
    else {
      const sec = intros.find((s) => s.dataset.id === id) || intros.find((s) => s.querySelector("#" + CSS.escape(id))) || intros[0];
      active = sec.dataset.id; intro(sec, sec.dataset.id === id ? null : id);
    }
    side.querySelectorAll("a").forEach((a) => { const on = a.dataset.id === active; a.classList.toggle("on", on); if (on) { a.setAttribute("aria-current", "page"); a.scrollIntoView({ block: "nearest" }); } else a.removeAttribute("aria-current"); });
    if (!intros.some((s) => s.querySelector("#" + CSS.escape(id)) && s.dataset.id !== id)) window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);
  route();
})();
