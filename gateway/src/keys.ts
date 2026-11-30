import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { Pool } from "pg";

/** INT-2/INT-3: keys are shown once, stored only as SHA-256 hash, carry a prefix, scopes, expiry, IP allowlist. */
export interface ApiKeyRecord {
  id: string;
  prefix: string; // e.g. "birtu_test_ab12cd34"
  hash: string; // sha256 hex of the full key
  integrator: string;
  projects: string[]; // project ids this key may touch (PRJ-3)
  scopes: string[]; // e.g. ["plans:read","subscriptions:write"]
  env: "sandbox" | "live";
  ipAllowlist?: string[];
  rateLimitPerMin?: number;
  expiresAt?: string;
  revokedAt?: string;
  createdAt?: string;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function generateKey(env: "sandbox" | "live") {
  const prefix = `birtu_${env === "live" ? "live" : "test"}_${randomBytes(4).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  const full = `${prefix}.${secret}`;
  return { full, prefix, hash: sha256(full) };
}

/**
 * API keys, kept in the platform database (table api_keys; only the hash of a key is stored). The gateway keeps a
 * copy in memory so checking a key on every API call needs no database query; the copy is refreshed every 30 seconds
 * (so several gateway servers agree on revoked keys) and at once when an unknown key prefix shows up (a key made by
 * another server or by the issue-key command). Every change is written to the database first.
 *
 * Before 2026-11-24 keys lived in config/keys.json: on the first start that file is imported once and renamed.
 */
export class KeyStore {
  private keys: ApiKeyRecord[] = [];
  private lastLoad = 0;
  private timer?: NodeJS.Timeout;
  constructor(private pool: Pool, private legacyFile?: string) {}

  async init(log?: { info: (o: any, m?: string) => void }) {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS api_keys (
      id text PRIMARY KEY, prefix text NOT NULL UNIQUE, rec jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
    const n = (await this.pool.query(`SELECT count(*)::int AS n FROM api_keys`)).rows[0].n;
    if (!n && this.legacyFile && existsSync(this.legacyFile)) {
      const old: ApiKeyRecord[] = JSON.parse(readFileSync(this.legacyFile, "utf8"));
      for (const k of old) await this.save(k);
      renameSync(this.legacyFile, this.legacyFile + ".imported");
      log?.info({ keys: old.length, file: this.legacyFile + ".imported" }, "API keys moved from the JSON file into the database");
    }
    await this.reload();
  }
  /** Keeps the in-memory copy in step with the database (other gateway servers, the issue-key command). */
  startRefresh(ms = 30_000) { this.timer = setInterval(() => { this.reload().catch(() => undefined); }, ms); this.timer.unref(); }
  stop() { if (this.timer) clearInterval(this.timer); }

  async reload() {
    const r = await this.pool.query(`SELECT rec FROM api_keys ORDER BY rec->>'createdAt' NULLS FIRST, id`);
    this.keys = r.rows.map((x) => x.rec as ApiKeyRecord);
    this.lastLoad = Date.now();
  }
  private async save(rec: ApiKeyRecord) {
    await this.pool.query(`INSERT INTO api_keys (id, prefix, rec) VALUES ($1,$2,$3)
      ON CONFLICT (id) DO UPDATE SET rec = EXCLUDED.rec, updated_at = now()`, [rec.id, rec.prefix, JSON.stringify(rec)]);
  }
  private find(id: string) { return this.keys.find((x) => x.id === id); }

  async add(rec: ApiKeyRecord) {
    await this.save(rec);
    this.keys.push(rec);
  }
  /** Safe listing for the admin portal: never includes the hash. */
  list() {
    return this.keys.map(({ hash: _hash, ...rest }) => rest);
  }
  /** Changes expiry (key rotation overlap, INT-4). Only ever shortens. */
  async setExpiry(id: string, expiresAt: string): Promise<boolean> {
    const rec = this.find(id);
    if (!rec || rec.revokedAt) return false;
    const next = { ...rec };
    if (!next.expiresAt || new Date(next.expiresAt) > new Date(expiresAt)) next.expiresAt = expiresAt;
    await this.save(next);
    Object.assign(rec, next);
    return true;
  }
  /**
   * Roll key: a new key with the same app, product, scopes and limits. The old key keeps working for overlapMs
   * (0 = stops at once), then it expires. Returns the new key in full (shown once) or undefined if the old one is not active.
   */
  async roll(oldId: string, overlapMs: number) {
    const old = this.find(oldId);
    const now = Date.now();
    if (!old || old.revokedAt || (old.expiresAt && new Date(old.expiresAt).getTime() < now)) return undefined;
    const { full, prefix, hash } = generateKey(old.env);
    const fresh: ApiKeyRecord = { ...old, id: randomUUID(), prefix, hash, revokedAt: undefined, createdAt: new Date(now).toISOString() };
    const before = { ...old };
    if (overlapMs <= 0) before.revokedAt = new Date(now).toISOString();
    else {
      const until = new Date(now + overlapMs).toISOString();
      if (!before.expiresAt || new Date(before.expiresAt) > new Date(until)) before.expiresAt = until;
    }
    await this.save(fresh);
    await this.save(before);
    this.keys.push(fresh);
    Object.assign(old, before);
    return { id: fresh.id, prefix, full, oldUntil: before.revokedAt ?? before.expiresAt! };
  }
  get(id: string) { const r = this.find(id); if (!r) return undefined; const { hash: _h, ...rest } = r; return rest; }
  async revoke(id: string): Promise<boolean> {
    const rec = this.find(id);
    if (!rec || rec.revokedAt) return false;
    const next = { ...rec, revokedAt: new Date().toISOString() };
    await this.save(next);
    Object.assign(rec, next);
    return true;
  }
  /** Lookup by prefix, then constant-time hash compare. Returns undefined for unknown/revoked/expired. */
  async verify(presented: string): Promise<ApiKeyRecord | undefined> {
    const prefix = presented.split(".")[0];
    let rec = this.keys.find((k) => k.prefix === prefix);
    if (!rec && /^birtu_(live|test)_[0-9a-f]{8}$/.test(prefix) && Date.now() - this.lastLoad > 2000) {
      await this.reload(); // a key made by another gateway server or the issue-key command
      rec = this.keys.find((k) => k.prefix === prefix);
    }
    if (!rec || rec.revokedAt) return undefined;
    if (rec.expiresAt && new Date(rec.expiresAt) < new Date()) return undefined;
    const a = Buffer.from(sha256(presented), "hex");
    const b = Buffer.from(rec.hash, "hex");
    return a.length === b.length && timingSafeEqual(a, b) ? rec : undefined;
  }
}
