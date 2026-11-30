import test from "node:test";
import assert from "node:assert/strict";
import { vat, vatFromGross, prorate, upgradeCharge, formatInvoiceNo, formatMoney } from "../src/billing";

test("vat 15% on 1,500.00 ETB", () => {
  assert.deepEqual(vat(150000n, 1500), { net: 150000n, vat: 22500n, total: 172500n });
});
test("vat rounds half up to the santim", () => {
  assert.equal(vat(1n, 1500).vat, 0n);   // 0.15 -> 0
  assert.equal(vat(10n, 1500).vat, 2n);  // 1.5 -> 2
});
test("vat-inclusive extraction keeps net+vat == gross", () => {
  for (const g of [1n, 99n, 172500n, 1234567n]) { const r = vatFromGross(g, 1500); assert.equal(r.net + r.vat, g); }
});
test("proration full and zero period", () => {
  assert.equal(prorate(150000n, 30, 30), 150000n);
  assert.equal(prorate(150000n, 0, 30), 0n);
  assert.equal(prorate(150000n, 15, 30), 75000n);
});
test("upgrade charge mid-cycle", () => {
  assert.equal(upgradeCharge(150000n, 1200000n, 15, 30), 525000n);
});
test("bad proration input throws", () => { assert.throws(() => prorate(1n, 31, 30)); });
test("invoice number + money format", () => {
  assert.equal(formatInvoiceNo("INV", 2026, 42n), "INV-2026-000042");
  assert.equal(formatMoney(12345678n), "123,456.78");
  assert.equal(formatMoney(-5n), "-0.05");
});
