import { Pool } from "pg";
import { AuditLog } from "./audit";
import { can, Role } from "./staff";

/**
 * Sensitive actions: refunds, price changes, confirming a bank transfer. One person with the right permission does
 * them (no second approver, by the product owner's choice). run() checks, carries the action out at once and writes
 * it to the audit log. A database lock per action and target stops two clicks at the same moment from doing it twice.
 */
export interface ActionHandler {
  /** Permission the person needs. */
  permission: string;
  /** Checks before acting; throws to refuse. */
  validate?: (projectId: string, payload: any) => Promise<void>;
  /** Carries out the action. */
  execute: (projectId: string, payload: any, by: string) => Promise<{ result: unknown }>;
}

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });

export class ApprovalService {
  private handlers = new Map<string, ActionHandler>();
  constructor(private pool: Pool, private audit: AuditLog) {}

  register(action: string, h: ActionHandler) { this.handlers.set(action, h); }

  /** Carries out the action now. Throws (and changes nothing) if a check fails. */
  async run(projectId: string, action: string, payload: any, summary: string, reason: string, by: { username: string; role?: Role }) {
    const h = this.handlers.get(action);
    if (!h) throw fail(400, "Unknown action");
    if (by.role && !can(by.role, h.permission)) throw fail(403, "Your role does not allow this");
    const why = (reason ?? "").trim();
    if (why.length > 500) throw fail(400, "Reason must be at most 500 characters");
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [projectId + ":" + action + ":" + JSON.stringify(payload)]);
      await h.validate?.(projectId, payload);
      const { result } = await h.execute(projectId, payload, by.username);
      await c.query("COMMIT");
      await this.audit.write(by.username, action + ".done", action + ":" + projectId, { summary, reason: why || null, result }, projectId);
      return { status: "done", result };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
}
