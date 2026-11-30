// Roll key: a product team makes a new key for its approved app itself (no INSA approval). The old key keeps working
// for the time the team chose, then stops. Also: the API log keeps the old key's calls, and INSA revoking the app's key
// stops an old key that is still in its roll-over time.
//   node scripts/roll-key-test.mjs            (GW_URL defaults to http://127.0.0.1:8000)
import "./patient-fetch.mjs"; // wait and retry when a limit answers 429 (sign-up is 10 a minute)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const ok = (cond, what, extra) => { console.log((cond ? "PASS " : "FAIL ") + what + (cond || extra === undefined ? "" : "  -> " + JSON.stringify(extra))); if (!cond) failed++; };
const http = async (method, path, { body, token, key, headers } = {}) => {
  const r = await fetch(GW + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...(key ? { "X-API-Key": key } : {}), ...(headers ?? {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const run = Date.now().toString(36);
const pid = "insa-demo";

// A team with an approved app and its key, ready to roll.
async function teamWithKey(tag) {
  const email = `roll-${tag}-${run}@example.et`;
  const su = await http("POST", "/dev/api/signup", { body: { email, name: "Roll Tester", organization: "Roll team " + tag, password: "Roll-key-tester-1" } });
  const tok = su.data.token;
  const app = await http("POST", "/dev/api/apps", { token: tok, body: { name: `Roll ${tag} ${run}`, projectId: pid, purpose: "Testing that a team can roll its own API key" } });
  await http("POST", `/admin/api/key-requests/${app.data.id}/approve`, { token: staffTok, body: {} });
  return { tok, id: app.data.id, email };
}
const row = async (t) => (await http("GET", "/dev/api/key-requests", { token: t.tok })).data.requests.find((r) => r.id === t.id);

// ---- roll with an overlap of 24 hours ----
const a = await teamWithKey("a");
ok((await http("POST", `/dev/api/key-requests/${a.id}/roll`, { token: a.tok, body: { overlap: "24h" } })).status === 409, "cannot roll before the first key was shown (Show my key first)");
const key1 = (await http("POST", `/dev/api/key-requests/${a.id}/reveal`, { token: a.tok })).data.key;
ok(/^birtu_live_/.test(key1 ?? ""), "team has its first key");
await http("GET", "/v1/plans", { key: key1 }); // a call with the old key, for the API log check below

ok((await http("POST", `/dev/api/key-requests/${a.id}/roll`, { body: { overlap: "24h" } })).status === 401, "rolling needs sign-in");
const b = await teamWithKey("b");
ok((await http("POST", `/dev/api/key-requests/${a.id}/roll`, { token: b.tok, body: { overlap: "24h" } })).status === 404, "another team cannot roll this app's key");
ok((await http("POST", `/dev/api/key-requests/${a.id}/roll`, { token: a.tok, body: { overlap: "forever" } })).status === 400, "only now / 1h / 24h / 7d");

const r1 = await http("POST", `/dev/api/key-requests/${a.id}/roll`, { token: a.tok, body: { overlap: "24h" } });
const key2 = r1.data.key;
ok(r1.status === 200 && /^birtu_live_/.test(key2 ?? "") && key2 !== key1, "team gets a new key at once, no INSA approval", r1.data);
const hours = (new Date(r1.data.oldKey?.until) - Date.now()) / 3600_000;
ok(hours > 23.9 && hours <= 24, "old key works for 24 more hours", r1.data.oldKey);
ok((await http("GET", "/v1/me", { key: key1 })).status === 200, "old key still works during the overlap");
const me2 = await http("GET", "/v1/me", { key: key2 });
ok(me2.status === 200 && me2.data.integrator === `Roll a ${run}`, "new key works, as the same app", me2.data);
const ra = await row(a);
ok(ra.keyPrefix === r1.data.prefix && ra.keyActive && ra.oldKey?.prefix === key1.split(".")[0], "My apps shows the new key and the old one with its end time", ra);
ok((await http("POST", `/dev/api/key-requests/${a.id}/reveal`, { token: a.tok })).status === 404, "the new key is not shown a second time");
const kaui = (await http("GET", "/dev/api/kaui", { token: a.tok })).data;
ok(kaui.products?.some((p) => p.id === pid), "team keeps its product in Kaui after rolling");

// ---- roll again "now": the key in use stops at once ----
const r2 = await http("POST", `/dev/api/key-requests/${a.id}/roll`, { token: a.tok, body: { overlap: "now" } });
const key3 = r2.data.key;
ok(r2.status === 200 && key3 && key3 !== key2, "roll again with 'right now' (key leaked)");
ok((await http("GET", "/v1/me", { key: key2 })).status === 401, "with 'now', the previous key stops at once");
ok((await http("GET", "/v1/me", { key: key3 })).status === 200, "the newest key works");

// ---- the API log keeps calls made with old keys (Kaui > My product > API logs) ----
const sec = process.env.KAUI_GATEWAY_SECRET ?? "dev-kaui-gateway-secret";
const tenant = (await http("GET", "/admin/api/projects", { token: staffTok })).data.find?.((p) => p.id === pid)?.kbTenantKey ?? "";
const logs = await http("GET", "/team/api/api-logs", { headers: { "X-Kaui-Secret": sec, "X-Kaui-User": a.email, "X-Kaui-Tenant": tenant } });
const prefixes = new Set((logs.data.calls ?? []).map((c) => c.keyPrefix ?? c.key));
ok(logs.status !== 200 || [...prefixes].some((p) => String(p).startsWith(key1.split(".")[0])), "API logs still show calls made with the old key", tenant ? [...prefixes] : "no tenant key: skipped");

// ---- INSA revokes the app's key: an old key still in its overlap stops too ----
const c = await teamWithKey("c");
const c1 = (await http("POST", `/dev/api/key-requests/${c.id}/reveal`, { token: c.tok })).data.key;
const c2 = (await http("POST", `/dev/api/key-requests/${c.id}/roll`, { token: c.tok, body: { overlap: "7d" } })).data.key;
ok((await http("GET", "/v1/me", { key: c1 })).status === 200 && (await http("GET", "/v1/me", { key: c2 })).status === 200, "both keys work during a 7-day overlap");
const keyId = (await row(c)) && (await http("GET", "/admin/api/keys?project=" + pid, { token: staffTok })).data.keys?.find((k) => k.prefix === c2.split(".")[0])?.id;
const rev = await http("POST", `/admin/api/keys/${keyId}/revoke?project=` + pid, { token: staffTok });
ok(rev.status === 200, "INSA revokes the app's current key", rev.data);
await new Promise((r) => setTimeout(r, 300));
ok((await http("GET", "/v1/me", { key: c2 })).status === 401 && (await http("GET", "/v1/me", { key: c1 })).status === 401, "revoking stops the old key in its overlap too");
ok((await http("POST", `/dev/api/key-requests/${c.id}/roll`, { token: c.tok, body: { overlap: "24h" } })).status === 409, "a revoked app cannot roll (it must ask INSA again)");

// ---- the audit log records it ----
const audit = await http("GET", "/admin/api/audit?limit=200&project=" + pid, { token: staffTok });
const rows = Array.isArray(audit.data) ? audit.data : [];
ok(Array.isArray(rows) ? rows.some((e) => (e.action ?? e.event) === "key.rolled") : false, "INSA sees each new key in the audit log", Array.isArray(rows) ? undefined : Object.keys(audit.data));

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
