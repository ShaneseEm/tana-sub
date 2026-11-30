import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalogXml, checkFeatures, mergeFeatures, priceOverride, quantityFor, Plan } from "../src/plans";

const plan = (p: Partial<Plan>): Plan => ({ planId: "x", product: "X", billingPeriod: "MONTHLY", priceMinor: 10000, trialDays: 0, description: null, retired: false,
  kind: "flat", minQuantity: 1, unit: null, unitPriceMinor: null, features: {}, ...p });

test("catalog: add-ons are ADD_ON products offered on every main product; pay-per-use gets a usage block", () => {
  const xml = buildCatalogXml("debo", "ETB", [
    plan({ planId: "business", product: "Business", kind: "per_user", priceMinor: 15000, minQuantity: 50, unit: "users" }),
    plan({ planId: "bridge", product: "Extra bridge", kind: "addon", priceMinor: 50000 }),
    plan({ planId: "scan-pay", product: "Scan", kind: "usage", priceMinor: 0, unit: "scans", unitPriceMinor: 200 }),
  ], new Date("2026-01-01T00:00:00Z"));
  assert.match(xml, /<product name="Extra-bridge"><category>ADD_ON<\/category><\/product>/);
  assert.match(xml, /<product name="Business"><category>BASE<\/category><available><addonProduct>Extra-bridge<\/addonProduct><\/available><\/product>/);
  assert.match(xml, /<units><unit name="scans"\/><\/units>/);
  assert.match(xml, /<usage name="scan-pay-usage" billingMode="IN_ARREAR" usageType="CONSUMABLE">/);
  assert.match(xml, /<unit>scans<\/unit><size>1<\/size><prices><price><currency>ETB<\/currency><value>2.00<\/value>/);
  // no fixed fee: no recurring section for that plan
  const scan = xml.slice(xml.indexOf('<plan name="scan-pay">'), xml.indexOf("</plan>", xml.indexOf('<plan name="scan-pay">')));
  assert.doesNotMatch(scan, /<recurring>/);
});

test("per-user price is price x users, with the plan's minimum", () => {
  const p = plan({ kind: "per_user", priceMinor: 15000, minQuantity: 50, unit: "users" });
  assert.equal(quantityFor(p, undefined), 50);
  assert.equal(quantityFor(p, 120), 120);
  assert.throws(() => quantityFor(p, 10), /at least 50 users/);
  assert.throws(() => quantityFor(p, 2.5), /whole number/);
  assert.deepEqual(priceOverride(p, 120), [{ phaseType: "EVERGREEN", recurringPrice: 18000 }]);
  assert.equal(priceOverride(plan({}), 1), undefined);
  assert.throws(() => quantityFor(plan({}), 3), /one fixed price/);
});

test("features: base plan plus add-ons times quantity", () => {
  const f = mergeFeatures([
    { features: { max_participants: 200, recording: false, tier: "standard" }, quantity: 200, addon: false },
    { features: { max_participants: 100, recording: true }, quantity: 2, addon: true },
  ]);
  assert.deepEqual(f, { max_participants: 400, recording: true, tier: "standard" });
  assert.throws(() => checkFeatures({ "Max Users": 1 }), /lowercase/);
  assert.throws(() => checkFeatures([1]), /object/);
  assert.deepEqual(checkFeatures({ max_users: 5, ai: true }), { max_users: 5, ai: true });
});
