// Screenshots of the main screens in a real (hidden) Edge, to look at the design. Saved as PNG in backups/shots/.
//   node --experimental-websocket scripts/screenshots.mjs <team-email> <team-password> [staff-user] [staff-password]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password, staffUser = "admin", staffPw = "password"] = process.argv.slice(2);
const OUT = join(process.cwd(), "backups", "shots"); mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "edge-shots-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9338", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--hide-scrollbars", "--window-size=1440,1000", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9338/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map();
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Page.enable"); await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
const go = async (u, w = 6000) => { await send("Page.navigate", { url: u }); await sleep(w); };
const shot = async (name, full = true) => {
  const h = full ? Math.min(2600, await ev(`Math.max(document.documentElement.scrollHeight, document.body.scrollHeight)`) || 1000) : 1000;
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  writeFileSync(join(OUT, name + ".png"), Buffer.from(r.result.data, "base64"));
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  console.log("saved", name);
};
const signIn = async (site, u, p) => {
  await go(site + "/users/sign_in", 3500);
  await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(u)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(p)}; f.submit(); })()`);
  await sleep(7000);
};
const T = "http://127.0.0.1:9091", A = "http://127.0.0.1:9090";
await go(T + "/users/sign_in", 4000); await shot("01-teams-sign-in", false);
await go(A + "/users/sign_in", 4000); await shot("02-admin-sign-in", false);
await go(T + "/signup", 4000); await shot("02b-teams-create-account", false);
await signIn(T, email, password);
for (const [n, page] of [["03-team-overview", "overview"], ["04-team-plans", "plans"], ["05-team-tasks", "tasks"], ["06-team-jobs", "jobs"], ["07-team-reports", "reports"], ["08-team-apilogs", "apilogs"]]) {
  await go(`${T}/team?page=${page}`, 7000); await shot(n);
}
await go(T + "/team/apps", 7000); await shot("09-team-my-apps");
await send("Network.clearBrowserCookies");
await signIn(A, staffUser, staffPw);
await go(A + "/tenants", 3000);
await ev(`(() => { const s = document.querySelector('#kb_tenant_id'); if (!s) return; const o = [...s.options].find((x) => /debo/i.test(x.textContent)) || s.options[0]; s.value = o.value; s.form.submit(); })()`);
await sleep(5000);
for (const [n, page] of [["10-insa-overview", "overview"], ["11-insa-plans", "plans"], ["12-insa-jobs", "jobs"]]) { await go(`${A}/insa?page=${page}`, 7000); await shot(n); }
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
