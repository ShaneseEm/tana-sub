// Usage: npm run issue-key -- <integrator> <project> [sandbox|live]
// Prints the key ONCE; only its hash is stored (INT-2), in the platform database (DATABASE_URL). A running gateway
// picks the new key up by itself. Teams get their keys in Kaui (My apps); this is for INSA's own scripts.
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { generateKey, KeyStore } from "./keys";

const [integrator, project, env = "sandbox"] = process.argv.slice(2);
if (!integrator || !project || (env !== "sandbox" && env !== "live")) {
  console.error("usage: issue-key <integrator> <project> [sandbox|live]");
  process.exit(1);
}
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:platform@127.0.0.1:5433/platform" });
  const store = new KeyStore(pool);
  await store.init();
  const { full, prefix, hash } = generateKey(env as "sandbox" | "live");
  await store.add({
    id: randomUUID(), prefix, hash, integrator, projects: [project], env: env as "sandbox" | "live", createdAt: new Date().toISOString(),
    scopes: ["plans:read", "customers:write", "subscriptions:read", "subscriptions:write", "entitlements:read", "invoices:read", "events:read"],
  });
  await pool.end();
  console.log(`API key (shown once): ${full}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
