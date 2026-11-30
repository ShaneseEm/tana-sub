// The landing page and moving to the docs, in a real (hidden) Edge on the teams' site: "/" shows the landing page when
// signed out (Sign in, Create account, Docs), it fits a phone, a signed-in team sees "Open my workspace" and still lands
// on its Overview at "/", and "Help & documentation" opens the docs in the same tab. Screenshots: backups/shots/landing-*.png
//   node --experimental-websocket scripts/browser-landing-check.mjs <team-email> <team-password>
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [email, password] = process.argv.slice(2);
const SITE = "http://127.0.0.1:9091";
const profile = mkdtempSync(join(tmpdir(), "edge-landing-"));
const edge = spawn("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", ["--headless=new", "--remote-debugging-port=9339", `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { try { target = (await (await fetch("http://127.0.0.1:9339/json")).json()).find((t) => t.type === "page"); } catch { /* */ } await sleep(200); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener("open", r));
let id = 0; const waiting = new Map(); const errors = [];
ws.addEventListener("message", (m) => { const x = JSON.parse(m.data); if (x.id && waiting.has(x.id)) { waiting.get(x.id)(x); waiting.delete(x.id); }
  if (x.method === "Runtime.exceptionThrown") { const t = (x.params.exceptionDetails.exception?.description ?? x.params.exceptionDetails.text).split("\n")[0];
    // A page change that interrupts the cross-fade (the test clicks fast): the browser says so before any page script runs. Harmless, not shown to people.
    if (!/Transition was aborted/.test(t)) errors.push(t); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
let failed = 0; const ok = (c, w, x) => { console.log((c ? "PASS " : "FAIL ") + w + (c || x === undefined ? "" : "  -> " + JSON.stringify(x).slice(0, 300))); if (!c) failed++; };
const go = async (url, wait = 2500) => { await send("Page.navigate", { url }); await sleep(wait); };
mkdirSync("backups/shots", { recursive: true });
const shot = async (name, full) => { const r = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: !!full }); writeFileSync(`backups/shots/landing-${name}.png`, Buffer.from(r.result.data, "base64")); };
const size = (w, h, mobile) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });

await size(1440, 900, false);
await go(SITE + "/");
let s = await ev(`({ url: location.pathname, h1: document.querySelector('h1')?.textContent, signed: document.documentElement.dataset.signedIn,
  links: [...document.querySelectorAll('a')].filter((a) => a.offsetParent).map((a) => a.getAttribute('href')),
  full: (() => { const r = document.querySelector('.frame').getBoundingClientRect(), cs = getComputedStyle(document.querySelector('.frame')); return r.left === 0 && Math.round(r.width) === document.documentElement.clientWidth && r.height >= document.documentElement.clientHeight - 1 && cs.borderRadius === '0px'; })(),
  footCols: document.querySelectorAll('footer .f-col').length, year: document.getElementById('year')?.textContent,
  insa: /\\bINSA\\b/.test(document.body.innerText), workspace: [...document.querySelectorAll('a')].some((a) => a.offsetParent && /Open my workspace/.test(a.textContent)) })`);
ok(s.url === "/" && /Billing that flows/.test(s.h1 ?? ""), "signed out: / shows the landing page", s);
ok(s.signed === "false" && ["/users/sign_in", "/signup", "/docs", "/docs/api"].every((h) => s.links.includes(h)) && !s.workspace, "it offers Sign in, Create account, the docs and the API", s.links);
ok(s.full && !s.insa, "the top part fills the whole screen (no box around it); no INSA", s);
ok(s.footCols === 3 && s.year === String(new Date().getFullYear()), "footer: about, Product, Documentation, Account columns, this year's copyright", s);
await ev(`window.scrollTo(0, 800)`); await sleep(500);
ok(await ev(`document.getElementById('topbar').classList.contains('solid') && getComputedStyle(document.getElementById('topbar')).position === 'fixed'`), "the menu stays at the top and turns to frosted glass when scrolling");
await ev(`window.scrollTo(0, 0)`); await sleep(300);
for (const path of ["/users/sign_in", "/signup"]) {
  await go(SITE + path, 2500);
  const b = await ev(`(() => { const a = document.querySelector('a.t-back'); if (!a) return null; const r = a.getBoundingClientRect(); return { href: a.getAttribute('href'), text: a.textContent.trim(), top: r.top, left: r.left }; })()`);
  ok(b?.href === "/" && /Back to home/.test(b.text) && b.top < 60 && b.left < 60, `${path}: a Back to home button, top left`, b);
}
await ev(`document.querySelector('a.t-back').click()`); await sleep(2500);
ok(await ev(`location.pathname === '/' && !!document.querySelector('.frame')`), "Back to home opens the landing page");
await go(SITE + "/");
await shot("desktop");
await ev(`document.querySelectorAll('.reveal').forEach((e) => e.classList.add('seen'))`); await sleep(800);
await ev(`window.scrollTo(0, document.body.scrollHeight)`); await sleep(600); await shot("footer"); await ev(`window.scrollTo(0, 0)`); await sleep(300);
await shot("full", true);
await size(390, 844, true); await go(SITE + "/");
const m = await ev(`({ w: document.documentElement.scrollWidth, vw: innerWidth })`);
ok(m.w <= m.vw, `phone: no sideways scrolling (${m.w} of ${m.vw}px)`, m);
await shot("phone");
await size(1440, 900, false);

// signed in
await go(SITE + "/users/sign_in", 2500);
await ev(`(() => { const f = document.querySelector('form'); f.querySelector('[name="user[kb_username]"]').value = ${JSON.stringify(email)}; f.querySelector('[name="user[password]"]').value = ${JSON.stringify(password)}; f.submit(); })()`);
await sleep(8000);
ok(/\/team\?page=overview/.test(await ev(`location.pathname + location.search`)), "signing in still lands on the Overview");
await go(SITE + "/", 5000);
ok(/\/team/.test(await ev(`location.pathname`)), "signed in: / opens the workspace, not the landing page", await ev(`location.href`));
const help = await ev(`(() => { const a = document.querySelector('a.bb-help'); return a && { href: a.getAttribute('href'), target: a.getAttribute('target') }; })()`);
ok(help?.href === "/docs" && !help.target, "Help & documentation opens the docs in the same tab", help);
await ev(`document.querySelector('a.bb-help').click()`); await sleep(2500);
ok(await ev(`location.pathname`) === "/docs", "clicking it switches to the docs");
await go(SITE + "/welcome");
ok(await ev(`[...document.querySelectorAll('a')].some((a) => a.offsetParent && /Open my workspace/.test(a.textContent)) && document.documentElement.dataset.signedIn === 'true'`), "signed in: /welcome offers Open my workspace");

ok(!errors.length, "no browser errors", errors);
ws.close(); edge.kill(); await sleep(500); try { rmSync(profile, { recursive: true, force: true }); } catch { /* */ }
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
