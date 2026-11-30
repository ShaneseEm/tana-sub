// MCP keys (My apps > AI assistants): one-click keys for AI assistants, separate from the app's server key.
// Against the running gateway, on the QA lab product.   node scripts/mcp-keys-test.mjs
import "./patient-fetch.mjs";
import { execFileSync } from "node:child_process";
import { qaProduct } from "./qa-product.mjs";
const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 300))); if (!c) failed++; };
const call = async (method, path, { body, headers } = {}) => {
  const r = await fetch(GW + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(headers ?? {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
const [staffTok] = execFileSync("node", ["scripts/admin-cli.mjs", "tokens"], { encoding: "utf8" }).trim().split(/\s+/);
const staff = { Authorization: "Bearer " + staffTok };
const pid = await qaProduct(GW, staffTok);
const run = Date.now().toString(36);
const tok = (await call("POST", "/dev/api/signup", { body: { email: `mcpkeys-${run}@example.et`, name: "Mcp Tester", organization: "Mcp team " + run, password: "Mcp-tester-pw-12345" } })).data.token;
const dev = { Authorization: "Bearer " + tok };
const app = (await call("POST", "/dev/api/apps", { body: { name: `Mcpkeys ${run}`, projectId: pid, purpose: "Testing one-click MCP keys" }, headers: dev })).data;
const serverTest = (await call("POST", `/dev/api/key-requests/${app.id}/reveal`, { body: { env: "test" }, headers: dev })).data.key;
const mcp = async (key, method, params, path = "/mcp") => (await call("POST", path, { body: { jsonrpc: "2.0", id: 1, method, params }, headers: { "X-API-Key": key, Accept: "application/json, text/event-stream" } })).data;

// test, read only (the defaults)
const k1 = await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id, name: "Claude Code" }, headers: dev });
ok(k1.status === 201 && /^tana_mcp_[0-9a-f]{12}\./.test(k1.data.key ?? "") && k1.data.env === "test" && k1.data.access === "read" && k1.data.active, "one click: a test, read-only MCP key, shown once", k1.data);
const tools = ((await mcp(k1.data.key, "tools/list")).result?.tools ?? []).map((t) => t.name);
ok(tools.includes("list_plans") && !tools.includes("create_customer") && !tools.includes("cancel_subscription"), `read only: the assistant sees only reading tools (${tools.length})`, tools);
const acct = (await mcp(k1.data.key, "tools/call", { name: "get_account", arguments: {} })).result?.structuredContent ?? {};
const meServer = (await call("GET", "/v1/me", { headers: { "X-API-Key": serverTest } })).data;
ok(acct.integrator === meServer.integrator && acct.project === meServer.project, "same app as the server key (same customers, webhooks, API logs)", { mcp: acct.integrator, server: meServer.integrator });
const rest = await call("GET", "/v1/me", { headers: { "X-API-Key": k1.data.key } });
ok(rest.status === 401 && rest.data.error?.code === "mcp_key_not_for_api", "an MCP key does not work on the REST API", rest.data);
ok((await mcp(serverTest, "tools/list")).error?.message?.includes("This is an API key"), "and the API key does not work on the MCP server");

// live data: only for an approved app
const early = await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id, env: "live", access: "full" }, headers: dev });
ok(early.status === 409 && /not approved/.test(early.data.error?.message ?? ""), "live data before approval is refused", early.data);
await call("POST", `/admin/api/key-requests/${app.id}/approve`, { body: {}, headers: staff });
const k2 = await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id, env: "live", access: "full", name: "Cursor" }, headers: dev });
ok(k2.status === 201 && /^tana_mcp_/.test(k2.data.key ?? "") && k2.data.env === "live" && k2.data.access === "full", "after approval: a live, read-and-change MCP key", k2.data);
const tools2 = ((await mcp(k2.data.key, "tools/list")).result?.tools ?? []).map((t) => t.name);
const acct2 = (await mcp(k2.data.key, "tools/call", { name: "get_account", arguments: {} })).result?.structuredContent ?? {};
ok(tools2.includes("create_customer") && acct2.key?.env === "live", "read and change, live data: selling tools are there, on the live product", { tools: tools2.length, env: acct2.key?.env });

// list, limit, revoke
const list = (await call("GET", "/dev/api/mcp-keys", { headers: dev })).data.keys ?? [];
ok(list.length === 2 && list.every((k) => k.active && k.prefix && !("key" in k)) && list.some((k) => k.name === "Claude Code"), "Your MCP keys lists them (prefix only, never the key)", list);
for (let i = 0; i < 3; i++) await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id }, headers: dev });
const sixth = await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id }, headers: dev });
ok(sixth.status === 409 && /5 active/.test(sixth.data.error?.message ?? ""), "at most 5 active MCP keys per app", sixth.data);
const rv = await call("POST", `/dev/api/mcp-keys/${k1.data.id}/revoke`, { body: {}, headers: dev });
await new Promise((r) => setTimeout(r, 300));
ok(rv.status === 200 && (await call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Authorization: "Bearer " + k1.data.key } })).status === 401, "Revoke: the MCP key stops at once");
ok((await call("GET", "/v1/me", { headers: { "X-API-Key": serverTest } })).status === 200, "... and the app's server key keeps working");
ok((await call("POST", `/dev/api/mcp-keys/${k1.data.id}/revoke`, { body: {}, headers: dev })).status === 404, "revoking twice: not found");
const logs = await call("GET", "/admin/api/ops/api-logs?project=" + pid, { headers: staff });
ok(JSON.stringify(logs.data.calls ?? []).includes("MCP: Cursor (tana_mcp_"), "API logs name the MCP key that made the call", (logs.data.calls ?? []).slice(0, 2));
const other = (await call("POST", "/dev/api/signup", { body: { email: `mcpkeys2-${run}@example.et`, name: "Other Tester", organization: "Other " + run, password: "Mcp-tester-pw-12345" } })).data.token;
ok((await call("POST", "/dev/api/mcp-keys", { body: { appId: app.id }, headers: { Authorization: "Bearer " + other } })).status === 404, "another team cannot make keys for this app");
console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
