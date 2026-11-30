import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Field-level encryption for secrets stored in the database (SEC-7): AES-256-GCM, random 96-bit IV per value.
 * The key comes from DATA_KEY (base64, 32 bytes) and must live in a vault, never in the repository.
 * Without DATA_KEY a fixed development key is used, which protects nothing: set it before real use.
 */
const PREFIX = "enc:v1:";
export const usingDevKey = !process.env.DATA_KEY;

function key(): Buffer {
  if (process.env.DATA_KEY) {
    const k = Buffer.from(process.env.DATA_KEY, "base64");
    if (k.length !== 32) throw new Error("DATA_KEY must be 32 bytes, base64 encoded");
    return k;
  }
  return createHash("sha256").update("birtu-bill-development-key-not-secret").digest();
}

export const isEncrypted = (value: string) => value.startsWith(PREFIX);

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(":");
}

/** Throws if the value was tampered with or encrypted under a different key. */
export function decrypt(stored: string): string {
  if (!isEncrypted(stored)) return stored; // legacy plaintext row, re-encrypted at startup
  const [iv, tag, data] = stored.slice(PREFIX.length).split(":").map((p) => Buffer.from(p, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
