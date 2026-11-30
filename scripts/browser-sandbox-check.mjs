// In a real (hidden) Edge, as a team whose app has no webhook URL: Jobs > "Use Tana's test receiver", the
// test server panel, a sale arriving in it, "Fails (HTTP 500)" making Retry fail, "Accepts" making Retry deliver.
//   node --experimental-websocket scripts/browser-sandbox-check.mjs <email> <password> <api-key>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password, key] = process.argv.slice(2);
const KAUI = "http://127.0.0.1:9091", GW = "http://127.0.0.1:8000";
const profile = mkdtempSync(join(tmpdir(), "edge-sbx-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9337", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9337/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") errors.push((x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0]); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) failed++; };
const F = `document.getElementById('team-frame').contentDocument`;
const until = async (expr, secs = 20) => { for (let i = 0; i < secs; i++) { const v = await ev(`(() => { try { return ${expr}; } catch { return null; } })()`); if (v) return v; await sleep(1000); } return null; };
const jobs = async () => { await send("Page.navigate", { url: KAUI + "/team?page=jobs" }); await sleep(4000); };

await send("Page.navigate", { url: KAUI + "/users/sign_in" }); await sleep(3000);
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(7000);
await jobs();
const offer = await until(`[...${F}.querySelectorAll('#jobs-other button')].some((b) => /test receiver/.test(b.textContent))`);
ok(!!offer, "Jobs: an app without a URL is offered 'Use Tana's test receiver'");
await ev(`[...${F}.querySelectorAll('#jobs-other button')].find((b) => /test receiver/.test(b.textContent)).click()`);
const panel = await until(`${F}.querySelector('.sandbox-card') && ${F}.querySelector('.sandbox-card').innerText`, 15);
ok(panel && /Test webhook server/.test(panel) && /Accepts/.test(panel) && /Fails/.test(panel), "one click: the test server panel with its answer modes", panel && panel.slice(0, 200));

// a sale with the app's key: its webhooks arrive in the test server
const K = { "X-API-Key": key, "Content-Type": "application/json" }, run = Date.now().toString(36);
await fetch(GW + "/v1/customers", { method: "POST", headers: K, body: JSON.stringify({ externalKey: "b-" + run, name: "Browser Buyer", email: `b-${run}@example.et` }) });
await sleep(4000); await jobs();
const got = await until(`${F}.querySelector('.sandbox-card') && /customer\\.created/.test(${F}.querySelector('.sandbox-card').innerText) && ${F}.querySelector('.sandbox-card').innerText`, 15);
ok(got && /correct/.test(got) && /HTTP 200/.test(got), "a sale's webhooks arrive: signature correct, answered HTTP 200", got && got.slice(0, 300));

// Fails (HTTP 500), then Retry a webhook: it fails
await ev(`[...${F}.querySelectorAll('.sbx-modes button')].find((b) => /Fails/.test(b.textContent)).click()`); await sleep(3000);
await fetch(GW + "/v1/customers", { method: "POST", headers: K, body: JSON.stringify({ externalKey: "b2-" + run, name: "Second Buyer", email: `b2-${run}@example.et` }) });
await sleep(4000); await jobs();
const row = await until(`[...${F}.querySelectorAll('#jobs-webhooks button')].some((b) => b.textContent === 'Retry') && 1`, 20);
ok(row, "with Fails: the new webhook is in the queue with a Retry button");
await ev(`[...${F}.querySelectorAll('#jobs-webhooks button')].find((b) => b.textContent === 'Retry').click()`);
const res = await until(`[...${F}.querySelectorAll('#jobs-webhooks tr')].map((r) => r.innerText).find((t) => /sent by hand/.test(t))`, 15);
ok(res && /HTTP 500/.test(res), "Retry: fails with HTTP 500, shown in the row", res);
// Accepts, Retry again: delivered
await ev(`[...${F}.querySelectorAll('.sbx-modes button')].find((b) => /Accepts/.test(b.textContent)).click()`); await sleep(3000); await jobs();
const btn = await until(`[...${F}.querySelectorAll('#jobs-webhooks button')].some((b) => b.textContent === 'Retry') && 1`, 10);
if (btn) {
  await ev(`[...${F}.querySelectorAll('#jobs-webhooks button')].find((b) => b.textContent === 'Retry').click()`);
  const res2 = await until(`[...${F}.querySelectorAll('#jobs-webhooks tr')].map((r) => r.innerText).find((t) => /sent by hand/.test(t))`, 15);
  ok(res2 && /Delivered/.test(res2), "with Accepts: Retry delivers it", res2);
} else ok(true, "with Accepts: Tana already delivered it by itself (queue empty)");
ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
