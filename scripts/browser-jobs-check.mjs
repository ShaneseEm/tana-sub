// In a real (hidden) Edge, as a team whose app has NO webhook URL: the Jobs page shows a Send now button on each
// waiting webhook and a box to save the URL right there (no API key); after saving, the webhooks go out, fail
// (nothing answers on port 9), and each failed one gets a Retry button that works.
//   node --experimental-websocket scripts/browser-jobs-check.mjs <email> <password>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password] = process.argv.slice(2);
const KAUI = "http://127.0.0.1:9091";
const profile = mkdtempSync(join(tmpdir(), "edge-jobs-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9336", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9336/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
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

await send("Page.navigate", { url: KAUI + "/users/sign_in" }); await sleep(3000);
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(7000);
await send("Page.navigate", { url: KAUI + "/team?page=jobs" }); await sleep(4000);

const box = await until(`${F}.querySelector('#jobs-other form.set-url') && ${F}.querySelector('#jobs-other form.set-url').innerText`);
ok(box && /no webhook URL/.test(box), "Jobs: the app without a URL gets a 'set it here' box", box);
const sendNow = await until(`[...${F}.querySelectorAll('#jobs-webhooks button')].map((b) => b.textContent).join(',')`);
ok(/Retry/.test(sendNow ?? ""), "Jobs: each waiting webhook has a Retry button", sendNow);
await ev(`[...${F}.querySelectorAll('#jobs-webhooks button')].find((b) => b.textContent === 'Retry').click()`);
const why = await until(`${F}.getElementById('error').textContent`, 5);
ok(/no webhook URL yet/.test(why ?? ""), "Retry without a URL says why it cannot go anywhere", why);

await ev(`(() => { const f = ${F}.querySelector('#jobs-other form.set-url'); f.querySelector('input').value = 'http://127.0.0.1:9/hooks'; f.requestSubmit(); })()`);
const saved = await until(`/Saved/.test(${F}.querySelector('#jobs-other').innerText) && ${F}.querySelector('#jobs-other').innerText`, 10);
ok(saved && /whsec_/.test(saved), "Save: the URL is saved and the signing secret shown", saved && saved.slice(0, 160));

console.log("... waiting for the webhooks to fail against the dead address (about 30 s)");
await sleep(30000);
await send("Page.navigate", { url: KAUI + "/team?page=jobs" }); await sleep(4000);
const retry = await until(`[...${F}.querySelectorAll('#jobs-webhooks button')].some((b) => b.textContent === 'Retry') && [...${F}.querySelectorAll('#jobs-webhooks tr')].map((r) => r.innerText.replace(/\\s+/g, ' ')).join(' | ')`, 30);
ok(retry, "Jobs: the failed webhooks now have a Retry button", retry);
await ev(`[...${F}.querySelectorAll('#jobs-webhooks button')].find((b) => b.textContent === 'Retry').click()`);
const result = await until(`[...${F}.querySelectorAll('#jobs-webhooks tr')].map((r) => r.innerText).find((t) => /sent by hand/.test(t))`, 20);
ok(result && /Not delivered/.test(result), "Retry: sends it now and shows the answer in the row (here: not delivered, nothing listens)", result);
await ev(`[...${F}.querySelectorAll('#jobs-webhooks button')].find((b) => b.textContent === 'Details').click()`);
const det = await until(`${F}.querySelector('.webhook-details') && ${F}.querySelector('.webhook-details').innerText`, 10);
ok(det && /Every try/.test(det) && /by hand/.test(det) && /Data sent/.test(det) && /Customer/.test(det), "Details: customer, data sent, and every try (the last one by hand)", det && det.slice(0, 300));
const afterErr = await ev(`${F}.getElementById('error').textContent`);
ok(!afterErr, "no error message on the page", afterErr);

// Tasks: the item explains itself
await send("Page.navigate", { url: KAUI + "/team?page=tasks" }); await sleep(4000);
const card = await until(`${F}.querySelector('.ops-webhook_failed') && ${F}.querySelector('.ops-webhook_failed').innerText`, 15);
ok(card && /Why/.test(card) && /Effect/.test(card) && /What to do/.test(card) && /Retry all/.test(card), "Tasks: the failed webhooks item has Why / Effect / What to do and Retry all", card && card.slice(0, 400));
await ev(`[...${F}.querySelectorAll('.ops-webhook_failed button')].find((b) => /Retry all/.test(b.textContent)).click()`);
const allRes = await until(`(() => { const r = ${F}.querySelector('.ops-webhook_failed .ops-result'); return r && /Sent|Nothing to retry/.test(r.textContent) ? r.textContent : null; })()`, 25);
ok(allRes, "Tasks: Retry all sends them again and says how it went", allRes);
ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
