// In a real (hidden) Edge: after signing in a team lands straight in its LIVE data (no choice page, no red bar about
// Kaui set-up), and the top bar's Live mode / Sandbox switch changes the data in one click and stays on the same page.
//   node --experimental-websocket scripts/browser-switch-check.mjs <email> <password>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password] = process.argv.slice(2);
const KAUI = "http://127.0.0.1:9091";
const profile = mkdtempSync(join(tmpdir(), "edge-switch-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9335", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9335/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") errors.push((x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0]); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) failed++; };
// Which data: the top bar's Live mode / Sandbox switch (.bb-mode-btn.on); a red pop-up would mean Tana is down.
const state = () => ev(`({ url: location.pathname + location.search, h1: (document.querySelector('h1') || {}).innerText || '',
  mode: (document.querySelector('.bb-mode-btn.on') || {}).innerText || '', redToast: [...document.querySelectorAll('.bb-toast.down')].map((t) => t.innerText).join(' '),
  toasts: [...document.querySelectorAll('.bb-toast')].map((t) => t.querySelector('b').textContent) })`);

await send("Page.navigate", { url: KAUI + "/users/sign_in" }); await sleep(3000);
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(8000);
let s = await state();
ok(/^\/team\?page=overview/.test(s.url) && !/Which data/i.test(s.h1), "after sign-in: straight to Overview (no choice page)", s);
ok(/Live mode/.test(s.mode), "... in the LIVE data (top bar says Live mode)", s.mode);
ok(!s.redToast, "no red 'Tana is having a problem' pop-up", s.redToast);

await send("Page.navigate", { url: KAUI + "/team?page=jobs" }); await sleep(5000);
const link = await ev(`[...document.querySelectorAll('.bb-mode-btn')].find((a) => /Sandbox/.test(a.textContent))?.getAttribute('href')`);
ok(/switch-data\?page=jobs/.test(link ?? ""), "the top bar's 'Sandbox' switch keeps the page (Jobs)", link);
await send("Page.navigate", { url: KAUI + link }); await sleep(6000);
s = await state();
ok(/page=jobs/.test(s.url) && /Sandbox/.test(s.mode), "one click: now Sandbox (TEST data), still on Jobs", s);
ok(s.toasts.includes("You are in Sandbox"), "a 'You are in Sandbox' pop-up appears", s.toasts);
await sleep(16000);
ok(!(await state()).toasts.length, "the pop-up is gone after 15 seconds", (await state()).toasts);
const back = await ev(`[...document.querySelectorAll('.bb-mode-btn')].find((a) => /Live mode/.test(a.textContent))?.getAttribute('href')`);
await send("Page.navigate", { url: KAUI + back }); await sleep(6000);
s = await state();
ok(/page=jobs/.test(s.url) && /Live mode/.test(s.mode), "the 'Live mode' switch: back to live, still on Jobs", s);
ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
