// My apps > AI assistants (MCP) in a real (hidden) Edge, as a team: the menu item, Generate MCP key in one click, the key
// shown once and filled in each client's set-up (Claude Code, Claude Desktop, VS Code, Cursor, Custom), Copy, the
// key list and Revoke. Screenshots: backups/shots/mcp-page*.png
//   node --experimental-websocket scripts/browser-mcp-page-check.mjs <team-email> <team-password>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password] = process.argv.slice(2);
const SITE = "http://127.0.0.1:9091";
const profile = mkdtempSync(join(tmpdir(), "edge-mcp-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9341", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9341/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") { const t = (x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0]; if (!/Transition was aborted/.test(t)) errors.push(t); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
await send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"], origin: SITE }).catch(() => {});
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c || x === undefined ? "" : "  -> " + JSON.stringify(x).slice(0, 300))); if (!c) failed++; };
const go = async (url, wait = 3000) => { await send("Page.navigate", { url }); await sleep(wait); };
mkdirSync("backups/shots", { recursive: true });
const shot = async (name) => { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(`backups/shots/${name}.png`, Buffer.from(r.result.data, "base64")); };
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

await go(SITE + "/users/sign_in");
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(8000);
await go(SITE + "/team/apps?tools=mcp", 4000);
const nav = await ev(`(() => { const a = [...document.querySelectorAll('a')].find((x) => /AI assistants/.test(x.textContent)); return a && { href: a.getAttribute('href'), on: a.classList.contains('on') || a.getAttribute('aria-current') === 'page' || /active|on/.test(a.className) }; })()`);
ok(nav?.href === "/team/apps?tools=mcp", "side menu: Developers > AI assistants", nav);
ok(/#mcp$/.test(await ev(`document.getElementById('team-frame')?.getAttribute('src') ?? ''`)), "it opens My apps on the AI assistants page");
await shot("mcp-page-in-kaui");

await go(SITE + "/team/portal#mcp", 4000);
let s = await ev(`({ shown: !document.getElementById('pane-mcp').hidden, h1: document.querySelector('#pane-mcp h1')?.textContent, tabs: [...document.querySelectorAll('#mcp-tabs button')].map((b) => b.textContent),
  code: document.getElementById('mcp-config-code').textContent, apps: document.getElementById('mcp-app').options.length })`);
ok(s.shown && /^Connect AI assistants to Tana.?$/.test(s.h1 ?? ""), "the page: Connect AI assistants to Tana", s.h1);
ok(s.tabs.join() === "Claude Code CLI,Claude Desktop,VS Code,Cursor,Codex,Custom SDK / code" && /YOUR_MCP_KEY/.test(s.code) && s.apps >= 1, "five clients, a set-up with a placeholder until a key is made", s);
await ev(`document.getElementById('mcp-open').click()`); await sleep(400);
ok(await ev(`!document.getElementById('mcp-form').hidden`), "Generate MCP key opens the choices (app, data, access)");
await shot("mcp-page-form");
await ev(`document.querySelector('#mcp-form [name=name]').value = 'Browser check'; document.querySelector('#mcp-form').requestSubmit()`); await sleep(2500);
s = await ev(`({ box: document.getElementById('mcp-new').innerText, key: document.querySelector('#mcp-new code')?.textContent, code: document.getElementById('mcp-config-code').textContent })`);
ok(/^tana_mcp_/.test(s.key ?? "") && /shown only once/.test(s.box) && /not with the API/.test(s.box), "the new key is shown once, with a warning", s.box?.slice(0, 120));
ok(s.code.includes("Authorization: Bearer " + s.key) && s.code.includes("http://127.0.0.1:8000/mcp/readonly") && /claude mcp add --transport http tana/.test(s.code), "Claude Code: the command with the key and the read-only address", s.code);
const all = await ev(`(() => { const out = {}; for (const b of document.querySelectorAll('#mcp-tabs button')) { b.click(); out[b.textContent] = document.getElementById('mcp-config-code').textContent; } return out; })()`);
const key = s.key;
ok(Object.entries(all).every(([t, c]) => t.startsWith("Custom") ? c.includes("/mcp/readonly") : c.includes(key)) && JSON.parse(all["VS Code"]).servers.tana.headers.Authorization === "Bearer " + key && JSON.parse(all["Cursor"]).mcpServers.tana.url.endsWith("/mcp/readonly")
  && JSON.parse(all["Claude Desktop"]).mcpServers.tana.args.includes("mcp-remote"), "every client's set-up is filled in and valid (JSON parses)", Object.keys(all));
await ev(`document.querySelectorAll('#mcp-tabs button')[0].click()`);
await ev(`document.getElementById('mcp-copy').click()`); await sleep(400);
ok(/Copied|Select/.test(await ev(`document.getElementById('mcp-copy').textContent`)), "Copy");
const rows = await ev(`[...document.querySelectorAll('#mcp-keys-body tr')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
ok(rows.some((r) => /Browser check/.test(r) && /Test/.test(r) && /Read only/.test(r) && /Revoke/.test(r)) && !rows.join().includes(key), "Your MCP keys: the new key (prefix only) with Revoke", rows);
await shot("mcp-page");
await ev(`window.confirm = () => true; [...document.querySelectorAll('#mcp-keys-body button')].find((b) => b.textContent === 'Revoke' && b.closest('tr').innerText.includes('Browser check')).click()`); await sleep(2000);
ok(await ev(`[...document.querySelectorAll('#mcp-keys-body tr')].some((r) => r.innerText.includes('Browser check') && r.innerText.includes('Revoked'))`), "Revoke: the key shows as revoked");
ok((await fetch("http://127.0.0.1:8000/mcp", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status === 401, "... and it no longer works");
ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
