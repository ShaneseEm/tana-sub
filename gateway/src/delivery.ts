import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";

/** DLV-2: HMAC-SHA256 over "<timestamp>.<body>". Receiver recomputes and checks timestamp skew. */
export function sign(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function verifySignature(secret: string, timestamp: number, body: string, sig: string, maxSkewSec = 300): boolean {
  if (Math.abs(Date.now() / 1000 - timestamp) > maxSkewSec) return false;
  const a = Buffer.from(sign(secret, timestamp, body), "hex"), b = Buffer.from(sig, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Exponential backoff with cap: 30s, 1m, 2m, 4m ... max 6h. Returns null after maxAttempts (flag for admin, PRV-4). */
export function nextDelaySec(attempt: number, maxAttempts = 12, baseSec = 30): number | null {
  return attempt >= maxAttempts ? null : Math.min(baseSec * 2 ** (attempt - 1), 6 * 3600);
}

/** DLV-4 SSRF guard: https only, no private/loopback/link-local targets (checked on the resolved IPs). */
export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const l = ip.toLowerCase();
    if (l.startsWith("::ffff:")) return isPrivateIp(l.slice(7));
    return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/**
 * Resolves the callback host once, rejects it if ANY address is private, and returns the address the connection
 * will be pinned to. Pinning closes DNS rebinding: the name cannot resolve to something else between the check
 * and the connect, because the connect never resolves it again.
 */
export async function resolveSafe(raw: string): Promise<{ url: URL; address: string; family: number }> {
  const u = new URL(raw);
  if (u.protocol !== "https:") throw new Error("callback must be https");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addrs.length || addrs.some((x) => isPrivateIp(x.address))) throw new Error("callback resolves to a private address");
  return { url: u, address: addrs[0].address, family: addrs[0].family };
}

export async function assertSafeUrl(raw: string): Promise<URL> {
  return (await resolveSafe(raw)).url;
}

export interface DeliveryResult { ok: boolean; status?: number; error?: string }

/** POST without following redirects. When `pin` is given the socket connects to that address, whatever DNS says now. */
export function postPinned(url: URL, pin: { address: string; family: number } | undefined, headers: Record<string, string>, body: string, timeoutMs = 10_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send({
      method: "POST", hostname: url.hostname.replace(/^\[|\]$/g, ""), port: url.port || undefined, path: url.pathname + url.search,
      headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) }, timeout: timeoutMs,
      agent: false, // no connection reuse: every delivery connects to the address that was just checked
      lookup: pin ? (((_host: string, options: any, cb: any) => (options?.all ? cb(null, [pin]) : cb(null, pin.address, pin.family))) as any) : undefined,
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

/** One delivery attempt: signed, pinned to the checked address, redirects not followed (DLV-4). */
export async function deliverWebhook(url: string, secret: string, event: { id: string; type: string; payload: unknown },
                                     opts: { allowInsecure?: boolean } = {}): Promise<DeliveryResult> {
  try {
    // allowInsecure skips the https and private-address checks. It exists only for local development receivers.
    const target = opts.allowInsecure ? { url: new URL(url), pin: undefined } : await resolveSafe(url).then((r) => ({ url: r.url, pin: { address: r.address, family: r.family } }));
    const body = JSON.stringify({ id: event.id, type: event.type, data: event.payload });
    const ts = Math.floor(Date.now() / 1000);
    const status = await postPinned(target.url, target.pin,
      { "Content-Type": "application/json", "X-Event-Id": event.id, "X-Timestamp": String(ts), "X-Signature": `sha256=${sign(secret, ts, body)}` }, body);
    return { ok: status >= 200 && status < 300, status };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
