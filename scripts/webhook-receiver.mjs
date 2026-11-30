// Example integrator endpoint for Tana webhooks. Also used by scripts/webhook-test.sh.
// Shows what a real receiver must do: verify the signature, reject stale timestamps, deduplicate on the event id,
// and answer 2xx only after the event is safely handled.
//   WEBHOOK_SECRET=whsec_... node scripts/webhook-receiver.mjs [port] [logfile] [failFirstN]
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync } from "node:fs";

const secret = process.env.WEBHOOK_SECRET ?? "";
const port = Number(process.argv[2] ?? 9911);
const logFile = process.argv[3];
let failFirst = Number(process.argv[4] ?? 0);
const seen = new Set();
const out = (line) => { console.log(line); if (logFile) appendFileSync(logFile, line + "\n"); };

createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const reply = (code, text) => { res.writeHead(code, { "Content-Type": "text/plain" }); res.end(text); };
    if (failFirst > 0) { failFirst--; out("SIMULATED_FAILURE 500"); return reply(500, "simulated outage"); }

    const ts = Number(req.headers["x-timestamp"]);
    const given = String(req.headers["x-signature"] ?? "").replace(/^sha256=/, "");
    const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    const a = Buffer.from(given, "hex"), b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) { out("REJECTED bad signature"); return reply(401, "bad signature"); }
    if (Math.abs(Date.now() / 1000 - ts) > 300) { out("REJECTED stale timestamp"); return reply(401, "stale"); }

    const event = JSON.parse(body);
    if (seen.has(event.id)) { out(`DUPLICATE ${event.type} ${event.id}`); return reply(200, "already handled"); }
    seen.add(event.id);
    out(`OK ${new Date().toISOString()} ${event.type} ${JSON.stringify(event.data)}`);
    reply(200, "ok");
  });
}).listen(port, "127.0.0.1", () => out(`LISTENING ${port}`));
