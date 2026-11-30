import test from "node:test";
import assert from "node:assert/strict";
import { sign, verifySignature, nextDelaySec, isPrivateIp, assertSafeUrl } from "../src/delivery";

test("signature roundtrip, tamper and skew", () => {
  const ts = Math.floor(Date.now() / 1000), body = '{"a":1}';
  const sig = sign("s3cret", ts, body);
  assert.ok(verifySignature("s3cret", ts, body, sig));
  assert.ok(!verifySignature("s3cret", ts, '{"a":2}', sig));
  assert.ok(!verifySignature("wrong", ts, body, sig));
  assert.ok(!verifySignature("s3cret", ts - 3600, body, sign("s3cret", ts - 3600, body)));
});
test("backoff grows, caps, then gives up", () => {
  assert.equal(nextDelaySec(1), 30);
  assert.equal(nextDelaySec(3), 120);
  assert.equal(nextDelaySec(11), 6 * 3600);
  assert.equal(nextDelaySec(12), null);
});
test("private ranges blocked", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fd00::1"]) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ["8.8.8.8", "196.188.0.1"]) assert.ok(!isPrivateIp(ip), ip);
});
test("ssrf guard rejects http and internal hosts", async () => {
  await assert.rejects(assertSafeUrl("http://example.com/hook"));
  await assert.rejects(assertSafeUrl("https://127.0.0.1/hook"));
  await assert.rejects(assertSafeUrl("https://169.254.169.254/latest"));
});
