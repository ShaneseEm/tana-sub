// Checks, in a real (hidden) Edge, that the "fix it" links on the team pages open the exact place:
// the status bar -> Jobs, Tasks "waiting for a webhook URL" -> Jobs (the URL is set there); Developer tools > 1. Webhook (asks for the key first,
// then opens that tab, not Get started).
//   node --experimental-websocket scripts/browser-links-check.mjs <email> <password> <api-key>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [email, password, key] = process.argv.slice(2);
const KAUI = "http://127.0.0.1:9091";
const profile = mkdtempSync(join(tmpdir(), "edge-links-"));
const edge = spawn("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", ["--headless=new", "--remote-debugging-port=9334", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9334/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") errors.push((x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0]); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
const go = async (u, w = 6000) => { await send("Page.navigate", { url: u }); await sleep(w); };
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) failed++; };

await go(KAUI + "/users/sign_in", 3000);
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(5000);

// Tasks: the link of "events waiting for a webhook URL"
await go(KAUI + "/team?page=tasks", 7000);
let links = [];
for (let i = 0; i < 20 && !links.length; i++) { links = (await ev(`(() => { const f = document.getElementById('team-frame'); const d = f && f.contentDocument; return d ? [...d.querySelectorAll('#attention a')].map((a) => a.textContent + ' ' + a.getAttribute('href')) : []; })()`)) ?? []; if (!links.length) await sleep(1000); }
ok((links ?? []).some((l) => /Set webhook URL.*page=jobs/.test(l)), "Tasks: 'waiting for a webhook URL' links to Jobs, where the URL is set", links);

// The link itself: asks for the key, then opens 1. Webhook
await go(KAUI + "/team/apps?tools=webhook", 7000);
const frame = `document.getElementById('team-frame').contentDocument`;
const asked = await ev(`!!${frame}.querySelector('#reveal-box input[type=password]')`);
ok(asked, "Developer tools link: asks for the API key first");
await ev(`(() => { const d = ${frame}; const i = d.querySelector('#reveal-box input[type=password]'); i.value = ${JSON.stringify(key)}; i.form.requestSubmit(); })()`);
await sleep(5000);
const tab = await ev(`(() => { const d = ${frame}; const s = [...d.querySelectorAll('#app main > section')].find((x) => !x.hidden); return s ? s.id + ' | ' + s.innerText.slice(0, 80).replace(/\\s+/g, ' ') : 'none'; })()`);
ok(/tab-webhook/.test(tab ?? ""), "after the key: 1. Webhook is open (not Get started)", tab);

// Again, now the key is remembered in this tab: straight to the tab asked for
await go(KAUI + "/team/apps?tools=plans", 7000);
const tab2 = await ev(`(() => { const d = ${frame}; const s = [...d.querySelectorAll('#app main > section')].find((x) => !x.hidden); return s ? s.id : 'none'; })()`);
ok(tab2 === "tab-plans", "with the key remembered: ?tools=plans opens 2. Plans directly", tab2);

// The status bar link (when it shows)
await go(KAUI + "/team?page=overview", 7000);
const bar = await ev(`(() => { const b = document.getElementById('team-status-bar'); const a = b && b.querySelector('a'); return b && !b.hidden ? b.innerText + ' -> ' + (a ? a.getAttribute('href') : '') : '(no bar)'; })()`);
ok(bar === "(no bar)" || /page=jobs/.test(bar), "status bar (if any) links to the Jobs page", bar);
ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
