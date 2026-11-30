// Checks a production .env BEFORE `docker compose up`: every value filled in, no development defaults, strong and
// different passwords, https addresses, Kill Bill test mode off. Never prints a secret, only the setting's name.
//   node scripts/check-env.mjs .env
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? ".env";
let text;
try { text = readFileSync(file, "utf8"); } catch { console.error(`Cannot read ${file}. Copy .env.production.example to .env first.`); process.exit(2); }
const env = {};
for (const line of text.split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m && !line.trim().startsWith("#")) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
}
const problems = [];
const need = (k, why) => { if (!env[k]) problems.push(`${k} is empty: ${why}`); return !!env[k]; };
const DEV = ["password", "killbill", "platform", "dev-event-secret", "sandbox-provider-secret", "dev-kaui-gateway-secret", "insa-secret", "changeme", "secret"];

const passwords = ["KB_ADMIN_PASSWORD", "KB_DB_PASSWORD", "PLATFORM_DB_PASSWORD", "ADMIN_PASSWORD"];
const secrets = ["DATA_KEY", "KB_EVENT_SECRET", "SANDBOX_PROVIDER_SECRET", "KAUI_GATEWAY_SECRET"];
for (const k of passwords) if (need(k, "set a password of 16+ characters")) {
  if (DEV.includes(env[k].toLowerCase())) problems.push(`${k} is a development default`);
  else if (env[k].length < 16) problems.push(`${k} is too short (${env[k].length} characters, need 16+)`);
  if (/[@:/?#\s]/.test(env[k]) && k === "PLATFORM_DB_PASSWORD") problems.push(`${k} must not contain @ : / ? # or spaces (it goes inside the database address)`);
}
for (const k of secrets) if (need(k, "make one with: openssl rand -base64 32")) {
  if (DEV.includes(env[k].toLowerCase())) problems.push(`${k} is a development default`);
  else if (env[k].length < 24) problems.push(`${k} is too short (need a random value of 24+ characters)`);
}
if (need("KAUI_SECRET_KEY_BASE", "make one with: openssl rand -hex 64 (keep it across updates, or everyone is signed out)") && (env.KAUI_SECRET_KEY_BASE.length < 64 || /development-only/.test(env.KAUI_SECRET_KEY_BASE)))
  problems.push("KAUI_SECRET_KEY_BASE must be a random value of 64+ characters (openssl rand -hex 64), not the development one");
if (env.DATA_KEY && Buffer.from(env.DATA_KEY, "base64").length !== 32) problems.push("DATA_KEY must be exactly 32 random bytes in base64: make it with  openssl rand -base64 32");
const all = [...passwords, ...secrets].filter((k) => env[k]);
for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++)
  if (env[all[i]] === env[all[j]]) problems.push(`${all[i]} and ${all[j]} are the same: use a different value for each`);
for (const k of ["PUBLIC_URL", "KAUI_PUBLIC_URL", "KAUI_TEAMS_PUBLIC_URL"]) if (need(k, "the public https address")) {
  if (!env[k].startsWith("https://")) problems.push(`${k} must start with https://`);
}
if (new Set(["PUBLIC_URL", "KAUI_PUBLIC_URL", "KAUI_TEAMS_PUBLIC_URL"].map((k) => env[k])).size < 3) problems.push("PUBLIC_URL, KAUI_PUBLIC_URL and KAUI_TEAMS_PUBLIC_URL must be three different addresses");
if ((env.KB_TEST_MODE ?? "").toLowerCase() !== "false") problems.push("KB_TEST_MODE must be false in production");
for (const k of ["DEV_SHOW_OTP", "ALLOW_INSECURE_WEBHOOKS", "ALLOW_TEST_CLOCK"]) if ((env[k] ?? "").toLowerCase() === "true") problems.push(`${k} must not be set on a real server`);
if (!env.SMTP_URL || !env.ALERT_EMAIL_TO) problems.push("SMTP_URL and ALERT_EMAIL_TO are needed: without them nobody is emailed when something breaks (alerts would only show in Kaui)");
if (!env.HEALTH_TOKEN || env.HEALTH_TOKEN.length < 24) problems.push("HEALTH_TOKEN is empty or short: INSA's monitoring tool uses it on /health/ready (openssl rand -hex 24)");
if (env.SMTP_URL && !env.ALERT_EMAIL_TO) problems.push("SMTP_URL is set but ALERT_EMAIL_TO is empty: who gets the staff alerts?");
if (!env.BACKUP_DIR) problems.push("BACKUP_DIR is empty: where do the daily backups go?");

if (problems.length) {
  console.log(`${file}: ${problems.length} problem(s)\n` + problems.map((p) => "  - " + p).join("\n"));
  process.exit(1);
}
console.log(`${file}: OK (${Object.keys(env).length} settings, no development defaults)`);
