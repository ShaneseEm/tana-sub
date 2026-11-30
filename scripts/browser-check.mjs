// Opens team pages in a real (hidden) Microsoft Edge, signed in to the teams' Kaui site, and reports what a person
// would see: the text of each page and every browser error. Local checking only.
//   node --experimental-websocket scripts/browser-check.mjs <email> <password> [tenant-name-part] [page ...]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [email, password, tenantPart = "", ...pagesArg] = process.argv.slice(2);
const PAGES = pagesArg.length ? pagesArg : ["overview", "subscribers", "invoices", "payments", "plans", "tasks", "jobs", "reports", "apilogs"];
const KAUI = process.env.KAUI_TEAMS ?? "http://127.0.0.1:9091";
const EDGE = process.env.EDGE ?? "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const profile = mkdtempSync(join(tmpdir(), "edge-check-"));
const port = 9333;
const edge = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch { /* starting */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") errors.push("JS error: " + (msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text).split("\n")[0]);
  if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push("console: " + msg.params.args.map((a) => a.value ?? a.description).join(" "));
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push("browser: " + msg.params.entry.text + " " + (msg.params.entry.url ?? ""));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalIn = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable");
const go = async (url, wait = 4000) => { await send("Page.navigate", { url }); await sleep(wait); };

// Sign in, choose the data (tenant), then open each page.
await go(KAUI + "/users/sign_in", 3000);
await evalIn(`(() => { const f = document.querySelector('form#new_user') || document.querySelector('form');
  f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(5000);
if (tenantPart) {
  await go(KAUI + "/tenants", 3000);
  const chose = await evalIn(`(() => { const s = document.querySelector('#kb_tenant_id'); if (!s) return 'no tenant list';
    const o = [...s.options].find((x) => x.textContent.includes(${JSON.stringify(tenantPart)})); if (!o) return 'not found: ' + [...s.options].map((x) => x.textContent).join(' | ');
    s.value = o.value; s.form.submit(); return 'chose ' + o.textContent; })()`);
  console.log("data:", chose); await sleep(5000);
}
// Straight after signing in (no data chosen): where did Kaui put us, and what does the bar at the top show?
{
  await go(`${KAUI}/team?page=overview`, 7000);
  const top = await evalIn(`(() => ({ url: location.pathname + location.search,
    flash: [...document.querySelectorAll('.alert')].map((x) => x.innerText.trim()).filter(Boolean),
    statusBar: (document.getElementById('team-status-bar') || {}).hidden === false ? document.getElementById('team-status-bar').innerText : '(hidden)',
    plugMenu: !!document.querySelector('.fa-plug'), emptyMenus: [...document.querySelectorAll('.tag-select-box')].filter((b) => !b.innerText.trim()).length,
    who: (document.querySelector('.account-menu li') || {}).innerText }))()`);
  console.log("after sign-in:", JSON.stringify(top));
}
for (const p of PAGES) {
  errors.length = 0;
  await go(`${KAUI}/team?page=${p}`, 7000);
  const text = await evalIn(`(() => { const f = document.getElementById('team-frame'); const d = f && f.contentDocument;
    if (!d) return 'NO FRAME. page: ' + document.body.innerText.slice(0, 300);
    const sec = [...d.querySelectorAll('body > section')].find((s) => !s.hidden);
    const err = d.getElementById('error'); return (err && err.textContent ? '[ERROR SHOWN] ' + err.textContent + ' | ' : '') + (sec ? sec.innerText.replace(/\\s+/g, ' ').slice(0, 400) : 'NO VISIBLE SECTION'); })()`);
  console.log(`\n== ${p}\n${text}`);
  for (const e of [...new Set(errors)]) console.log("   " + e);
}
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* in use */ }
