import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { encrypt, decrypt, isEncrypted } from "../src/crypto";
import { postPinned, resolveSafe, deliverWebhook } from "../src/delivery";

test("secrets are encrypted at rest and round-trip", () => {
  const stored = encrypt("whsec_example");
  assert.ok(isEncrypted(stored));
  assert.ok(!stored.includes("whsec_example"));
  assert.equal(decrypt(stored), "whsec_example");
  assert.notEqual(encrypt("whsec_example"), stored); // fresh IV every time
});
test("tampered ciphertext is rejected, not silently decrypted", () => {
  const parts = encrypt("whsec_example").split(":");
  const data = Buffer.from(parts[4], "base64"); data[0] ^= 1; parts[4] = data.toString("base64");
  assert.throws(() => decrypt(parts.join(":")));
});
test("legacy plaintext values still read (they are re-encrypted at startup)", () => {
  assert.equal(decrypt("whsec_plain"), "whsec_plain");
});

test("connection goes to the pinned address, not to whatever the name resolves to", async () => {
  const server = createServer((req, res) => { res.writeHead(204); res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    // "pinned.invalid" does not resolve at all; the request can only succeed if the pin is used.
    const status = await postPinned(new URL(`http://pinned.invalid:${port}/hook`), { address: "127.0.0.1", family: 4 }, { "Content-Type": "application/json" }, "{}");
    assert.equal(status, 204);
    await assert.rejects(postPinned(new URL(`http://pinned.invalid:${port}/hook`), undefined, {}, "{}", 3000));
  } finally {
    server.close();
  }
});
test("redirects are not followed", async () => {
  let hits = 0;
  const server = createServer((req, res) => { hits++; res.writeHead(302, { Location: "http://127.0.0.1:1/internal" }); res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const r = await deliverWebhook(`http://127.0.0.1:${port}/hook`, "s", { id: "e1", type: "t", payload: {} }, { allowInsecure: true });
    assert.deepEqual(r, { ok: false, status: 302 });
    assert.equal(hits, 1);
  } finally {
    server.close();
  }
});
test("private and non-https targets are refused before any connection", async () => {
  await assert.rejects(resolveSafe("https://10.0.0.1/x"));
  await assert.rejects(resolveSafe("https://[::1]/x"));
  await assert.rejects(resolveSafe("http://example.com/x"));
  const r = await deliverWebhook("https://169.254.169.254/latest", "s", { id: "e1", type: "t", payload: {} });
  assert.equal(r.ok, false);
});
