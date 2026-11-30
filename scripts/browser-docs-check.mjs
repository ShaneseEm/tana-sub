// The developer docs in a real (hidden) Edge, on the system's own site: guide, API reference and MCP pages, menus,
// search (Ctrl+K), the API reference (endpoint list, filter, an endpoint page, Try it with a TEST key through the
// site's /docs/try, a live key refused, code samples in six languages), old links, the site's colour (green on the
// teams' site, orange on the admin site), light by default and dark on request, a phone, no browser errors, and
// nothing left on port 8000. Screenshots: backups/shots/docs-*.png.
//   node --experimental-websocket scripts/browser-docs-check.mjs [site-url]      (default http://127.0.0.1:9091)
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const SITE = (process.argv[2] ?? "http://127.0.0.1:9091").replace(/\/$/, "");
const admin = /:9090$/.test(SITE);
const tag = admin ? "admin-" : "";
const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const [staffTok] = execFileSync("node", ["scripts/admin-cli.mjs", "tokens"], { encoding: "utf8" }).trim().split(/\s+/);
const testKey = (await (await fetch(`${GW}/admin/api/keys?project=qa-lab`, { method: "POST", headers: { Authorization: "Bearer " + staffTok, "Content-Type": "application/json" },
  body: JSON.stringify({ integrator: "docs-try-" + Date.now().toString(36), env: "sandbox", reason: "docs Try it check" }) })).json()).key;
if (!/^birtu_test_/.test(testKey ?? "")) throw new Error("could not get a test key for Try it");

const profile = mkdtempSync(join(tmpdir(), "edge-docs-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9337", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9337/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") errors.push((x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0]);
  if (x.method === "Log.entryAdded" && x.params.entry.level === "error" && !/status of (400|404|429)/.test(x.params.entry.text)) errors.push(x.params.entry.text + " " + (x.params.entry.url ?? "")); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable"); await send("Log.enable");
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c || x === undefined ? "" : "  -> " + JSON.stringify(x).slice(0, 300))); if (!c) failed++; };
const go = async (path, wait = 1800) => { await send("Page.navigate", { url: SITE + path }); await sleep(wait); };
mkdirSync("backups/shots", { recursive: true });
const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(`backups/shots/docs-${tag}${name}.png`, Buffer.from(r.result.data, "base64")); };
const size = (w, h, mobile) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
const brand = admin ? "rgb(236, 91, 38)" : "rgb(14, 154, 127)";

await size(1440, 1000, false);
// ---- guide and MCP pages ----
for (const [path, name, h1] of [["/docs", "guide", "Connect your product"], ["/docs/mcp", "mcp", "Connecting AI assistants to Tana"]]) {
  await go(path);
  const s = await ev(`({ h1: document.querySelector('h1')?.textContent, side: document.querySelectorAll('.d-side a').length, toc: document.querySelectorAll('.d-toc a').length,
    topOn: document.querySelector('.d-nav a.on')?.textContent, dark: document.documentElement.dataset.theme === 'dark', bg: getComputedStyle(document.body).backgroundColor,
    mark: getComputedStyle(document.querySelector('.d-open')).backgroundColor, site: document.documentElement.dataset.site,
    base: [...document.querySelectorAll('.base')].map((b) => b.textContent), copy: document.querySelectorAll('pre .copy').length, pre: document.querySelectorAll('pre').length,
    insa: /\\bINSA\\b/.test(document.body.innerText) })`);
  ok(s.h1?.includes(h1), `${name}: "${s.h1?.replace(/#$/, "")}"`, s);
  ok(s.side === 21 && s.toc > 4, `${name}: left menu (${s.side}) and On this page (${s.toc})`, s);
  ok(s.topOn && !s.dark && s.bg === "rgb(255, 255, 255)" && s.mark === brand && s.site === (admin ? "admin" : "teams"), `${name}: light, in the site's colour (${s.site}, ${s.mark})`, s);
  ok(s.base.length && s.base.every((b) => /^https?:\/\/[^{]+$/.test(b) && !b.startsWith(SITE)), `${name}: examples show the API's address (${s.base[0]})`, s.base);
  ok(s.pre === s.copy, `${name}: a Copy button on every code box (${s.copy})`, s);
  ok(!s.insa, `${name}: the word INSA is not on the page`);
  await shot(name);
}
ok(await ev(`[...document.querySelectorAll('.tabs')[0].querySelectorAll('[role=tab]')].map((x) => x.textContent).join()`) === "Claude Desktop,Claude Code CLI,VS Code,Cursor,Codex,Custom SDK / code", "MCP: assistant tabs");
ok(await ev(`(() => { const a = document.querySelector(".mcp-cta-btn"); return !!a && a.getAttribute("href").endsWith("/team/apps?tools=mcp") && /Generate MCP key/.test(a.textContent) && document.querySelectorAll("#connect ~ .tabs [data-copy]").length === 6; })()`), "MCP: Need a Tana MCP key? box with Generate MCP key, a Copy button on every client");
const tools = await ev(`[...document.querySelectorAll('h3[id^=tools-] + .table td:first-child code')].map((c) => c.textContent)`);
ok(new Set(tools).size === 24, "MCP: all 24 tools in the reference", tools);

// ---- search ----
await go("/docs");
await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`); await sleep(1500);
ok(await ev(`document.querySelector('.d-search').classList.contains('open') && document.activeElement === document.querySelector('.d-search input')`), "search: Ctrl+K opens the search window");
const look = async (text) => { await ev(`(() => { const q = document.querySelector('.d-search input'); q.value = ${JSON.stringify(text)}; q.dispatchEvent(new Event('input')); })()`); await sleep(300);
  return ev(`[...document.querySelectorAll('.d-search-item')].map((a) => ({ t: a.querySelector('b').textContent, h: a.getAttribute('href') }))`); };
let r = await look("cancel subscription");
ok(r[0]?.h === "/docs/api#cancel-subscription", `search "cancel subscription": first result ${r[0]?.t}`, r);
r = await look("signature");
ok(r.some((x) => x.h === "/docs#verify"), `search "signature": finds the guide's webhook check`, r.slice(0, 4));
r = await look("claude code");
ok(r.some((x) => x.h.startsWith("/docs/mcp#")), `search "claude code": finds the MCP page`, r.slice(0, 4));
r = await look("zzqqxx"); ok(r.length === 0 && await ev(`!!document.querySelector('.d-search-empty')`), "search: a clear message when nothing is found");
await look("access"); await shot("search");
await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(200);
ok(!(await ev(`document.querySelector('.d-search').classList.contains('open')`)), "search: Esc closes it");

// ---- API reference ----
await go("/docs/api", 2200);
let s = await ev(`({ h1: document.querySelector('.a-main h1')?.textContent, links: document.querySelectorAll('.a-side a').length, eps: document.querySelectorAll('.a-side a .m').length,
  on: document.querySelector('.a-side a.on')?.dataset.id, code: document.querySelector('.a-try .a-code pre')?.innerText, insa: /\\bINSA\\b/.test(document.body.innerText),
  mark: getComputedStyle(document.querySelector('.d-open')).backgroundColor })`);
ok(s.h1 === "API reference" && s.on === "introduction", "API: opens on the Introduction", s);
ok(s.eps === 27 && s.links === 33, `API: left menu with ${s.eps} endpoints and 6 overview pages`, s);
ok(/curl --request GET/.test(s.code ?? "") && s.mark === brand && !s.insa, "API: first-request code sample; site colour; no INSA", s);
await shot("api");
await ev(`(() => { const f = document.querySelector('.a-filter input'); f.value = 'invoice'; f.dispatchEvent(new Event('input')); })()`);
const vis = await ev(`[...document.querySelectorAll('.a-side li')].filter((l) => !l.hidden && l.closest('.a-group:not([hidden])')).map((l) => l.textContent.trim())`);
ok(vis.length >= 3 && vis.every((t) => /invoice|receipt|payment/i.test(t)), `API: the filter keeps only matching endpoints (${vis.length})`, vis);
await ev(`(() => { const f = document.querySelector('.a-filter input'); f.value = ''; f.dispatchEvent(new Event('input')); })()`);

await go("/docs/api#create-customer", 2000);
s = await ev(`({ h1: document.querySelector('.a-main h1')?.textContent, bar: document.querySelector('.a-bar')?.innerText, sec: !!document.querySelector('.a-sec'),
  fields: [...document.querySelectorAll('.a-main .a-field b')].map((b) => b.textContent), resp: [...document.querySelectorAll('.a-resp > button')].map((b) => b.textContent.trim().slice(0, 3)),
  perm: document.querySelector('.a-meta')?.innerText, on: document.querySelector('.a-side a.on')?.dataset.id, body: document.querySelector('.a-body')?.value })`);
ok(s.h1 === "Create a customer" && /POST\s*\/v1\/customers/.test(s.bar) && s.on === "create-customer", "endpoint page: title, POST /v1/customers, selected in the menu", s);
ok(s.sec && ["externalKey", "name", "email", "tin"].every((f) => s.fields.includes(f)) && /customers:write/.test(s.perm), "endpoint page: security, body fields, permission customers:write", s);
ok(s.resp.join() === "201,200,409,400", "endpoint page: the documented answers 201, 200, 409, 400", s.resp);
const langs = await ev(`(async () => { const sel = document.querySelector('.a-code select'); const out = {}; for (const o of sel.options) { sel.value = o.value; sel.dispatchEvent(new Event('change')); out[o.value] = document.querySelector('.a-code pre').innerText; } sel.value = 'curl'; sel.dispatchEvent(new Event('change')); return out; })()`);
ok(Object.keys(langs).join() === "curl,javascript,python,php,java,csharp" && Object.values(langs).every((c) => c.includes("/v1/customers") && /TANA_KEY/.test(c) && c.includes("externalKey")),
  "code samples: cURL, JavaScript, Python, PHP, Java and C#, each with the URL, the key from TANA_KEY and the body", Object.keys(langs));
await ev(`(() => { const k = document.querySelector('#t-key'); k.value = 'birtu_live_0123456789abcdef'; k.dispatchEvent(new Event('input')); document.querySelector('.a-go button').click(); })()`); await sleep(400);
ok(/test key/i.test(await ev(`document.querySelector('.a-go small').textContent`)), "Try it: a live key is refused in the page");
const proxied = await (await fetch(SITE + "/docs/try/v1/me", { headers: { "X-API-Key": "birtu_live_0123456789abcdef" } })).json();
ok(proxied.error?.code === "test_key_only", "Try it: the site refuses live keys too", proxied);
await ev(`(() => { const k = document.querySelector('#t-key'); k.value = ${JSON.stringify(testKey)}; k.dispatchEvent(new Event('input'));
  const ta = document.querySelector('.a-body'); const b = JSON.parse(ta.value); b.externalKey = 'docs-try-' + Date.now(); b.email = b.externalKey + '@example.et'; ta.value = JSON.stringify(b, null, 2);
  document.querySelector('.a-go button').click(); })()`); await sleep(4000);
s = await ev(`({ status: document.querySelector('.a-respbox .a-status')?.textContent, body: document.querySelector('.a-respbox pre')?.textContent })`);
ok(/^201/.test(s.status ?? "") && /"id":/.test(s.body ?? ""), `Try it: a real call with the test key answers ${s.status}`, s);
await shot("api-endpoint");
await go("/docs/api#get-me", 1500);
await ev(`document.querySelector('.a-go button').click()`); await sleep(2500);
s = await ev(`({ status: document.querySelector('.a-respbox .a-status')?.textContent, body: document.querySelector('.a-respbox pre')?.textContent })`);
ok(/^200/.test(s.status ?? "") && /"env": "sandbox"/.test(s.body ?? ""), "Try it: the key is remembered in the tab; GET /v1/me answers 200 (sandbox)", s.status);
await go("/docs/api#nope-nope", 1500);
ok(await ev(`document.querySelector('.a-main h1')?.textContent`) === "API reference", "an unknown #page shows the Introduction");

// ---- old links, dark mode, port 8000 ----
for (const [from, to] of [["/docs#access", "Check access"], ["/docs#rules", "Errors"], ["/docs/api#reference", "All endpoints"], ["/docs/api#idempotency", "Limits and retries"]]) {
  await go(from, 2200); const h = await ev(`document.querySelector('.a-main h1')?.textContent`);
  ok(h === to, `old link ${from} opens "${to}"`, h);
}
await go("/docs#mcp"); ok(await ev(`location.pathname + location.hash`) === "/docs/mcp#overview", "old link /docs#mcp opens the MCP page");
await ev(`document.querySelector('.d-theme').click()`);
await go("/docs/api#create-subscription", 1800);
ok(await ev(`document.documentElement.dataset.theme === 'dark' && getComputedStyle(document.body).backgroundColor !== 'rgb(255, 255, 255)'`), "dark mode: chosen once, kept on the API reference");
await shot("api-dark");
await ev(`document.querySelector('.d-theme').click()`);
ok((await fetch(GW + "/docs/", { redirect: "manual" })).status === 404 && (await fetch(GW + "/portal", { redirect: "manual" })).status === 404, "port 8000: no docs and no pages (API only)");

// ---- phone ----
await size(390, 844, true);
for (const path of ["/docs", "/docs/api", "/docs/api#create-subscription", "/docs/mcp"]) {
  await go(path, 2000);
  const m = await ev(`({ w: document.documentElement.scrollWidth, vw: innerWidth, btn: !!document.querySelector('.d-menu-btn').offsetWidth })`);
  ok(m.w <= m.vw && m.btn, `phone ${path}: no sideways scrolling (${m.w} of ${m.vw}px), menu button`, m);
}
await go("/docs/api#create-subscription", 2000); await shot("phone-api");
await ev(`document.querySelector('.d-menu-btn').click()`); await sleep(400);
ok(await ev(`document.body.classList.contains('menu-open') && getComputedStyle(document.querySelector('.a-side')).visibility === 'visible'`), "phone: the menu button opens the endpoint list");
await shot("phone-menu");

ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
