import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { base32Decode, base32Encode, checkPassword, hashPassword, passwordProblem, totpAt, verifyTotp, can } from "../src/staff";
import { buildOverdueXml, DEFAULT_POLICY, validatePolicy } from "../src/grace";
import { parseAmount } from "../src/payments";
import { TEAM_PERMISSIONS } from "../src/kaui";
import { productionProblems } from "../src/production";

test("TOTP matches the RFC 6238 SHA-1 test vectors", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(totpAt(secret, Math.floor(59 / 30)), "287082");          // 94287082
  assert.equal(totpAt(secret, Math.floor(1111111109 / 30)), "081804");  // 07081804
  assert.equal(totpAt(secret, Math.floor(1234567890 / 30)), "005924");  // 89005924
  assert.equal(base32Decode(secret).toString(), "12345678901234567890");
});

test("TOTP accepts one step of clock drift and nothing more", () => {
  const secret = base32Encode(Buffer.from("abcdefghijklmnopqrst"));
  const now = 1_800_000_000_000, step = Math.floor(now / 30_000);
  assert.equal(verifyTotp(secret, totpAt(secret, step), now), step);
  assert.equal(verifyTotp(secret, totpAt(secret, step - 1), now), step - 1);
  assert.equal(verifyTotp(secret, totpAt(secret, step + 1), now), step + 1);
  assert.equal(verifyTotp(secret, totpAt(secret, step - 2), now), null);
  assert.equal(verifyTotp(secret, "12345", now), null);
});

test("passwords are hashed with a salt and checked", () => {
  const h = hashPassword("correct horse 42");
  assert.notEqual(h, hashPassword("correct horse 42"), "salted");
  assert.ok(checkPassword("correct horse 42", h));
  assert.ok(!checkPassword("correct horse 43", h));
  assert.ok(passwordProblem("short1"));
  assert.ok(passwordProblem("onlylettersherexx"));
  assert.equal(passwordProblem("letters and 123 ok"), null);
});

test("roles are least-privilege", () => {
  assert.ok(can("super_admin", "users.manage"));
  assert.ok(can("finance", "finance") && can("finance", "approve") && !can("finance", "keys.manage"));
  assert.ok(can("support", "support") && !can("support", "finance") && !can("support", "approve"));
  assert.ok(can("auditor", "audit") && !can("auditor", "plans.manage") && !can("auditor", "approve"));
});

test("grace policy: stages must be in order; XML lists the most severe stage first", () => {
  const xml = buildOverdueXml(DEFAULT_POLICY);
  const order = [...xml.matchAll(/<state name="(\w+)">/g)].map((m) => m[1]);
  assert.deepEqual(order, ["CANCELLED", "SUSPENDED", "LIMITED", "GRACE"]);
  assert.match(xml, /<state name="SUSPENDED">[\s\S]*?<number>14<\/number>[\s\S]*?<disableEntitlementAndChangesBlocked>true/);
  const noLimited = validatePolicy({ ...DEFAULT_POLICY, stages: { ...DEFAULT_POLICY.stages, LIMITED: { enabled: false, day: 0, notifyIntegrator: true } } });
  assert.ok(!buildOverdueXml(noLimited).includes('"LIMITED"'));
  assert.throws(() => validatePolicy({ ...DEFAULT_POLICY, stages: { ...DEFAULT_POLICY.stages, SUSPENDED: { enabled: true, day: 5, notifyIntegrator: true } } }), /later than/);
  assert.throws(() => validatePolicy({ stages: {} }), /at least one/);
});

test("amounts are parsed without floating point", () => {
  assert.equal(parseAmount("1,500.50"), 150050n);
  assert.equal(parseAmount("0.1"), 10n);
  assert.equal(parseAmount("100"), 10000n);
  assert.throws(() => parseAmount("1.234"));
  assert.throws(() => parseAmount("abc"));
});

test("product teams in Kaui: their own customers and money, never product settings", () => {
  assert.ok(!TEAM_PERMISSIONS.includes("account:create"), "buyers come from the product website, not Kaui");
  for (const p of ["account:update", "entitlement:cancel", "invoice:item_adjust", "payment:refund", "payment_method:create", "usage:record"])
    assert.ok(TEAM_PERMISSIONS.includes(p), p);
  for (const p of TEAM_PERMISSIONS) assert.ok(!/^(catalog|overdue|tenant|tenant_kvs|user|admin):/.test(p) && !p.includes("*"), p);
});

test("production refuses test switches and development secrets", () => {
  assert.deepEqual(productionProblems({ NODE_ENV: "development", DEV_SHOW_OTP: "true" }), []);
  const bad = productionProblems({ NODE_ENV: "production", DEV_SHOW_OTP: "true", ALLOW_INSECURE_WEBHOOKS: "true", ADMIN_PASSWORD: "password", PUBLIC_URL: "http://x" });
  for (const word of ["DEV_SHOW_OTP", "ALLOW_INSECURE_WEBHOOKS", "DATA_KEY", "ADMIN_PASSWORD", "KB_EVENT_SECRET", "SANDBOX_PROVIDER_SECRET", "PUBLIC_URL", "KAUI_GATEWAY_SECRET", "KAUI_PUBLIC_URL", "KAUI_TEAMS_PUBLIC_URL", "KB_ADMIN_PASSWORD", "DATABASE_URL"])
    assert.ok(bad.some((m) => m.startsWith(word)), word);
  assert.deepEqual(productionProblems({ NODE_ENV: "production", DATA_KEY: Buffer.alloc(32, 7).toString("base64"), ADMIN_PASSWORD: "a-long-admin-pass", KB_EVENT_SECRET: "r1", SANDBOX_PROVIDER_SECRET: "r2",
    PUBLIC_URL: "https://billing.insa.gov.et", SMTP_URL: "smtp://mail", KAUI_GATEWAY_SECRET: "a-random-secret-of-24-chars+", KAUI_PUBLIC_URL: "https://admin.billing.insa.gov.et", KAUI_TEAMS_PUBLIC_URL: "https://teams.billing.insa.gov.et",
    KB_ADMIN_PASSWORD: "a-long-kill-bill-admin-pw", DATABASE_URL: "postgres://postgres:a-long-db-password-123@platform-db:5432/platform" }), []);
  // a DATA_KEY of the wrong length (e.g. hex) is refused at start, not at the first encryption
  assert.ok(productionProblems({ NODE_ENV: "production", DATA_KEY: "ab".repeat(24) }).some((m) => m.startsWith("DATA_KEY must be 32")));
  // the development database password and Kill Bill's default admin password are refused
  const dev = productionProblems({ NODE_ENV: "production", KB_ADMIN_PASSWORD: "password", DATABASE_URL: "postgres://postgres:platform@platform-db:5432/platform" });
  assert.ok(dev.some((m) => m.startsWith("KB_ADMIN_PASSWORD")) && dev.some((m) => m.startsWith("DATABASE_URL")));
});

test("production refuses a Kill Bill in test mode (its clock can be moved) and a wrong Kill Bill admin password", async () => {
  const { createServer } = await import("node:http");
  const { killBillTestModeProblem } = await import("../src/production");
  // A fake Kill Bill: admin/good-password signs in; moving the clock by 0 days works only in test mode, as in Kill Bill.
  let testMode = true;
  const srv = createServer((req, res) => {
    const ok = req.headers.authorization === "Basic " + Buffer.from("admin:good-password").toString("base64");
    if (req.url === "/1.0/kb/security/permissions") res.statusCode = ok ? 200 : 401;
    else if (req.url === "/1.0/kb/test/clock?days=0" && req.method === "PUT") res.statusCode = !req.headers["x-killbill-apikey"] ? 401 : testMode ? 200 : 500;
    else res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  const prod = { NODE_ENV: "production" }, tenant = { key: "t", secret: "s" };
  try {
    assert.match(String(await killBillTestModeProblem(url, "admin", "good-password", tenant, prod)), /TEST MODE/);
    assert.equal(await killBillTestModeProblem(url, "admin", "good-password", undefined, prod), null, "no product yet: checked after the first one");
    testMode = false;
    assert.equal(await killBillTestModeProblem(url, "admin", "good-password", tenant, prod), null);
    assert.match(String(await killBillTestModeProblem(url, "admin", "password", tenant, prod)), /refused KB_ADMIN/);
    assert.match(String(await killBillTestModeProblem("http://127.0.0.1:1", "admin", "x", tenant, prod)), /not reachable/);
    assert.equal(await killBillTestModeProblem(url, "admin", "password", tenant, { NODE_ENV: "development" }), null);
  } finally { srv.close(); }
});

test("health alerts: none after one failure, one after two in a row, closed with an 'OK again' email when fine", async () => {
  const { HealthService } = await import("../src/health");
  const events: string[] = [];
  let level: "ok" | "fail" = "ok";
  class Fake extends HealthService {
    state: any = { fails: {}, alerted: [] };
    async runChecks() { return [{ name: "killbill", label: "Kill Bill", level, detail: level === "ok" ? "answers" : "not reachable" }] as any; }
    protected async loadState() { return JSON.parse(JSON.stringify(this.state)); }
    protected async saveState(st: any) { this.state = st; }
    protected async alert(kind: string) { events.push("alert " + kind); }
    protected async email(subject: string) { events.push("email " + subject); }
  }
  const h = new Fake({ resolveAlert: async (k: string) => { events.push("resolve " + k); } } as any);
  await h.tick();                       // ok
  level = "fail"; await h.tick();       // 1st failure: nothing yet (could be a blip)
  assert.deepEqual(events, []);
  await h.tick();                       // 2nd failure in a row: alert
  await h.tick();                       // still failing: no second alert
  assert.deepEqual(events, ["alert system_killbill"]);
  level = "ok"; await h.tick();         // fine again: alert closed, "OK again" email
  assert.deepEqual(events, ["alert system_killbill", "resolve system_killbill", "email OK again: Kill Bill"]);
  level = "fail"; await h.tick(); level = "ok"; await h.tick();   // a single blip later: still nothing
  assert.equal(events.length, 3);
  assert.equal(HealthService.ready([{ name: "killbill", level: "fail" } as any]), false);
  assert.equal(HealthService.ready([{ name: "backup", level: "fail" } as any, { name: "database", level: "ok" } as any]), true, "a late backup does not make the service 'down'");
});
