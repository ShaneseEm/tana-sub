/**
 * Refuses to start a production server (NODE_ENV=production) with test switches or development secrets.
 * Returns the problems found; index.ts stops when there are any.
 */
export function productionProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== "production") return [];
  const p: string[] = [];
  if (env.DEV_SHOW_OTP === "true") p.push("DEV_SHOW_OTP must not be set (it shows sign-in codes on screen and creates demo staff)");
  if (env.ALLOW_TEST_CLOCK === "true") p.push("ALLOW_TEST_CLOCK must not be set (it lets anyone on the server move Kill Bill's clock)");
  if (env.ALLOW_INSECURE_WEBHOOKS === "true") p.push("ALLOW_INSECURE_WEBHOOKS must not be set (webhooks must be https to public addresses)");
  if (!env.DATA_KEY) p.push("DATA_KEY is required (openssl rand -base64 32)");
  else if (Buffer.from(env.DATA_KEY, "base64").length !== 32) p.push("DATA_KEY must be 32 random bytes written in base64 (openssl rand -base64 32), not another length or hex");
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD === "password" || env.ADMIN_PASSWORD.length < 12) p.push("ADMIN_PASSWORD must be set, at least 12 characters, not 'password'");
  if (!env.KB_EVENT_SECRET || env.KB_EVENT_SECRET === "dev-event-secret") p.push("KB_EVENT_SECRET must be set to a random value");
  if (!env.SANDBOX_PROVIDER_SECRET || env.SANDBOX_PROVIDER_SECRET === "sandbox-provider-secret") p.push("SANDBOX_PROVIDER_SECRET must be set to a random value");
  if (!env.KAUI_GATEWAY_SECRET || env.KAUI_GATEWAY_SECRET === "dev-kaui-gateway-secret" || env.KAUI_GATEWAY_SECRET.length < 24) p.push("KAUI_GATEWAY_SECRET must be set to a random value of 24+ characters (the same value in the Kaui container)");
  if (!(env.KAUI_PUBLIC_URL ?? "").startsWith("https://")) p.push("KAUI_PUBLIC_URL must be the public https address of the admin console (Kaui)");
  if (!(env.KAUI_TEAMS_PUBLIC_URL ?? "").startsWith("https://")) p.push("KAUI_TEAMS_PUBLIC_URL must be the public https address of the product teams' Kaui site");
  if (!(env.PUBLIC_URL ?? "").startsWith("https://")) p.push("PUBLIC_URL must be the public https address, e.g. https://billing.insa.gov.et");
  // Kill Bill's admin (also the root sign-in to Kaui) and the platform database must not use the development passwords.
  if (!env.KB_ADMIN_PASSWORD || env.KB_ADMIN_PASSWORD === "password" || env.KB_ADMIN_PASSWORD.length < 16) p.push("KB_ADMIN_PASSWORD must be set, at least 16 characters, not 'password' (Kill Bill's admin, also the root sign-in to Kaui)");
  const dbPass = dbPassword(env.DATABASE_URL);
  if (!dbPass || dbPass === "platform" || dbPass.length < 16) p.push("DATABASE_URL must use a database password of 16+ characters, not the development 'platform' (set PLATFORM_DB_PASSWORD in .env)");
  return p;
}

/** The password inside a postgres://user:password@host/db address ("" when there is none). */
function dbPassword(url?: string) {
  try { return url ? decodeURIComponent(new URL(url).password) : ""; } catch { return ""; }
}

/**
 * Production only: Kill Bill must not run in test mode (its test clock lets anyone with Kill Bill access move billing
 * time). Reading the clock works in both modes, so the check asks Kill Bill to move it by ZERO days (changes nothing):
 * in test mode that succeeds (200); otherwise Kill Bill refuses ("has not been configured to update the time").
 * It needs one product's tenant. With no product yet (a brand-new server) it returns null and is run again when the
 * first product is created (index.ts). Returns a problem text, or null.
 */
export async function killBillTestModeProblem(kbUrl: string, user: string, password: string, tenant?: { key: string; secret: string },
                                              env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (env.NODE_ENV !== "production") return null;
  const base = kbUrl.replace(/\/$/, "") + "/1.0/kb";
  const auth = { Authorization: "Basic " + Buffer.from(`${user}:${password}`).toString("base64") };
  let login: number;
  try { login = (await fetch(base + "/security/permissions", { headers: auth, signal: AbortSignal.timeout(10_000) })).status; }
  catch { return "Kill Bill is not reachable at " + kbUrl + " (start it first; the gateway checks its settings before starting)"; }
  if (login === 401) return "Kill Bill refused KB_ADMIN_USER / KB_ADMIN_PASSWORD (the same KB_ADMIN_PASSWORD must be given to Kill Bill and the gateway)";
  if (login !== 200) return "Kill Bill is not ready (HTTP " + login + " on /security/permissions)";
  if (!tenant) return null;
  const r = await fetch(base + "/test/clock?days=0", { method: "PUT", signal: AbortSignal.timeout(10_000),
    headers: { ...auth, "X-Killbill-ApiKey": tenant.key, "X-Killbill-ApiSecret": tenant.secret, "X-Killbill-CreatedBy": "production-check" } }).then((x) => x.status).catch(() => 0);
  return r === 200 ? "Kill Bill runs in TEST MODE (its clock can be moved): set KB_TEST_MODE=false in .env and recreate Kill Bill" : null;
}
