/**
 * Request limits (SRS INT-3), fixed one-minute or one-hour windows, kept in memory.
 *
 *  - /v1 (the integrator API): per API key, the key's rateLimitPerMin (default 120 a minute).
 *  - Any route with `config: { rateLimit: { max, timeWindow } }`: per caller and route. The caller is the API key, else the
 *    signed-in Kaui user (team and admin pages all come through the Kaui server, so the IP alone would make every team
 *    share one counter), else the bearer token or key presented, else the IP address.
 *
 * Over the limit: 429 {error: {code: "rate_limited"}} with Retry-After. Every limited answer has X-RateLimit-Limit,
 * X-RateLimit-Remaining and X-RateLimit-Reset. (The @fastify/rate-limit plugin was used before, but it only covers
 * routes declared after it has loaded, which here was none of them.)
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

type Window = { start: number; count: number };
export const windowMs = (w?: string | number) => (typeof w === "number" ? w : /hour/i.test(w ?? "") ? 3_600_000 : 60_000);

export class RateLimiter {
  private hits = new Map<string, Window>();
  constructor() { setInterval(() => this.sweep(), 60_000).unref(); }
  take(key: string, max: number, ms: number) {
    const now = Date.now();
    let w = this.hits.get(key);
    if (!w || now - w.start >= ms) { w = { start: now, count: 0 }; this.hits.set(key + "", w); }
    w.count++;
    return { ok: w.count <= max, remaining: Math.max(0, max - w.count), resetSec: Math.max(1, Math.ceil((w.start + ms - now) / 1000)), ms };
  }
  private sweep() { const now = Date.now(); for (const [k, w] of this.hits) if (now - w.start >= 3_600_000) this.hits.delete(k); }
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** preHandler hook: put it after the API-key check (so req.apiKey is known) and before the routes. */
export function rateLimitHook(limiter: RateLimiter, kauiSecret: () => string) {
  const caller = (req: FastifyRequest) => {
    const k = (req as any).apiKey as { id: string } | undefined;
    if (k) return "key:" + k.id;
    const user = req.headers["x-kaui-user"], secret = req.headers["x-kaui-secret"];
    if (typeof user === "string" && user && typeof secret === "string" && kauiSecret() && same(secret, kauiSecret())) return "user:" + user.toLowerCase();
    const cred = req.headers["x-api-key"] ?? req.headers.authorization;
    if (typeof cred === "string" && cred) return "cred:" + hash(cred);
    return "ip:" + req.ip;
  };
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const cfg = (req.routeOptions?.config as any)?.rateLimit as { max?: number; timeWindow?: string | number } | undefined;
    const apiKey = (req as any).apiKey as { rateLimitPerMin?: number } | undefined;
    let max: number, ms: number, key: string;
    if (cfg && typeof cfg.max === "number") { max = cfg.max; ms = windowMs(cfg.timeWindow); key = caller(req) + "|" + (req.routeOptions?.url ?? req.url); }
    else if (apiKey && req.url.startsWith("/v1/")) { max = apiKey.rateLimitPerMin ?? 120; ms = 60_000; key = caller(req); }
    else return;
    const r = limiter.take(key, max, ms);
    reply.header("X-RateLimit-Limit", max).header("X-RateLimit-Remaining", r.remaining).header("X-RateLimit-Reset", r.resetSec);
    if (r.ok) return;
    reply.header("Retry-After", r.resetSec);
    const per = ms >= 3_600_000 ? "an hour" : "a minute";
    return reply.code(429).send({ error: { code: "rate_limited", message: `Too many requests: the limit is ${max} ${per}. Try again in ${r.resetSec} seconds.` } });
  };
}
