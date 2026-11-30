// Helper for scripts/team-status-test.mjs: one TeamStatus.notify() round with a FAKE mailer (prints what would be sent).
// Run from gateway/:  npx tsx test/team-status-notify.ts
import { Pool } from "pg";
import { TeamStatus } from "../src/team-status";
import { TeamContacts } from "../src/team-contacts";

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL ?? "postgres://postgres:platform@127.0.0.1:5433/platform" });
  const mails: { to: string; subject: string; text: string; headers: Record<string, string> }[] = [];
  const projects = Object.fromEntries((await pool.query(`SELECT id, cfg FROM product_configs`).catch(() => ({ rows: [] as any[] }))).rows.map((r) => [r.id, r.cfg]));
  const contacts = new TeamContacts(pool, "http://127.0.0.1:8000", "http://127.0.0.1:9091", async (to, subject, text, headers) => { mails.push({ to, subject, text, headers }); });
  // TEAM_TEST_PROBLEMS=killbill,... pretends those health alerts are open (for the outage emails).
  const problems = (process.env.TEAM_TEST_PROBLEMS ?? "").split(",").filter(Boolean);
  const ts = new TeamStatus(pool, projects, async () => problems, { warn: console.error }, contacts);
  const state = await ts.notify("team_notices_test"); // own state: the running gateway's watchdog keeps its own
  await pool.end();
  console.log(JSON.stringify({ mails, open: state.open, incidents: state.incidents }));
}
void main();
