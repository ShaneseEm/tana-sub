import { Pool } from "pg";
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import QRCode from "qrcode";
import { decrypt, encrypt } from "./crypto";

/**
 * Staff accounts for the admin portal (SRS ADM-1, SEC-1).
 *  - password stored as scrypt hash, never in clear
 *  - two-factor authentication (TOTP, RFC 6238) is mandatory: a user cannot get a session before enrolling
 *  - 5 wrong attempts lock the account for 15 minutes; every attempt is audited
 *  - sessions expire after 30 minutes idle and 8 hours at most
 *  - four roles with least-privilege permissions
 */
export type Role = "super_admin" | "finance" | "support" | "auditor";
export const ROLES: Role[] = ["super_admin", "finance", "support", "auditor"];

/** What each role may do. "view" is read access to operational screens; auditors get nothing that writes. */
export const PERMISSIONS: Record<Role, string[]> = {
  super_admin: ["view", "audit", "reports", "products.manage", "plans.manage", "keys.manage", "integrators.manage", "users.manage",
    "finance", "support", "grace.manage", "approve"],
  finance: ["view", "reports", "plans.manage", "finance", "approve"],
  support: ["view", "support"],
  auditor: ["view", "audit", "reports"],
};
export const can = (role: Role, perm: string) => PERMISSIONS[role]?.includes(perm) ?? false;

export interface Session { token: string; userId: string; username: string; name: string; role: Role; idleUntil: number; hardUntil: number; }
export interface StaffUser { id: string; username: string; displayName: string; role: Role; totpEnrolled: boolean; disabled: boolean; lockedUntil: Date | null; createdAt: Date; }

const IDLE_MS = 30 * 60 * 1000, HARD_MS = 8 * 60 * 60 * 1000;
const MAX_FAILS = 5, LOCK_MS = 15 * 60 * 1000;
export const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/;
const fail = (status: number, message: string, code = "failed") => Object.assign(new Error(message), { status, code });

// ---- password hashing ----
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt") return false;
  const want = Buffer.from(hash, "base64");
  const got = scryptSync(password, Buffer.from(salt, "base64"), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return timingSafeEqual(want, got);
}
export function passwordProblem(pw: string): string | null {
  if (pw.length < 12) return "Password must be at least 12 characters";
  if (pw.length > 200) return "Password is too long";
  if (!/[a-z]/i.test(pw) || !/[0-9]/.test(pw)) return "Password must contain letters and digits";
  return null;
}

// ---- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ----
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, "").toUpperCase().replace(/\s/g, "");
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("bad base32");
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
export function totpAt(secretB32: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secretB32)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}
/** Returns the matching time step (one step of clock drift either way), or null. */
export function verifyTotp(secretB32: string, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / 30_000);
  for (const s of [step, step - 1, step + 1]) {
    const a = Buffer.from(totpAt(secretB32, s)), b = Buffer.from(code);
    if (timingSafeEqual(a, b)) return s;
  }
  return null;
}

/** DEMO ONLY (DEV_SHOW_OTP=true): the current code is sent to the screen so the platform can be tried without a phone. */
/** Shared secret between Kaui's server and the gateway. The development default is refused in production. */
export const KAUI_DEV_SECRET = "dev-kaui-gateway-secret";
export const kauiSecret = () => process.env.KAUI_GATEWAY_SECRET || KAUI_DEV_SECRET;

export const demoMode = () => process.env.DEV_SHOW_OTP === "true";
const demoCode = (secret: string) => (demoMode() ? { devCode: totpAt(secret, Math.floor(Date.now() / 30_000)) } : {});
export const DEMO_PASSWORD = "Demo-password-1";

const userFromRow = (r: any): StaffUser => ({ id: r.id, username: r.username, displayName: r.display_name, role: r.role, totpEnrolled: r.totp_enrolled,
  disabled: r.disabled, lockedUntil: r.locked_until, createdAt: r.created_at });

export class StaffService {
  private sessions = new Map<string, Session>();
  constructor(private pool: Pool, private audit: (actor: string, action: string, object: string, detail?: unknown) => Promise<void>) {}

  /** First start: creates the first super admin from ADMIN_USER / ADMIN_PASSWORD. 2FA is enrolled at first sign-in. */
  async bootstrap(log: { warn: (m: string) => void }) {
    if (demoMode()) {
      // Demo staff, one per role, so the roles can be tried. Never in production.
      for (const [username, name, role] of [["finance", "Demo finance", "finance"], ["support", "Demo support", "support"], ["auditor", "Demo auditor", "auditor"]]) {
        await this.pool.query(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING`,
          [username, name, role, hashPassword(DEMO_PASSWORD)]);
      }
      log.warn(`DEMO MODE: sign-in codes are shown on screen and demo staff exist (finance, support, auditor / ${DEMO_PASSWORD}). Never use this on a real server.`);
    }
    const r = await this.pool.query(`SELECT count(*)::int AS n FROM staff_users WHERE role = 'super_admin'`);
    if (r.rows[0].n > 0) return;
    const username = (process.env.ADMIN_USER ?? "admin").toLowerCase();
    const password = process.env.ADMIN_PASSWORD ?? "password";
    await this.pool.query(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ($1,$2,'super_admin',$3)`,
      [username, "Platform owner", hashPassword(password)]);
    await this.audit("system", "staff.bootstrap", "staff:" + username, { role: "super_admin" });
    if (!process.env.ADMIN_PASSWORD) log.warn(`Created the first super admin "${username}" with the development password. Sign in, enrol 2FA and change it.`);
  }

  /**
   * Sign-in. Returns a session, or tells the client what is still needed:
   *  { step: "enroll", secret, otpauthUri, qr } the first time (scan, then send a code),
   *  { step: "code" } when the user has 2FA and no code was sent.
   */
  async login(usernameRaw: string, password: string, code: string | undefined, ip: string) {
    const username = usernameRaw.trim().toLowerCase();
    const r = await this.pool.query(`SELECT * FROM staff_users WHERE username = $1`, [username]);
    const row = r.rows[0];
    // Same answer and similar work for unknown users, so usernames cannot be probed.
    if (!row) { checkPassword(password, hashPassword("dummy-password-1")); throw fail(401, "Wrong username, password or code", "bad_credentials"); }
    if (row.disabled) throw fail(401, "Wrong username, password or code", "bad_credentials");
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
      throw fail(423, "Too many failed attempts. The account is locked until " + new Date(row.locked_until).toLocaleTimeString() + ".", "locked");
    }
    const failed = async (why: string) => {
      const u = await this.pool.query(
        `UPDATE staff_users SET failed_logins = failed_logins + 1,
           locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + ($3 || ' milliseconds')::interval ELSE locked_until END
         WHERE id = $1 RETURNING failed_logins`, [row.id, MAX_FAILS, String(LOCK_MS)]);
      const locked = u.rows[0].failed_logins >= MAX_FAILS;
      if (locked) await this.pool.query(`UPDATE staff_users SET failed_logins = 0 WHERE id = $1`, [row.id]);
      await this.audit(username, locked ? "staff.locked" : "staff.login_failed", "staff:" + username, { why, ip });
      throw fail(locked ? 423 : 401, locked ? "Too many failed attempts. The account is locked for 15 minutes." : "Wrong username, password or code", locked ? "locked" : "bad_credentials");
    };
    if (!checkPassword(password, row.password_hash)) return failed("password");

    if (!row.totp_enrolled) {
      let secret = row.totp_secret ? decrypt(row.totp_secret) : null;
      if (!secret) {
        secret = base32Encode(randomBytes(20));
        await this.pool.query(`UPDATE staff_users SET totp_secret = $2 WHERE id = $1`, [row.id, encrypt(secret)]);
      }
      if (!code) {
        const otpauthUri = `otpauth://totp/${encodeURIComponent("Tana:" + username)}?secret=${secret}&issuer=${encodeURIComponent("Tana")}&digits=6&period=30`;
        return { step: "enroll" as const, secret, otpauthUri, qr: await QRCode.toDataURL(otpauthUri, { margin: 1, width: 220 }), ...demoCode(secret) };
      }
      const s = verifyTotp(secret, code);
      if (s === null) return failed("enrol code");
      await this.pool.query(`UPDATE staff_users SET totp_enrolled = true, last_totp_step = $2, failed_logins = 0, locked_until = NULL WHERE id = $1`, [row.id, s]);
      await this.audit(username, "staff.2fa_enrolled", "staff:" + username, { ip });
    } else {
      if (!code) return { step: "code" as const, ...demoCode(decrypt(row.totp_secret)) };
      const s = verifyTotp(decrypt(row.totp_secret), code);
      if (s === null) return failed("code");
      // A code can be used once (stops a shoulder-surfed code being replayed within its 30 s window).
      const used = await this.pool.query(`UPDATE staff_users SET last_totp_step = $2, failed_logins = 0, locked_until = NULL WHERE id = $1 AND last_totp_step < $2`, [row.id, s]);
      if (!used.rowCount) return failed("code reused");
    }
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const session: Session = { token, userId: row.id, username, name: row.display_name, role: row.role, idleUntil: now + IDLE_MS, hardUntil: now + HARD_MS };
    this.sessions.set(createHash("sha256").update(token).digest("hex"), session);
    await this.audit(username, "staff.login", "staff:" + username, { ip });
    return { step: "done" as const, token, user: { username, name: row.display_name, role: row.role as Role, permissions: PERMISSIONS[row.role as Role] } };
  }

  session(token: string): Session | undefined {
    if (!token) return undefined;
    const key = createHash("sha256").update(token).digest("hex");
    const s = this.sessions.get(key);
    const now = Date.now();
    if (!s || s.idleUntil < now || s.hardUntil < now) { this.sessions.delete(key); return undefined; }
    s.idleUntil = now + IDLE_MS;
    return s;
  }
  async logout(token: string) {
    const key = createHash("sha256").update(token).digest("hex");
    const s = this.sessions.get(key);
    this.sessions.delete(key);
    if (s) await this.audit(s.username, "staff.logout", "staff:" + s.username);
  }
  /** Ends every session of a user (after a role change, disable or password reset). */
  private dropSessions(userId: string) { for (const [k, s] of this.sessions) if (s.userId === userId) this.sessions.delete(k); }

  /**
   * Staff signed in to Kaui (the INSA admin console). Kaui's INSA pages call the gateway through Kaui's own server,
   * which adds the shared secret KAUI_GATEWAY_SECRET and the Kaui username. The role comes from the staff list
   * (same username); a Kaui user who is not on it, or is disabled, gets nothing.
   */
  async fromKaui(headers: Record<string, unknown>): Promise<Session | undefined> {
    const secret = kauiSecret();
    const got = String(headers["x-kaui-secret"] ?? ""), user = String(headers["x-kaui-user"] ?? "").trim().toLowerCase();
    if (!got || !user) return undefined;
    const a = createHash("sha256").update(got).digest(), b = createHash("sha256").update(secret).digest();
    if (!timingSafeEqual(a, b)) return undefined;
    const r = await this.pool.query(`SELECT * FROM staff_users WHERE username = $1 AND NOT disabled`, [user]);
    if (!r.rowCount) throw fail(403, `Kaui user "${user}" is not on the staff list. A super admin adds them in Admin > Staff.`, "not_staff");
    const u = r.rows[0], now = Date.now();
    return { token: "", userId: u.id, username: u.username, name: u.display_name, role: u.role, idleUntil: now + IDLE_MS, hardUntil: now + HARD_MS };
  }

  async list(): Promise<StaffUser[]> {
    const r = await this.pool.query(`SELECT * FROM staff_users ORDER BY username`);
    return r.rows.map(userFromRow);
  }
  async create(actor: string, input: { username?: string; displayName?: string; role?: string; password?: string }) {
    const username = (input.username ?? "").trim().toLowerCase();
    if (!USERNAME.test(username)) throw fail(400, "Username must be 3 to 32 lowercase letters, digits, dots, dashes or underscores, starting with a letter");
    const displayName = (input.displayName ?? "").trim();
    if (displayName.length < 2 || displayName.length > 80) throw fail(400, "Name must be 2 to 80 characters");
    if (!ROLES.includes(input.role as Role)) throw fail(400, "Unknown role");
    // No password: the person signs in through Kaui only (a random, unknown password is stored).
    if (!input.password) input.password = randomBytes(24).toString("base64url") + "a1";
    const problem = passwordProblem(input.password);
    if (problem) throw fail(400, problem);
    try {
      const r = await this.pool.query(`INSERT INTO staff_users (username, display_name, role, password_hash) VALUES ($1,$2,$3,$4) RETURNING *`,
        [username, displayName, input.role, hashPassword(input.password!)]);
      await this.audit(actor, "staff.created", "staff:" + username, { role: input.role });
      return userFromRow(r.rows[0]);
    } catch (e: any) {
      if (e.code === "23505") throw fail(409, "That username is taken");
      throw e;
    }
  }
  async update(actor: string, id: string, input: { role?: string; disabled?: boolean; password?: string; reset2fa?: boolean }) {
    const r = await this.pool.query(`SELECT * FROM staff_users WHERE id = $1`, [id]);
    if (!r.rowCount) throw fail(404, "User not found");
    const u = r.rows[0];
    if (u.username === actor && (input.disabled || (input.role && input.role !== u.role))) throw fail(400, "You cannot disable yourself or change your own role");
    if (input.role !== undefined && !ROLES.includes(input.role as Role)) throw fail(400, "Unknown role");
    if (input.password !== undefined) { const p = passwordProblem(input.password); if (p) throw fail(400, p); }
    // Never leave the platform without an active super admin.
    if ((input.disabled || (input.role && input.role !== "super_admin")) && u.role === "super_admin") {
      const n = await this.pool.query(`SELECT count(*)::int AS n FROM staff_users WHERE role = 'super_admin' AND NOT disabled AND id <> $1`, [id]);
      if (n.rows[0].n === 0) throw fail(400, "This is the last active super admin");
    }
    await this.pool.query(
      `UPDATE staff_users SET role = coalesce($2, role), disabled = coalesce($3, disabled), password_hash = coalesce($4, password_hash),
         totp_enrolled = CASE WHEN $5 THEN false ELSE totp_enrolled END, totp_secret = CASE WHEN $5 THEN NULL ELSE totp_secret END,
         failed_logins = 0, locked_until = NULL WHERE id = $1`,
      [id, input.role ?? null, input.disabled ?? null, input.password ? hashPassword(input.password) : null, input.reset2fa === true]);
    this.dropSessions(id);
    await this.audit(actor, "staff.updated", "staff:" + u.username,
      { role: input.role, disabled: input.disabled, passwordChanged: !!input.password, reset2fa: !!input.reset2fa });
  }
}
