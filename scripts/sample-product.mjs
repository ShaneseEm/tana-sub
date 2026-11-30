// A sample INSA product backend, written the way a product team would after reading /docs/.
// It only uses the API key the INSA admin gave it.
//
//   node scripts/sample-product.mjs <API_KEY> [gateway-url]
//
// What it does, step by step:
//   1. starts its own webhook receiver on http://127.0.0.1:9900/billing-webhooks
//   2. registers that URL with Tana (PUT /v1/webhook) and gets the signing secret
//   3. adds its plans to the subscription system (POST /v1/plans)
//   4. sends a test webhook (POST /v1/webhooks/test)
//   5. signs up a test customer and starts a subscription, and prints the pay link
//   6. keeps running: every webhook that arrives is verified and shown with what the product would do
// (A real product must use an https webhook URL. http://127.0.0.1 works only in demo mode.)
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const KEY = process.argv[2];
const GW = (process.argv[3] ?? "http://127.0.0.1:8000").replace(/\/$/, "");
const PORT = Number(process.env.SAMPLE_PORT ?? 9900);
if (!KEY) { console.error("Usage: node scripts/sample-product.mjs <API_KEY> [gateway-url]"); process.exit(2); }

const say = (s) => console.log(s);
const api = async (method, path, body) => {
  const res = await fetch(GW + path, { method, headers: { "X-API-Key": KEY, ...(body ? { "Content-Type": "application/json", "Idempotency-Key": "sample-" + method + path.replace(/\W/g, "-") + "-" + Date.now() } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

// What the product does when each event arrives (this is where a real product creates or blocks accounts).
const ACTION = {
  "webhook.test": "test event: the connection works",
  "plan.price_changed": "show the new price on our pricing page",
  "customer.created": "create the user in our database",
  "invoice.issued": "store the invoice number; show it to the user",
  "payment.succeeded": "show 'payment received'",
  "payment.failed": "ask the user to pay again",
  "subscription.activated": "TURN ON the user's account (licence / features of the plan)",
  "subscription.renewed": "extend the user's access for another period",
  "subscription.upgraded": "switch the user to the bigger plan's features",
  "subscription.downgraded": "switch the user to the smaller plan's features",
  "subscription.past_due": "show a 'please pay' banner (access still on)",
  "subscription.suspended": "TURN OFF access, keep the data",
  "subscription.resumed": "turn access back on",
  "subscription.cancelled": "close the subscription",
};

let secret = "";
const seen = new Set();
createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const answer = (code, text) => { res.writeHead(code, { "Content-Type": "text/plain" }); res.end(text); };
    if (req.url !== "/billing-webhooks" || req.method !== "POST") return answer(404, "not found");
    // 1. check the signature: HMAC-SHA256(secret, "<X-Timestamp>.<body>")
    const ts = Number(req.headers["x-timestamp"]);
    const given = String(req.headers["x-signature"] ?? "").replace(/^sha256=/, "");
    const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    const ok = given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok || Math.abs(Date.now() / 1000 - ts) > 300) { say("   !! rejected a webhook with a bad signature"); return answer(401, "bad signature"); }
    // 2. handle each event once (Tana retries until we answer 2xx)
    const ev = JSON.parse(body);
    if (seen.has(ev.id)) return answer(200, "already handled");
    seen.add(ev.id);
    say(`\n<< WEBHOOK  ${ev.type}   (signature OK)`);
    say(`   data: ${JSON.stringify(ev.data)}`);
    say(`   our product now: ${ACTION[ev.type] ?? "nothing to do"}`);
    // 3. answer 2xx = acknowledged
    answer(200, "ok");
  });
}).listen(PORT, "127.0.0.1", main);

async function main() {
  say(`== Sample INSA product backend, using key ${KEY.split(".")[0]}...\n`);

  const me = await api("GET", "/v1/me");
  if (me.status !== 200) { say("The key does not work: " + JSON.stringify(me.data)); process.exit(1); }
  say(`1. Connected as "${me.data.integrator}" for product "${me.data.project}".`);

  const url = `http://127.0.0.1:${PORT}/billing-webhooks`;
  const wh = await api("PUT", "/v1/webhook", { url });
  if (wh.status !== 200) { say("2. Could not register the webhook: " + JSON.stringify(wh.data) + "\n   (Is the gateway in demo mode? Use .\\demo.ps1)"); process.exit(1); }
  secret = wh.data.signingSecret;
  say(`2. Webhook registered: ${url}`);

  say("3. Adding our plans to the subscription system:");
  const tag = me.data.project.replace(/[^a-z0-9]/g, "").slice(0, 8);
  for (const p of [
    { plan: `${tag}-basic-monthly`, product: "Basic", billingPeriod: "MONTHLY", price: 500, trialDays: 0, description: "For small teams" },
    { plan: `${tag}-business-annual`, product: "Business", billingPeriod: "ANNUAL", price: 12000, trialDays: 14, description: "For organisations" },
  ]) {
    const r = await api("POST", "/v1/plans", p);
    say(`   ${p.plan}: ${r.status === 201 ? `added (${p.price} ETB)` : r.status === 409 ? "already there" : "error " + JSON.stringify(r.data)}`);
  }
  const list = await api("GET", "/v1/plans");
  say(`   plans now on sale: ${list.data.plans.map((p) => p.plan + " " + p.price + " ETB").join(", ")}`);

  const t = await api("POST", "/v1/webhooks/test");
  say(`4. Test webhook sent: ${t.data.ok ? "delivered" : "FAILED " + JSON.stringify(t.data)}`);

  const n = Date.now().toString(36);
  const c = await api("POST", "/v1/customers", { externalKey: "user-" + n, name: "Test Buyer " + n, email: `buyer-${n}@example.et` });
  const s = await api("POST", "/v1/subscriptions", { customerId: c.data.id, planName: `${tag}-basic-monthly` });
  if (s.status !== 201) { say("5. Could not start a subscription: " + JSON.stringify(s.data)); }
  else {
    say(`5. A test user signed up and chose ${tag}-basic-monthly.`);
    say(`   Invoice: ${s.data.invoice?.number ?? "(free/trial)"}  amount ${s.data.invoice?.amountDue ?? 0} ETB`);
    if (s.data.invoice?.amountDue > 0) {
      // A real product shows its own pay page; its server then asks Tana for the provider's payment page.
      const p = await api("POST", `/v1/invoices/${s.data.invoice.id}/pay`, { channel: "sandbox", returnUrl: "http://127.0.0.1:8000/docs/" });
      say(`\n   >>> Open this payment page in your browser and press Pay (test wallet, no real money):\n   ${p.data.redirectUrl ?? JSON.stringify(p.data)}\n`);
    }
  }
  say("6. Waiting for webhooks... (Ctrl+C to stop)");
}
