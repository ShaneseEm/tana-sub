// Opens a public design site in a real (hidden) Edge and saves screenshots of its pages, plus the links it has,
// to study a design. Local use only.   node --experimental-websocket scripts/design-capture.mjs <url> [path ...]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [base, ...paths] = process.argv.slice(2);
const OUT = join(process.cwd(), "backups", "design"); mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), "edge-design-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9339", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9339/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map();
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Page.enable"); await send("Runtime.enable");
const W = 1440;
await send("Emulation.setDeviceMetricsOverride", { width: W, height: 900, deviceScaleFactor: 1, mobile: false });
const todo = paths.length ? paths : ["/"];
const seen = new Set();
for (let n = 0; n < todo.length && n < 30; n++) {
  const p = todo[n]; if (seen.has(p)) continue; seen.add(p);
  await send("Page.navigate", { url: base.replace(/\/$/, "") + p }); await sleep(6000);
  const info = await ev(`({ title: document.title, links: [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).filter((h) => h.startsWith('/') && !h.startsWith('//')))],
    buttons: [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean).slice(0, 40), h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) })`);
  const h = Math.min(3200, info?.h || 900);
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(800);
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const name = (p === "/" ? "home" : p.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")) + ".png";
  writeFileSync(join(OUT, name), Buffer.from(shot.result.data, "base64"));
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: 900, deviceScaleFactor: 1, mobile: false });
  console.log(JSON.stringify({ path: p, file: name, title: info?.title, links: info?.links, buttons: info?.buttons }));
  for (const l of info?.links ?? []) if (!seen.has(l) && !todo.includes(l)) todo.push(l);
}
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
