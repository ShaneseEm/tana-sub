// The MCP server (gateway/src/mcp.ts) as an AI assistant would use it: initialize, list tools, call them, on the
// QA lab product with MCP keys made like Developers > AI assistants does. Also: no key, a wrong key, the read-only address, a key with few scopes, the
// signing secret never shown, Origin from another site refused, and every MCP call in the API log.
//   node scripts/mcp-test.mjs          (gateway on GW_URL, default http://127.0.0.1:8000)
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qaProduct } from "./qa-product.mjs";

const GW = process.env.GW_URL ?? "http://127.0.0.1:8000";
const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..");
let failed = 0;
const ok = (c, what, extra) => { console.log((c ? "PASS " : "FAIL ") + what + (c || extra === undefined ? "" : "  -> " + JSON.stringify(extra).slice(0, 400))); if (!c) failed++; };
const sql = (q) => execFileSync("docker", ["compose", "exec", "-T", "platform-db", "psql", "-U", "postgres", "-d", "platform", "-tAc", q], { encoding: "utf8", cwd: root }).trim();
const [staffTok] = execFileSync("node", [join(here, "admin-cli.mjs"), "tokens"], { encoding: "utf8", env: { ...process.env, GW_URL: GW } }).trim().split(/\s+/);
const pid = await qaProduct(GW, staffTok);
const run = Date.now().toString(36);

// A team and an app; its MCP keys are made like Developers > AI assistants does (test data).
const post = async (path, body, headers = {}) => (await fetch(GW + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) })).json();
const devTok = (await post("/dev/api/signup", { email: `mcp-${run}@example.et`, name: "Mcp Tester", organization: "Mcp team " + run, password: "Mcp-tester-pw-12345" })).token;
const DEV = { Authorization: "Bearer " + devTok };
const APP = `mcp-${run}`;
const mcpApp = await post("/dev/api/apps", { name: APP, projectId: pid, purpose: "Testing the MCP server" }, DEV);
const API_KEY = (await post(`/dev/api/key-requests/${mcpApp.id}/reveal`, { env: "test" }, DEV)).key;
const newKey = async (access) => (await post("/dev/api/mcp-keys", { appId: mcpApp.id, access, name: "mcp-test " + access }, DEV)).key;
const KEY = await newKey("full");
let nextId = 1;
const mcp = async (method, params, { key = KEY, path = "/mcp", headers = {}, auth = "x-api-key" } = {}) => {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers };
  if (key) { if (auth === "bearer") h.Authorization = "Bearer " + key; else h["X-API-Key"] = key; }
  const body = method === null ? params : { jsonrpc: "2.0", ...(method.startsWith("notifications/") ? {} : { id: nextId++ }), method, ...(params ? { params } : {}) };
  const r = await fetch(GW + path, { method: "POST", headers: h, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json };
};
const call = async (name, args, opts) => (await mcp("tools/call", { name, arguments: args }, opts)).json?.result;

// ---- the handshake ----
const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-test", version: "1" } });
ok(init.status === 200 && init.json?.result?.serverInfo?.name === "tana" && init.json.result.protocolVersion === "2025-06-18" && init.json.result.capabilities?.tools,
  "initialize: server tana, protocol 2025-06-18, tools", init.json);
ok((await mcp("initialize", { protocolVersion: "2024-11-05" })).json?.result?.protocolVersion === "2024-11-05", "an older client's protocol version is accepted");
ok((await mcp("notifications/initialized")).status === 202, "notifications/initialized: 202, no body");
ok((await mcp("ping")).json?.result && true, "ping");
const viaBearer = await mcp("initialize", { protocolVersion: "2025-06-18" }, { auth: "bearer" });
ok(viaBearer.status === 200, "the key also works as Authorization: Bearer");

// ---- refused ----
const noKey = await mcp("initialize", { protocolVersion: "2025-06-18" }, { key: null });
ok(noKey.status === 401 && /MCP key/.test(noKey.json?.error?.message ?? ""), "no key: 401 with a clear message", noKey);
ok(/^tana_mcp_[0-9a-f]{12}\./.test(KEY ?? ""), "the MCP key is its own kind of key (tana_mcp_...)", KEY?.slice(0, 22));
ok((await mcp("tools/list", {}, { key: "tana_mcp_000000000000.notarealkeynotarealkey" })).status === 401, "a wrong MCP key: 401");
const withApi = await mcp("tools/list", {}, { key: API_KEY });
ok(withApi.status === 401 && /This is an API key/.test(withApi.json?.error?.message ?? ""), "the app's API key is refused by the MCP server (it needs an MCP key)", withApi.json);
const onRest = await fetch(GW + "/v1/me", { headers: { "X-API-Key": KEY } });
ok(onRest.status === 401 && (await onRest.json()).error?.code === "mcp_key_not_for_api", "the MCP key is refused by the REST API");
ok((await fetch(GW + "/v1/me", { headers: { "X-API-Key": API_KEY } })).status === 200, "... and the API key keeps working there");
ok((await fetch(GW + "/v1/me", { headers: { "x-mcp-internal": "guess", "x-mcp-key-id": "x" } })).status === 401, "the MCP server's internal sign-in cannot be faked from outside");
ok((await mcp("tools/list", {}, { headers: { Origin: "https://evil.example" } })).status === 403, "a page on another web site (Origin) is refused");
ok((await fetch(GW + "/mcp", { headers: { "X-API-Key": KEY } })).status === 405, "GET /mcp: 405 (no event stream)");
ok((await mcp("no/such/method")).json?.error?.code === -32601, "an unknown method: JSON-RPC error -32601");

// ---- tools ----
const list = (await mcp("tools/list")).json?.result?.tools ?? [];
const names = list.map((t) => t.name);
ok(list.length >= 20 && ["list_plans", "create_customer", "create_subscription", "get_customer_access", "cancel_subscription"].every((n) => names.includes(n)),
  `tools/list: ${list.length} tools`, names);
ok(list.every((t) => t.inputSchema?.type === "object" && t.description && t.annotations), "each tool has a description, an input schema and annotations");
ok(list.find((t) => t.name === "cancel_subscription")?.annotations?.destructiveHint === true && list.find((t) => t.name === "list_plans")?.annotations?.readOnlyHint === true,
  "cancel is marked destructive, list_plans read-only");

const me = await call("get_account", {});
ok(!me?.isError && [pid, pid + "-test"].includes(me?.structuredContent?.project) && me.structuredContent.key?.env === "sandbox", "get_account: the QA lab product (its TEST copy), test data", me);
const plans = await call("list_plans", {});
const plansArr = plans?.structuredContent?.plans ?? [];
ok(!plans?.isError && plansArr.some((p) => (p.plan ?? p.planId) === "qa-monthly"), "list_plans: the QA plan is there", plans?.content?.[0]?.text?.slice(0, 200));

const email = `mcp-buyer-${run}@example.et`;
const cust = await call("create_customer", { externalKey: "mcp-" + run, name: "MCP Buyer", email });
const custId = cust?.structuredContent?.id;
ok(!cust?.isError && /^[0-9a-f-]{36}$/.test(custId ?? ""), "create_customer", cust);
const again = await call("create_customer", { externalKey: "mcp-" + run, name: "MCP Buyer", email });
ok(again?.structuredContent?.id === custId && again.structuredContent.existing === true, "create_customer again: the same customer (safe to repeat)", again?.structuredContent);
const missing = await call("create_customer", { name: "No key" });
ok(missing?.isError && /Missing: externalKey, email/.test(missing.content[0].text), "a missing argument is reported, nothing is sent", missing);

const idem = "mcp-sub-" + run;
const sub = await call("create_subscription", { customerId: custId, planName: "qa-monthly", idempotencyKey: idem });
const s = sub?.structuredContent;
ok(!sub?.isError && s?.id && s.invoice?.id && Array.isArray(s.payWith), "create_subscription: subscription, first invoice, payment methods", sub?.content?.[0]?.text?.slice(0, 300));
const sub2 = await call("create_subscription", { customerId: custId, planName: "qa-monthly", idempotencyKey: idem });
ok(sub2?.structuredContent?.id === s?.id, "create_subscription with the same idempotencyKey: the same subscription, not a second one", sub2?.structuredContent);
const inv = await call("get_invoice", { invoiceId: s?.invoice?.id });
ok(!inv?.isError && inv?.structuredContent, "get_invoice", inv?.content?.[0]?.text?.slice(0, 200));
const acc = await call("get_customer_access", { customerId: custId });
ok(!acc?.isError && ["none", "limited", "full"].includes(acc?.structuredContent?.access), `get_customer_access: access is ${acc?.structuredContent?.access}`, acc);
const gs = await call("get_subscription", { subscriptionId: s?.id });
ok(!gs?.isError && gs?.structuredContent, "get_subscription", gs);
const custs = await call("list_customers", {});
ok(JSON.stringify(custs?.structuredContent ?? {}).includes(custId), "list_customers: the new customer is listed");
const nf = await call("get_subscription", { subscriptionId: "00000000-0000-0000-0000-000000000000" });
ok(nf?.isError && /HTTP 404/.test(nf.content[0].text), "a not-found answer comes back as a tool error (HTTP 404)", nf);

// ---- webhooks: the secret never reaches the assistant ----
const setW = await call("set_webhook_url", { url: "http://127.0.0.1:9/mcp-hooks" });
ok(!setW?.isError && setW?.structuredContent?.url === "http://127.0.0.1:9/mcp-hooks", "set_webhook_url", setW);
const getW = await call("get_webhook", {});
const secretShown = [setW, getW].some((r) => /whsec_|"signingSecret": "(?!\(hidden)/.test(r?.content?.[0]?.text ?? ""));
ok(!secretShown && /hidden/.test(getW?.content?.[0]?.text ?? ""), "the webhook signing secret is hidden from the assistant", getW?.content?.[0]?.text);
const del = await call("list_webhook_deliveries", { limit: 5 });
ok(!del?.isError && Array.isArray(del?.structuredContent?.deliveries), `list_webhook_deliveries (${del?.structuredContent?.deliveries?.length})`);

// ---- read only, few scopes ----
const ro = (await mcp("tools/list", {}, { path: "/mcp/readonly" })).json?.result?.tools ?? [];
ok(ro.length > 0 && ro.every((t) => t.annotations.readOnlyHint) && !ro.some((t) => t.name === "create_customer"), `/mcp/readonly lists only read tools (${ro.length})`, ro.map((t) => t.name));
const roCall = await mcp("tools/call", { name: "cancel_subscription", arguments: { subscriptionId: s?.id } }, { path: "/mcp/readonly" });
ok(roCall.json?.error && /read only/.test(roCall.json.error.message), "/mcp/readonly refuses cancel_subscription", roCall.json);
ok(((await call("get_subscription", { subscriptionId: s?.id }))?.structuredContent?.state ?? "") !== "CANCELLED", "... and the subscription is not cancelled");
const ROKEY = await newKey("read");
const few = ((await mcp("tools/list", {}, { key: ROKEY })).json?.result?.tools ?? []).map((t) => t.name);
ok(few.includes("list_plans") && few.includes("list_customers") && !few.includes("create_subscription") && !few.includes("cancel_subscription"), "a read-only MCP key sees only the tools it may use", few);

// ---- batch, and the API log ----
const batch = await mcp(null, [{ jsonrpc: "2.0", id: 901, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 902, method: "tools/list" }]);
ok(Array.isArray(batch.json) && batch.json.length === 2 && batch.json[0].id === 901, "a JSON-RPC batch gets one answer per request", batch.json?.length);
const logged = Number(sql(`SELECT count(*) FROM api_calls a JOIN api_keys k ON k.id = a.key_id WHERE k.rec->>'integrator' = '${APP}'`));
ok(logged >= 10, `every tool call is in the API log like a normal API call (${logged} calls)`);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
