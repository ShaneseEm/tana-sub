// Admin helper for the test scripts (development only). Staff sign-in needs 2FA and some actions need a second
// person, so scripts use two QA super admins, created in the local database on first use. Their authenticator
// secrets are kept in scripts/.qa-staff.json (never use this outside a development machine).
//
//   node scripts/admin-cli.mjs tokens                        -> prints "TOKEN1 TOKEN2"
//   node scripts/admin-cli.mjs key <project> <integrator>    -> issues a sandbox key at once, prints it
// Env: GW_URL (default http://127.0.0.1:8000), TOK for key (from "tokens").
import { createHmac, randomBytes, scryptSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const FILE = join(dirname(fileURLToPath(import.meta.url)), ".qa-staff.json");
const PW = "Qa-script-password-1";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b32 = (s) => { let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
const totpAt = (secret, step) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", b32(secret)).update(msg).digest(); const o = h[h.length - 1] & 15;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, "0");
};
const sql = (q) => execFileSync("docker", ["exec", "-i", "subscription-platform-db-1", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (path, body, token) => {
  for (let i = 0; ; i++) {
    const r = await fetch(GW + path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body ?? {}) });
    // Sign-in is limited (10 a minute): wait as told, then try again.
    if (r.status === 429 && i < 3) { await sleep((Number(r.headers.get("retry-after")) || 20) * 1000 + 500); continue; }
    return { status: r.status, data: await r.json().catch(() => ({})) };
  }
};
/** A session from an earlier run that still works is used again (no new sign-in). */
const stillValid = async (token) => !!token && (await fetch(GW + "/admin/api/me", { headers: { Authorization: "Bearer " + token } }).catch(() => ({ ok: false }))).ok;

async function login(name, state) {
  if (state[name]?.token && await stillValid(state[name].token)) return state[name].token;
  if (!state[name]) {
    // Fresh user: insert with a known password; the real sign-in enrols 2FA and gives us the secret.
    sql(`DELETE FROM staff_users WHERE username = '${name}'`);
    const salt = randomBytes(16);
    const hash = `scrypt$16384$8$1$${salt.toString("base64")}$${scryptSync(PW, salt, 32, { N: 16384, r: 8, p: 1 }).toString("base64")}`;
    sql(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ('${name}', 'QA script', 'super_admin', '${hash}')`);
    const e = await post("/admin/api/login", { username: name, password: PW });
    if (e.data.step !== "enroll") throw new Error("enrolment failed: " + JSON.stringify(e.data));
    state[name] = { secret: e.data.secret, lastStep: 0 };
  }
  // A code works once: wait for a time step this user has not used yet.
  let step = Math.floor(Date.now() / 30000);
  while (step <= state[name].lastStep) { await sleep(1000); step = Math.floor(Date.now() / 30000); }
  const r = await post("/admin/api/login", { username: name, password: PW, code: totpAt(state[name].secret, step) });
  state[name].lastStep = step;
  if (r.data.token) state[name].token = r.data.token;
  if (!r.data.token) {
    if (r.status === 401 || r.data.step === "enroll") { delete state[name]; return login(name, state); } // DB was reset: start over
    throw new Error("sign-in failed: " + JSON.stringify(r.data));
  }
  return r.data.token;
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "tokens") {
  const state = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  const t1 = await login("qa-script-1", state);
  const t2 = await login("qa-script-2", state);
  writeFileSync(FILE, JSON.stringify(state, null, 2));
  console.log(t1 + " " + t2);
} else if (cmd === "key") {
  const q = "?project=" + encodeURIComponent(a);
  const r = await post("/admin/api/keys" + q, { integrator: b, env: "sandbox", reason: "test script key" }, process.env.TOK);
  if (!r.data.key) throw new Error("key request failed: " + JSON.stringify(r.data));
  console.log(r.data.key);
} else {
  console.error("usage: tokens | key <project> <integrator>");
  process.exit(2);
}
