// Monitoring end to end (gateway health.ts), against the running gateway (GW_URL, default http://127.0.0.1:8000):
// /health/ready for INSA's monitor, the Health page data, backup reporting, and a real alert round trip:
// a failing part -> alert after two rounds in a row (in Kaui > INSA > Tasks) -> closed when it works again.
// Takes about 5 minutes (the watchdog checks once a minute).     node scripts/health-test.mjs
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 300))); if (!c) failed++; };
const get = async (path, headers = {}) => { const r = await fetch(GW + path, { headers }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
const sql = (q) => execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8", cwd: join(here, "..") }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [staff] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const auth = { Authorization: "Bearer " + staff };

// ---- for INSA's monitoring tool ----
const ready = await get("/health/ready");
ok(ready.status === 200 && ready.data.ok === true, "/health/ready answers 200 while the critical parts work", ready.data);
ok(Object.values(ready.data.checks ?? {}).every((v) => typeof v === "string"), "without HEALTH_TOKEN it says only the level of each part, no details");
for (const n of ["database", "killbill", "kaui_admin", "kaui_teams"]) ok(ready.data.checks?.[n] === "ok", `critical part works: ${n}`, ready.data.checks?.[n]);

// ---- the Health page (Kaui > INSA > Operations > Health) ----
const page = await get("/admin/api/ops/health", auth);
const names = (page.data.checks ?? []).map((c) => c.name);
ok(page.status === 200 && ["database", "killbill", "kaui_admin", "kaui_teams", "webhooks", "payments", "kaui_sync", "backup", "restore_test", "disk"].every((n) => names.includes(n)),
  "the Health page lists all 10 parts", names);
ok((await get("/admin/api/ops/health")).status === 401, "the Health page needs an INSA sign-in");

// ---- backups report in ----
console.log("running a backup (about 15 s)...");
execFileSync("bash", [join(here, "backup.sh")], { cwd: join(here, ".."), stdio: "ignore" });
const afterBackup = (await get("/admin/api/ops/health", auth)).data.checks;
const b = afterBackup.find((c) => c.name === "backup"), disk = afterBackup.find((c) => c.name === "disk");
ok(b?.level === "ok" && /min ago/.test(b.detail), "after the nightly backup the Health page shows it", b);
ok(disk && disk.level !== "off" && /% free/.test(disk.detail), "the backup also reports free disk space", disk);

// ---- a real alert round trip, through the watchdog (one round a minute) ----
// Simulate the Kaui team set-up failing (as when a Kaui upgrade changes its forms).
sql(`UPDATE alerts SET resolved_at = now() WHERE kind = 'system_kaui_sync' AND resolved_at IS NULL`);
const beat = (okv, err) => sql(`INSERT INTO ops_heartbeats (name, at, ok, detail) VALUES ('kaui_sync', now(), ${okv}, '{"error":"${err}"}') ON CONFLICT (name) DO UPDATE SET at = now(), ok = EXCLUDED.ok, detail = EXCLUDED.detail`);
beat(false, "health-test: simulated Kaui form change");
const fail1 = (await get("/admin/api/ops/health", auth)).data.checks.find((c) => c.name === "kaui_sync");
ok(fail1?.level === "fail" && /simulated/.test(fail1.detail), "a failed team set-up shows as NOT WORKING at once", fail1);
const openAlert = () => Number(sql(`SELECT count(*) FROM alerts WHERE kind = 'system_kaui_sync' AND resolved_at IS NULL AND project_id IS NULL`));
console.log("waiting for the watchdog (alert after 2 rounds in a row, up to 3 min)...");
let t = Date.now();
while (openAlert() === 0 && Date.now() - t < 200_000) { beat(false, "health-test: simulated Kaui form change"); await sleep(5000); }
ok(openAlert() === 1, `the watchdog raised ONE alert after two failed rounds (${Math.round((Date.now() - t) / 1000)} s)`);
const tasks = await get("/admin/api/ops/tasks?project=erga", auth);
ok(JSON.stringify(tasks.data).includes("Team sign-ins in Kaui"), "the alert shows in Kaui > INSA > Tasks (for any product)");
ok(((await get("/admin/api/ops/health", auth)).data.alerts ?? []).some((a) => a.kind === "system_kaui_sync"), "and at the top of the Health page");

beat(true, "");
console.log("fixed: waiting for the watchdog to close the alert (up to 2 min)...");
t = Date.now();
while (openAlert() === 1 && Date.now() - t < 150_000) await sleep(5000);
ok(openAlert() === 0, `when it works again the alert closes by itself (${Math.round((Date.now() - t) / 1000)} s)`);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
