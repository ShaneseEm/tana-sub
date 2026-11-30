import { Pool } from "pg";
import { createHash } from "node:crypto";

/**
 * Immutable, tamper-evident audit log (SRS ADM-6, SEC-9).
 * Rows cannot be updated or deleted (database trigger). Each row also carries sha256(previous hash | row), computed
 * inside the database while holding a lock, so removing, editing or re-ordering any row breaks the chain and
 * verify() reports where.
 */
export interface AuditRow { id: string; actor: string; action: string; object: string; projectId: string | null; detail: unknown; at: Date; hash: string | null; }

export class AuditLog {
  constructor(private pool: Pool) {}

  async write(actor: string, action: string, object: string, detail?: unknown, projectId?: string) {
    await this.pool.query(`INSERT INTO audit_log (actor, action, object, detail, project_id) VALUES ($1,$2,$3,$4,$5)`,
      [actor, action, object, detail === undefined ? null : JSON.stringify(detail), projectId ?? null]);
  }

  async search(q: { actor?: string; object?: string; action?: string; from?: string; to?: string; projectId?: string; limit?: number }) {
    const where: string[] = [], vals: unknown[] = [];
    const add = (sql: string, v: unknown) => { vals.push(v); where.push(sql.replace("?", "$" + vals.length)); };
    if (q.actor) add("actor ILIKE ?", "%" + q.actor + "%");
    if (q.object) add("object ILIKE ?", "%" + q.object + "%");
    if (q.action) add("action ILIKE ?", "%" + q.action + "%");
    if (q.from && !isNaN(Date.parse(q.from))) add("at >= ?", new Date(q.from));
    if (q.to && !isNaN(Date.parse(q.to))) add("at < ?::date + 1", q.to);
    if (q.projectId) add("(project_id = ? OR project_id IS NULL)", q.projectId);
    vals.push(Math.min(Math.max(q.limit ?? 200, 1), 1000));
    const r = await this.pool.query(`SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT $${vals.length}`, vals);
    return r.rows.map((x): AuditRow => ({ id: x.id, actor: x.actor, action: x.action, object: x.object, projectId: x.project_id, detail: x.detail, at: x.at, hash: x.hash }));
  }

  /**
   * Walks the whole chain from the first hashed row and recomputes every hash. Rows written before the chain
   * existed (no hash) are counted but cannot be proven.
   */
  async verify() {
    const r = await this.pool.query(`SELECT id, prev_hash, hash, audit_payload(a) AS payload FROM audit_log a ORDER BY id`);
    const head = await this.pool.query(`SELECT hash FROM audit_head WHERE id = 1`);
    const byPrev = new Map<string, any>();
    let legacy = 0;
    for (const row of r.rows) {
      if (!row.hash) { legacy++; continue; }
      if (byPrev.has(row.prev_hash)) return { ok: false, legacyRows: legacy, checked: 0, problem: `two rows (${byPrev.get(row.prev_hash).id} and ${row.id}) claim the same predecessor` };
      byPrev.set(row.prev_hash, row);
    }
    let prev = "genesis", checked = 0;
    for (;;) {
      const row = byPrev.get(prev);
      if (!row) break;
      const want = createHash("sha256").update(prev + "|" + row.payload).digest("hex");
      if (want !== row.hash) return { ok: false, legacyRows: legacy, checked, problem: `row ${row.id} was changed after it was written` };
      prev = row.hash; checked++;
    }
    const hashed = r.rows.length - legacy;
    if (checked !== hashed) return { ok: false, legacyRows: legacy, checked, problem: `${hashed - checked} row(s) are not linked into the chain (a row was removed)` };
    if (hashed > 0 && head.rows[0].hash !== prev) return { ok: false, legacyRows: legacy, checked, problem: "the newest rows were removed (chain head does not match)" };
    return { ok: true, legacyRows: legacy, checked, problem: null };
  }
}
