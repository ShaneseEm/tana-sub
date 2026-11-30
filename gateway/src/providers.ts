import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PaymentService } from "./payments";

/**
 * Routes for payment providers only. Tana has no pages for buyers: buyers use the product's own website, the
 * product's server calls /v1, and the buyer is sent straight to the provider's payment page.
 *  /payments/notify/:channel      signed notifications from providers (Chapa, telebirr, the sandbox wallet)
 *  /sandbox-provider/:ref         the built-in TEST wallet's payment page (stands in for telebirr/Chapa; test keys only)
 */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const CSS = readFileSync(join(__dirname, "..", "assets", "sandbox.css"), "utf8");

export function registerProviders(app: FastifyInstance, payments: PaymentService) {
  const run = (fn: (req: any, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    try { const out = await fn(req, reply); return reply.sent ? undefined : out; }
    catch (e: any) {
      const st = e.status ?? e.statusCode;
      if (!st) app.log.error(e);
      return reply.code(st ?? 500).send({ error: { code: "failed", message: st ? e.message : "Something went wrong" } });
    }
  };
  const security = (reply: FastifyReply) => reply.header("X-Content-Type-Options", "nosniff").header("X-Frame-Options", "DENY").header("Referrer-Policy", "no-referrer")
    .header("Content-Security-Policy", "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'");

  // ---- provider notifications (PAY-4) ----
  app.post("/payments/notify/:channel", run(async (req, reply) => {
    const out = await payments.notification(req.params.channel, req.headers as Record<string, string>, (req as any).rawBody ?? "");
    return reply.code(out.code).send({ outcome: out.outcome });
  }));

  // ---- built-in sandbox provider (test wallet): its hosted payment page ----
  app.get("/sandbox-provider/style.css", async (_req, reply) => reply.header("Content-Type", "text/css; charset=utf-8").send(CSS));
  const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/sandbox-provider/style.css"></head><body><main class="sbx">${body}</main></body></html>`;
  app.get("/sandbox-provider/:ref", run(async (req, reply) => {
    if (payments.sandbox.notReady()) throw fail(404, "Not found");
    const row = await payments.sandbox.page(String(req.params.ref));
    if (!row) throw fail(404, "Unknown payment");
    const amount = `${(BigInt(row.amount_minor) / 100n).toLocaleString("en-US")}.${(BigInt(row.amount_minor) % 100n).toString().padStart(2, "0")} ${row.currency}`;
    const done = row.status !== "pending";
    security(reply).header("Content-Type", "text/html; charset=utf-8");
    return reply.send(page("Sandbox wallet", `
<div class="badge">SANDBOX - no real money</div>
<h1>Sandbox wallet</h1>
<p class="muted">This page plays the part of telebirr's or Chapa's payment page.</p>
<p class="desc">${esc(row.description ?? "")}</p>
<p class="amount">${esc(amount)}</p>
${done ? `<p class="state">This payment is <b>${esc(row.status)}</b>.</p><p><a href="${esc(row.return_url)}">Back to the shop</a></p>` : `
<form method="post" action="/sandbox-provider/${esc(row.ref)}">
  <button name="action" value="pay" class="pay">Pay ${esc(amount)}</button>
  <button name="action" value="pay_late" class="alt">Pay, but send the notification 20 seconds late</button>
  <button name="action" value="pay_silent" class="alt">Pay, and never send a notification</button>
  <button name="action" value="decline" class="decline">Decline</button>
</form>`}`));
  }));
  app.post("/sandbox-provider/:ref", run(async (req, reply) => {
    if (payments.sandbox.notReady()) throw fail(404, "Not found");
    const action = String(req.body?.action ?? "");
    if (!["pay", "pay_late", "pay_silent", "decline"].includes(action)) throw fail(400, "Unknown action");
    const row = await payments.sandbox.providerAction(String(req.params.ref), action === "decline" ? "decline" : "pay");
    if (!row) return reply.redirect(`/sandbox-provider/${encodeURIComponent(req.params.ref)}`, 303);
    // The provider tells the merchant asynchronously, signed. Late and missing notifications are part of the test.
    if (action !== "pay_silent") {
      const body = JSON.stringify({ ref: row.ref, status: row.status, amount: row.amount_minor, currency: row.currency.trim() });
      const send = () => payments.notification("sandbox", { "x-sandbox-signature": payments.sandbox.sign(body) }, body).catch((e) => app.log.error(e, "sandbox notification failed"));
      if (action === "pay_late") setTimeout(send, 20_000).unref(); else await send();
    }
    return reply.redirect(row.return_url, 303);
  }));
}
