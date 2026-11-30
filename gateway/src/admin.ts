import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { generateKey, KeyStore } from "./keys";
import { KillBill, ProjectCfg } from "./kb";
import { InvoiceService, toJson } from "./invoices";
import { renderInvoicePdf } from "./pdf";
import { EventService } from "./events";
import { assertSafeUrl } from "./delivery";
import { PlanService, planJson } from "./plans";
import { ProjectService } from "./projects";
import { StaffService, Session, can, ROLES, PERMISSIONS } from "./staff";
import { AuditLog } from "./audit";
import { ApprovalService } from "./approvals";
import { PaymentService } from "./payments";
import { GraceService } from "./grace";
import { ReportService, REPORTS, ReportKind } from "./reports";
import { OperationsService } from "./operations";
import { formatMoney } from "./billing";

/**
 * Tana admin portal: static files under /portal and a JSON API under /admin/api.
 * Staff sign in with password + mandatory TOTP (ADM-1). Every route checks a permission of the user's role.
 * Refunds, price changes and bank-transfer payments are carried out at once by one person (no second approver).
 * Every change is written to the tamper-evident audit log (ADM-6).
 */
export const ALL_SCOPES = ["plans:read", "plans:write", "customers:write", "subscriptions:read", "subscriptions:write", "entitlements:read", "invoices:read", "events:read", "webhooks:write"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

declare module "fastify" {
  interface FastifyRequest { staff?: Session; }
}

export interface AdminDeps {
  pool: Pool; kb: KillBill; projects: Record<string, ProjectCfg>; keys: KeyStore; invoices: InvoiceService; events: EventService; plans: PlanService;
  projectService: ProjectService; staff: StaffService; audit: AuditLog; approvals: ApprovalService; payments: PaymentService; grace: GraceService;
  reports: ReportService; ops: OperationsService;
  /** Called after a key is revoked (the product team loses that product in Kaui). */
  health?: import("./health").HealthService;
  onKeyRevoked?: (keyId: string) => void;
}

/** The signed-in staff member: a gateway session token (scripts) or a Kaui user (the INSA admin console). */
export const staffFrom = (staff: StaffService) => async (req: FastifyRequest): Promise<Session | undefined> =>
  staff.session((req.headers.authorization ?? "").replace(/^Bearer /, "")) ?? await staff.fromKaui(req.headers as Record<string, unknown>);

export function registerAdmin(app: FastifyInstance, d: AdminDeps) {
  const { pool, kb, projects, keys, invoices, events, plans, projectService, staff, audit, approvals, payments, grace, reports } = d;
  const staffOf = staffFrom(staff);

  const failReply = (reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });

  /** Signed-in staff member with this permission, or 401/403. */
  const guard = (perm: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    let s: Session | undefined;
    try { s = await staffOf(req); } catch (e: any) { return failReply(reply, e.status ?? 403, e.code ?? "forbidden", e.message); }
    if (!s) return failReply(reply, 401, "not_signed_in", "Sign in required");
    if (!can(s.role, perm)) return failReply(reply, 403, "forbidden", "Your role does not allow this");
    req.staff = s;
  };
  const who = (req: FastifyRequest) => req.staff!.username;
  /** Kaui's INSA pages: the product is the tenant chosen in Kaui (its API key). */
  const kauiProject = (req: FastifyRequest) => {
    const key = String(req.headers["x-kaui-tenant"] ?? "");
    return key ? Object.keys(projects).find((id) => projects[id].kbTenantKey === key) : undefined;
  };

  const project = (req: FastifyRequest): { id: string; cfg: ProjectCfg } => {
    const wanted = (req.query as { project?: string }).project ?? kauiProject(req);
    // Never fall back to another product when the requested one is unknown: a typo must not edit the wrong product.
    if (wanted !== undefined && !Object.prototype.hasOwnProperty.call(projects, wanted)) throw fail(404, "Unknown product: " + wanted);
    const id = wanted ?? Object.keys(projects)[0];
    return { id, cfg: projects[id] };
  };

  /** Runs a handler and turns thrown errors with a status into clean JSON errors. */
  const run = (code: number, fn: (req: any, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const out = await fn(req, reply);
      if (reply.sent) return;
      // A handler that set its own status (e.g. 202 for "sent for approval") keeps it.
      return reply.code(reply.statusCode !== 200 ? reply.statusCode : code).send(out);
    } catch (e: any) {
      const st = e.status ?? e.statusCode;
      if (!st) app.log.error(e);
      return failReply(reply, st ?? 500, e.code && typeof e.code === "string" && st ? e.code : "failed", st ? e.message : "Something went wrong");
    }
  };
  const get = (path: string, perm: string, fn: (req: any, reply: FastifyReply) => Promise<unknown>) => app.get(path, { preHandler: guard(perm) }, run(200, fn));
  const post = (path: string, perm: string, fn: (req: any, reply: FastifyReply) => Promise<unknown>, code = 200) => app.post(path, { preHandler: guard(perm) }, run(code, fn));

  // ---------------------------------------------------------------------------------------------------------------
  // No pages on the API port
  // ---------------------------------------------------------------------------------------------------------------

  // Port of the gateway = the API only (/v1, /mcp, /admin/api, /dev/api, /team/api, /health, email links, the test
  // receiver). No pages for people: the system and its docs are on the Kaui sites (docs: kaui/controllers/docs_controller.rb).
  // The root answers like an API, with where to find the docs.
  app.get("/", async (_req, reply) => reply.header("Cache-Control", "no-store").send({
    name: "Tana API", docs: (process.env.KAUI_TEAMS_PUBLIC_URL ?? "http://127.0.0.1:9091").replace(/\/$/, "") + "/docs" }));

  // ---------------------------------------------------------------------------------------------------------------
  // Sign in (ADM-1)
  // ---------------------------------------------------------------------------------------------------------------
  app.post<{ Body: { username?: string; password?: string; code?: string } }>("/admin/api/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, run(200, async (req) => {
    const { username = "", password = "", code } = req.body ?? {};
    return staff.login(String(username), String(password), code ? String(code).trim() : undefined, req.ip);
  }));
  app.post("/admin/api/logout", async (req) => { await staff.logout((req.headers.authorization ?? "").replace(/^Bearer /, "")); return { ok: true }; });
  get("/admin/api/me", "view", async (req) => ({ username: req.staff.username, name: req.staff.name, role: req.staff.role, permissions: PERMISSIONS[req.staff.role as keyof typeof PERMISSIONS],
    project: kauiProject(req) ?? null, publicUrl: process.env.PUBLIC_URL ?? "http://127.0.0.1:8000" }));

  // ---- staff users ----
  get("/admin/api/users", "users.manage", async () => ({ users: await staff.list(), roles: ROLES, permissions: PERMISSIONS }));
  post("/admin/api/users", "users.manage", async (req) => staff.create(who(req), req.body ?? {}), 201);
  post("/admin/api/users/:id", "users.manage", async (req) => { await staff.update(who(req), req.params.id, req.body ?? {}); return { saved: true }; });

  // ---- audit log (ADM-6) ----
  get("/admin/api/audit", "audit", async (req) => audit.search({ ...(req.query ?? {}), projectId: req.query.all === "1" ? undefined : project(req).id, limit: Number(req.query.limit ?? 300) }));
  get("/admin/api/audit/verify", "audit", async () => audit.verify());

  // ---------------------------------------------------------------------------------------------------------------
  // Sensitive actions: refunds, price changes, bank transfers (one person, audited)
  // ---------------------------------------------------------------------------------------------------------------
  approvals.register("price_change", {
    permission: "plans.manage",
    validate: async (pid, p) => {
      const plan = await plans.get(pid, p.planId);
      if (!plan) throw fail(404, "Plan not found");
      if (!Number.isSafeInteger(p.priceMinor) || p.priceMinor < 0) throw fail(400, "Enter a price of zero or more");
      if (plan.priceMinor === p.priceMinor) throw fail(400, "That is already the price");
    },
    execute: async (pid, p) => {
      const result = await plans.setPrice(pid, p.planId, p.priceMinor);
      // If the product's own system asked for it, tell that system it is done.
      if (p.integrator) {
        const integ = await events.integratorByName(pid, p.integrator);
        if (integ) await events.emit(integ, "plan.price_changed", `plan.price_changed:${p.planId}:${p.priceMinor}:${Date.now()}`, { plan: p.planId, priceMinor: p.priceMinor, appliesTo: "new buyers" });
      }
      return { result };
    },
  });
  approvals.register("refund", {
    permission: "finance",
    validate: async (pid, p) => {
      const inv = await invoices.get(pid, p.invoiceId);
      if (!inv || inv.kind !== "tax") throw fail(400, "Only a tax invoice can be refunded");
      const credited = await pool.query(`SELECT 1 FROM legal_invoices WHERE credit_for = $1`, [p.invoiceId]);
      if (credited.rowCount) throw fail(409, "This invoice already has a credit note");
    },
    execute: async (pid, p, approver) => {
      const inv = (await invoices.get(pid, p.invoiceId))!;
      const refunded = await invoices.refund(pid, inv.kbInvoiceId, approver, (kbPaymentId, amountMinor) => payments.refundAtProvider(pid, kbPaymentId, amountMinor));
      const cn = await invoices.creditNote(p.invoiceId, p.reason, approver); // the product tells the buyer (webhook)
      return { result: { refunded, creditNote: cn.number } };
    },
  });
  approvals.register("bank_transfer", {
    permission: "finance",
    execute: async (pid, p, approver) => ({ result: await payments.approveTransfer(pid, p.transferId, approver) }),
  });
  // API keys: made when INSA approves a team's app (developers.ts); the admin API below is used by INSA's test scripts.
  const validateKey = async (pid: string, p: any) => {
      if (!/^[\w .-]{2,60}$/.test(p.integrator ?? "")) throw fail(400, "Integrator name must be 2 to 60 letters, digits, spaces, dots or dashes");
      if (!Array.isArray(p.scopes) || !p.scopes.length || !p.scopes.every((s: string) => ALL_SCOPES.includes(s))) throw fail(400, "Choose at least one valid scope");
      if (p.callbackUrl && process.env.ALLOW_INSECURE_WEBHOOKS !== "true") {
        try { await assertSafeUrl(p.callbackUrl); } catch (e: any) { throw fail(400, "Webhook URL rejected: " + e.message); }
      }
    };
  const issueKey = async (pid: string, p: any) => {
      const { full, prefix, hash } = generateKey(p.env === "live" ? "live" : "sandbox");
      const id = randomUUID();
      await keys.add({ id, prefix, hash, integrator: p.integrator, projects: [pid], env: p.env === "live" ? "live" : "sandbox", scopes: p.scopes,
        ipAllowlist: p.ipAllowlist?.length ? p.ipAllowlist : undefined, rateLimitPerMin: p.rateLimitPerMin || undefined,
        expiresAt: p.expiresInDays ? new Date(Date.now() + p.expiresInDays * 86400_000).toISOString() : undefined, createdAt: new Date().toISOString() });
      const integ = await events.ensureIntegrator(pid, p.integrator);
      if (p.callbackUrl) await events.configureIntegrator(pid, integ.id, p.callbackUrl);
      return { result: { keyId: id, prefix, webhook: p.callbackUrl ?? null }, secret: full };
    };

  // ---------------------------------------------------------------------------------------------------------------
  // Products and plans
  // ---------------------------------------------------------------------------------------------------------------
  get("/admin/api/projects", "view", async () => projectService.list());
  post("/admin/api/projects", "products.manage", async (req) => {
    const out = await projectService.create(req.body ?? {});
    await audit.write(who(req), "product.created", "product:" + out?.id, out, out?.id);
    return out;
  }, 201);
  post("/admin/api/projects/:id/settings", "products.manage", async (req) => {
    const out = await projectService.updateSettings(req.params.id, req.body ?? {});
    await audit.write(who(req), "product.settings_changed", "product:" + req.params.id, req.body, req.params.id);
    return out;
  });

  const planView = async (req: FastifyRequest) => (await plans.list(project(req).id)).map((p) => planJson(p, project(req).cfg.currency));
  get("/admin/api/plans", "view", async (req) => planView(req));
  post("/admin/api/plans", "plans.manage", async (req) => {
    const b = req.body ?? {};
    const out = await plans.create(project(req).id, { planId: String(b.planId ?? ""), product: String(b.product ?? ""), billingPeriod: String(b.billingPeriod ?? ""),
      priceMinor: b.type === "usage" && (b.price === undefined || b.price === "") ? 0 : Math.round(Number(b.price) * 100), trialDays: Number(b.trialDays ?? 0), description: b.description,
      kind: b.type, minQuantity: b.minQuantity === undefined || b.minQuantity === "" ? undefined : Number(b.minQuantity), unit: b.unit || undefined,
      unitPriceMinor: b.unitPrice === undefined || b.unitPrice === "" ? null : Math.round(Number(b.unitPrice) * 100), features: b.features });
    await audit.write(who(req), "plan.created", "plan:" + b.planId, b, project(req).id);
    return out;
  }, 201);
  /** Price change: done at once (new buyers pay the new price; existing subscribers keep theirs). */
  post("/admin/api/plans/:id/price", "plans.manage", async (req) => {
    const priceMinor = Math.round(Number(req.body?.price) * 100);
    const plan = await plans.get(project(req).id, req.params.id);
    const summary = `Change price of ${req.params.id} from ${plan ? formatMoney(BigInt(plan.priceMinor)) : "?"} to ${formatMoney(BigInt(Number.isFinite(priceMinor) ? priceMinor : 0))} ${project(req).cfg.currency}`;
    return approvals.run(project(req).id, "price_change", { planId: req.params.id, priceMinor }, summary, String(req.body?.reason ?? ""), req.staff);
  });
  post("/admin/api/plans/:id/retire", "plans.manage", async (req) => {
    const out = await plans.setRetired(project(req).id, req.params.id, req.body?.retired !== false);
    await audit.write(who(req), req.body?.retired !== false ? "plan.retired" : "plan.unretired", "plan:" + req.params.id, undefined, project(req).id);
    return out;
  });

  // ---- grace policy (SUB-2/3) ----
  get("/admin/api/grace", "view", async (req) => grace.info(project(req).id));
  app.put("/admin/api/grace", { preHandler: guard("grace.manage") }, run(200, async (req) => grace.save(project(req).id, req.body, who(req))));

  // ---------------------------------------------------------------------------------------------------------------
  // Overview, dashboard, reports (ADM-4, ADM-5)
  // ---------------------------------------------------------------------------------------------------------------
  post("/admin/api/alerts/:id/dismiss", "support", async (req) => {
    if (!(await events.dismissAlert(project(req).id, req.params.id))) throw fail(404, "Alert not found");
    await audit.write(who(req), "alert.dismissed", "alert:" + req.params.id, undefined, project(req).id);
    return { dismissed: true };
  });
  get("/admin/api/overview", "view", async (req) => {
    const pid = project(req).id;
    const transfers = await pool.query(`SELECT count(*)::int AS n FROM bank_transfers WHERE project_id = $1 AND status = 'submitted'`, [pid]);
    return {
      project: pid, currency: project(req).cfg.currency,
      dashboard: await reports.dashboard(pid),
      apiKeys: keys.list().filter((k) => !k.revokedAt && k.projects.includes(pid)).length,
      delivery: await events.summary(pid), alerts: await events.openAlerts(pid),
      transfersToReview: transfers.rows[0].n,
    };
  });
  get("/admin/api/reports", "reports", async () => REPORTS);
  get("/admin/api/reports/:kind", "reports", async (req, reply) => {
    const kind = req.params.kind as ReportKind;
    if (!(kind in REPORTS)) throw fail(404, "Unknown report");
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const to = iso.test(req.query.to ?? "") ? req.query.to : new Date().toISOString().slice(0, 10);
    const from = iso.test(req.query.from ?? "") ? req.query.from : to.slice(0, 8) + "01";
    const { id, cfg } = project(req);
    const table = await reports.build(id, kind, from, to);
    await audit.write(who(req), "report.exported", "report:" + kind, { from, to, format: req.query.format ?? "json" }, id);
    const name = `${id}-${kind}-${from}-to-${to}`;
    if (req.query.format === "csv") return reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="${name}.csv"`).send(reports.toCsv(table));
    if (req.query.format === "pdf") return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `inline; filename="${name}.pdf"`).send(await reports.toPdf(table, cfg.name, from, to));
    return { ...table, from, to };
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Customers (support: SUB-4 extend grace, resend invoices, history)
  // ---------------------------------------------------------------------------------------------------------------
  /** Customers of one product with their main plan and billing stage (also used by the product team portal). */
  const listCustomers = async (pid: string) => {
    const cfg = projects[pid];
    const r = await kb.call(cfg, "GET", "/accounts/pagination?limit=100&accountWithBalance=true");
    const accounts = ((r.data as any[]) ?? []).slice().reverse();
    return Promise.all(accounts.map(async (a: any) => {
      const [bundles, overdue, ext] = await Promise.all([
        kb.call(cfg, "GET", `/accounts/${a.accountId}/bundles`), kb.call(cfg, "GET", `/accounts/${a.accountId}/overdue`), grace.activeExtension(a.accountId),
      ]);
      const sub = ((bundles.data as any[]) ?? []).flatMap((b) => b.subscriptions ?? []).filter((s: any) => s.productCategory === "BASE").pop();
      const raw: string = overdue.data?.name ?? "CLEAR";
      return {
        id: a.accountId, name: a.name, email: a.email, externalKey: a.externalKey, currency: a.currency,
        balance: a.accountBalance ?? 0, plan: sub ? await plans.resolveId(pid, sub.planName) : null, subscriptionState: sub?.state ?? null,
        phase: sub?.phaseType ?? null, stage: raw.includes("CLEAR") ? "CLEAR" : raw, graceExtendedUntil: ext?.until ?? null,
      };
    }));
  };
  get("/admin/api/customers", "view", async (req) => listCustomers(project(req).id));
  get("/admin/api/customers/:id", "view", async (req) => {
    const { id: pid, cfg } = project(req);
    if (!UUID.test(req.params.id)) throw fail(404, "Customer not found");
    const acc = await kb.call(cfg, "GET", `/accounts/${req.params.id}?accountWithBalance=true`);
    if (acc.status !== 200) throw fail(404, "Customer not found");
    const id = req.params.id;
    const [bundles, docs, tags, exts, cancels, hist, owner, checkouts] = await Promise.all([
      kb.call(cfg, "GET", `/accounts/${id}/bundles`),
      pool.query(`SELECT id, number, kind, total_minor, currency, issued_at FROM legal_invoices WHERE project_id = $1 AND kb_account_id = $2 ORDER BY issued_at DESC`, [pid, id]),
      pool.query(`SELECT tag, added_at FROM customer_tags WHERE kb_account_id = $1`, [id]),
      pool.query(`SELECT until, reason, by_whom, ended, created_at FROM grace_extensions WHERE kb_account_id = $1 ORDER BY id DESC`, [id]),
      pool.query(`SELECT kb_subscription_id, policy, reason, by_whom, at FROM cancellations WHERE kb_account_id = $1 ORDER BY id DESC`, [id]),
      pool.query(`SELECT actor, action, object, detail, at FROM audit_log WHERE object = $1 OR detail::text LIKE $2 ORDER BY id DESC LIMIT 100`, ["customer:" + id, "%" + id + "%"]),
      events.ownerOfAccount(id),
      pool.query(`SELECT channel, provider_ref, status, amount_minor, created_at, paid_at, last_error FROM checkouts WHERE kb_account_id = $1 ORDER BY created_at DESC LIMIT 50`, [id]),
    ]);
    return {
      id, name: acc.data.name, email: acc.data.email, balance: acc.data.accountBalance ?? 0, currency: acc.data.currency, integrator: owner?.name ?? null,
      subscriptions: await Promise.all(((bundles.data as any[]) ?? []).flatMap((b) => b.subscriptions ?? []).map(async (s: any) => ({ id: s.subscriptionId, ...(({ plan, type, quantity }) => ({ plan, type, quantity }))(await plans.describe(pid, s)), state: s.state, phase: s.phaseType, startDate: s.startDate, chargedThroughDate: s.chargedThroughDate }))),
      invoices: docs.rows.map((x) => ({ id: x.id, number: x.number, kind: x.kind, totalMinor: String(x.total_minor), currency: x.currency.trim(), issuedAt: x.issued_at })),
      tags: tags.rows, graceExtensions: exts.rows, cancellations: cancels.rows, history: hist.rows,
      payments: checkouts.rows.map((x) => ({ ...x, amount_minor: String(x.amount_minor) })),
    };
  });
  post("/admin/api/customers/:id/extend-grace", "support", async (req) => grace.extend(project(req).id, req.params.id, Number(req.body?.days), String(req.body?.reason ?? ""), who(req)));
  post("/admin/api/customers/:id/end-extension", "support", async (req) => { await grace.endExtension(project(req).id, req.params.id, who(req)); return { ended: true }; });

  // ---------------------------------------------------------------------------------------------------------------
  // Payments (PAY): Kill Bill payments, checkouts, bank transfers, reconciliation
  // ---------------------------------------------------------------------------------------------------------------
  const listPayments = async (pid: string) => {
    const r = await kb.call(projects[pid], "GET", "/payments/pagination?limit=100");
    return ((r.data as any[]) ?? []).slice().reverse().map((p) => {
      const t = (p.transactions ?? [])[p.transactions.length - 1] ?? {};
      return { id: p.paymentId, number: p.paymentNumber, accountId: p.accountId, amount: t.amount ?? p.purchasedAmount, currency: p.currency, status: t.status ?? "UNKNOWN", type: t.transactionType, date: t.effectiveDate, method: p.paymentExternalKey?.split(":")[0] ?? "" };
    });
  };
  get("/admin/api/payments", "view", async (req) => listPayments(project(req).id));
  get("/admin/api/payment-channels", "view", async () => payments.channels());
  get("/admin/api/checkouts", "view", async (req) => payments.list(project(req).id));
  get("/admin/api/provider-notifications", "view", async () => payments.notifications());
  get("/admin/api/bank-transfers", "view", async (req) => payments.listBankTransfers(project(req).id));
  get("/admin/api/bank-transfers/:id/proof", "finance", async (req, reply) => {
    const p = await payments.proof(project(req).id, req.params.id);
    if (!p) throw fail(404, "Not found");
    await audit.write(who(req), "bank_transfer.proof_viewed", "bank_transfer:" + req.params.id, undefined, project(req).id);
    return reply.header("Content-Type", p.proof_type).header("Content-Disposition", `inline; filename="${p.proof_name}"`).header("X-Content-Type-Options", "nosniff").send(p.proof);
  });
  /** A finance person checked the proof against the bank statement and confirms it: the invoice is paid at once. */
  const confirmTransfer = async (req: any) => {
    const pid = project(req).id;
    const summary = await payments.transferSummary(pid, req.params.id);
    await payments.markTransferInApproval(pid, req.params.id);
    try {
      return await approvals.run(pid, "bank_transfer", { transferId: req.params.id }, summary, String(req.body?.reason ?? ""), req.staff);
    } catch (e) {
      await pool.query(`UPDATE bank_transfers SET status = 'submitted' WHERE id = $1 AND status = 'in_approval'`, [req.params.id]);
      throw e;
    }
  };
  post("/admin/api/bank-transfers/:id/confirm", "finance", confirmTransfer);
  post("/admin/api/bank-transfers/:id/request-approval", "finance", confirmTransfer); // old name, same action
  post("/admin/api/bank-transfers/:id/reject", "finance", async (req) => {
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5) throw fail(400, "Give a reason of at least 5 characters");
    await payments.rejectTransfer(project(req).id, req.params.id);
    await audit.write(who(req), "bank_transfer.rejected", "bank_transfer:" + req.params.id, { reason }, project(req).id);
    return { rejected: true };
  });
  get("/admin/api/reconciliation", "view", async (req) => payments.reconciliationRuns(project(req).id));
  app.post("/admin/api/reconciliation", { preHandler: guard("finance"), bodyLimit: 5 * 1024 * 1024 }, run(201, async (req: any) =>
    payments.reconcile(project(req).id, String(req.body?.channel ?? ""), String(req.body?.csv ?? ""), who(req))));

  // ---------------------------------------------------------------------------------------------------------------
  // Legal invoices
  // ---------------------------------------------------------------------------------------------------------------
  get("/admin/api/invoices", "view", async (req) => {
    const pid = project(req).id;
    if (req.query.sync === "1") await invoices.syncProject(pid);
    return { invoices: (await invoices.list(pid)).map(toJson), integrity: await invoices.integrity() };
  });
  get("/admin/api/invoices/:id/pdf", "view", async (req, reply) => {
    const inv = await invoices.get(project(req).id, req.params.id);
    if (!inv) throw fail(404, "Invoice not found");
    return reply.header("Content-Type", "application/pdf").header("Content-Disposition", `inline; filename="${inv.number}.pdf"`).send(await renderInvoicePdf(inv));
  });
  /** A correction (no money moves) or a refund (money back + credit note): both done at once. */
  post("/admin/api/invoices/:id/credit-note", "finance", async (req, reply) => {
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 5 || reason.length > 300) throw fail(400, "Give a reason of 5 to 300 characters");
    const pid = project(req).id;
    const inv = await invoices.get(pid, req.params.id);
    if (!inv) throw fail(404, "Invoice not found");
    if (inv.kind !== "tax") throw fail(400, "Only a tax invoice can be credited");
    if (req.body?.refund) {
      const summary = `Refund ${formatMoney(inv.totalMinor)} ${inv.currency} on ${inv.number} (${inv.buyerName}) and issue a credit note`;
      const out = await approvals.run(pid, "refund", { invoiceId: inv.id, reason }, summary, reason, req.staff);
      reply.code(201);
      return { ...(out.result as object), refundedNow: true };
    }
    reply.code(201);
    return { ...toJson(await invoices.creditNote(req.params.id, reason, who(req))), refunded: 0 };
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Integrators, delivery, keys
  // ---------------------------------------------------------------------------------------------------------------
  get("/admin/api/integrators", "view", async (req) => {
    const pid = project(req).id;
    for (const k of keys.list()) if (k.projects.includes(pid)) await events.ensureIntegrator(pid, k.integrator);
    const list = await events.listIntegrators(pid);
    return list;
  });
  post("/admin/api/integrators", "integrators.manage", async (req) => {
    const name = String(req.body?.name ?? "").trim();
    if (!/^[\w .-]{2,60}$/.test(name)) throw fail(400, "Name must be 2 to 60 letters, digits, spaces, dots or dashes");
    const i = await events.ensureIntegrator(project(req).id, name);
    await audit.write(who(req), "integrator.created", "integrator:" + i.id, { name }, project(req).id);
    return { ...i, webhookSecret: undefined };
  }, 201);
  post("/admin/api/integrators/:id", "integrators.manage", async (req) => {
    const b = req.body ?? {};
    // Delivery is always by webhook. An empty URL pauses delivery: events wait until a URL is set.
    const url = (b.callbackUrl ?? "").trim() || null;
    if (url && process.env.ALLOW_INSECURE_WEBHOOKS !== "true") {
      try { await assertSafeUrl(url); } catch (e: any) { throw fail(400, "Webhook URL rejected: " + e.message); }
    }
    const email = (b.contactEmail ?? "").trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, "Contact email is not valid");
    const out = await events.configureIntegrator(project(req).id, req.params.id, url);
    if (!out) throw fail(404, "Integrator not found");
    await events.setContact(project(req).id, req.params.id, (b.contactName ?? "").trim().slice(0, 100) || null, email || null, b.requireSignature === true);
    await audit.write(who(req), "integrator.configured", "integrator:" + req.params.id, { url, contactEmail: email || null, requireSignature: b.requireSignature === true }, project(req).id);
    return { ...out, webhookSecret: undefined };
  });
  get("/admin/api/integrators/:id/secret", "integrators.manage", async (req) => {
    const secret = await events.revealSecret(project(req).id, req.params.id);
    if (!secret) throw fail(404, "Integrator not found");
    await audit.write(who(req), "integrator.secret_viewed", "integrator:" + req.params.id, undefined, project(req).id);
    return { webhookSecret: secret };
  });
  get("/admin/api/deliveries", "view", async (req) => events.deliveries(project(req).id));
  post("/admin/api/deliveries/:id/replay", "support", async (req) => {
    if (!(await events.replay(project(req).id, req.params.id))) throw fail(409, "Event not found or already acknowledged");
    await audit.write(who(req), "delivery.replayed", "event:" + req.params.id, undefined, project(req).id);
    return { queued: true };
  });

  get("/admin/api/keys", "view", async (req) => {
    const pid = project(req).id;
    const usage = await pool.query(`SELECT key_id, count(*)::int AS calls, count(*) FILTER (WHERE status >= 400)::int AS errors, max(at) AS last_used FROM api_calls WHERE project_id = $1 AND at > now() - interval '7 days' GROUP BY key_id`, [pid]);
    const byKey = new Map(usage.rows.map((u) => [u.key_id, u]));
    return { keys: keys.list().filter((k) => k.projects.includes(pid)).map((k) => ({ ...k, usage7d: byKey.get(k.id) ?? null })), scopes: ALL_SCOPES };
  });
  const keyRequest = (b: any) => {
    const ip = String(b.ipAllowlist ?? "").split(/[\s,]+/).filter(Boolean);
    if (!ip.every((x) => /^[0-9a-fA-F:.]{3,45}$/.test(x))) throw fail(400, "IP allowlist must be IP addresses separated by commas");
    const rate = b.rateLimitPerMin ? Number(b.rateLimitPerMin) : undefined;
    if (rate !== undefined && (!Number.isInteger(rate) || rate < 1 || rate > 10000)) throw fail(400, "Rate limit must be 1 to 10000 per minute");
    const days = b.expiresInDays ? Number(b.expiresInDays) : undefined;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 1095)) throw fail(400, "Expiry must be 1 to 1095 days");
    return { ipAllowlist: ip, rateLimitPerMin: rate, expiresInDays: days, scopes: Array.isArray(b.scopes) && b.scopes.length ? b.scopes : ALL_SCOPES };
  };
  /** Issues the key at once. The full key is in the reply and is never shown again. */
  post("/admin/api/keys", "keys.manage", async (req) => {
    const b = req.body ?? {};
    const integrator = String(b.integrator ?? "").trim();
    const env = b.env === "live" ? "live" : "sandbox";
    const extra = keyRequest(b);
    const callbackUrl = String(b.callbackUrl ?? "").trim() || undefined;
    const pid = project(req).id, payload = { integrator, env, ...extra, callbackUrl };
    await validateKey(pid, payload);
    const out = await issueKey(pid, payload);
    await audit.write(who(req), "key.issued", "key:" + out.result.prefix, { integrator, env, webhook: callbackUrl ?? null, reason: String(b.reason ?? "") || null }, pid);
    return { ...out.result, key: out.secret };
  }, 201);
  post("/admin/api/keys/:id/revoke", "keys.manage", async (req) => {
    const k = keys.get(req.params.id);
    if (!k || !k.projects.includes(project(req).id) || !(await keys.revoke(req.params.id))) throw fail(404, "Key not found");
    await audit.write(who(req), "key.revoked", "key:" + k.prefix, { integrator: k.integrator }, project(req).id);
    d.onKeyRevoked?.(k.id);
    return { revoked: true };
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Operations (operations.ts): tasks, jobs, API logs for the product chosen in Kaui
  // ---------------------------------------------------------------------------------------------------------------
  const { ops } = d;
  /** INSA > Operations > Health: every check with its detail (runs them now). */
  get("/admin/api/ops/health", "view", async () => {
    const checks = d.health ? await d.health.runChecks() : [];
    const alerts = await pool.query(`SELECT id, kind, message, created_at, emailed FROM alerts WHERE project_id IS NULL AND resolved_at IS NULL ORDER BY id DESC LIMIT 20`);
    return { at: new Date().toISOString(), checks, alerts: alerts.rows.map((a) => ({ id: String(a.id), kind: a.kind, message: a.message, createdAt: a.created_at, emailed: a.emailed })),
      emailTo: process.env.ALERT_EMAIL_TO && process.env.SMTP_URL ? process.env.ALERT_EMAIL_TO : null, monitorToken: !!process.env.HEALTH_TOKEN };
  });
  get("/admin/api/ops/tasks", "view", async (req) => ops.tasks(project(req).id, {}, "insa"));
  post("/admin/api/ops/tasks", "support", async (req) => {
    const out = await ops.addTask(project(req).id, "insa", req.body?.text, who(req));
    await audit.write(who(req), "task.added", "task:" + out.id, { text: String(req.body?.text ?? "").slice(0, 200) }, project(req).id);
    return out;
  }, 201);
  post("/admin/api/ops/tasks/:id/done", "support", async (req) => {
    await ops.doneTask(project(req).id, "insa", req.params.id, who(req));
    await audit.write(who(req), "task.done", "task:" + req.params.id, undefined, project(req).id);
    return { done: true };
  });
  get("/admin/api/ops/jobs", "view", async (req) => ops.jobs(project(req).id, {}));
  // Retry: sends the webhook NOW and answers with the result (same event; the try is added to its history).
  post("/admin/api/ops/webhooks/retry-all", "support", async (req) => {
    const out = await events.retryAllFailed(project(req).id, who(req), undefined, req.body?.appId ? String(req.body.appId) : undefined);
    await audit.write(who(req), "delivery.replayed_all", "integrator:" + (req.body?.appId ?? "all"), out, project(req).id);
    return out;
  });
  post("/admin/api/ops/webhooks/:id/retry", "support", async (req) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw Object.assign(new Error("Webhook not found"), { status: 404 });
    const out = await events.retryNow(project(req).id, req.params.id, who(req));
    if (!out) throw Object.assign(new Error("Webhook not found or already delivered"), { status: 404 });
    await audit.write(who(req), "delivery.replayed", "event:" + req.params.id, out, project(req).id);
    return out;
  });
  get("/admin/api/ops/webhooks/:id", "view", async (req) => {
    const out = await events.webhookDetails(project(req).id, req.params.id);
    if (!out) throw Object.assign(new Error("Webhook not found"), { status: 404 });
    return out;
  });
  post("/admin/api/ops/jobs/:id/retry", "support", async (req) => {
    await ops.retryJob(project(req).id, req.params.id);
    await audit.write(who(req), "job.retried", "job:" + req.params.id, undefined, project(req).id);
    return { queued: true };
  });
  get("/admin/api/ops/api-logs", "view", async (req) => ops.apiLogs(project(req).id, {}, { errors: req.query?.errors === "1", app: req.query?.app || undefined }));

  return { issueKey, validateKey, listCustomers, listPayments };
}
