/** Billing maths. Integer minor units only (1 ETB = 100 santim). No floating point in money paths. */

/** Half-up integer division for non-negative numerator/denominator. */
const divRound = (n: bigint, d: bigint) => (n * 2n + d) / (2n * d);

/** VAT on a net amount. rateBp in basis points (1500 = 15%). */
export function vat(netMinor: bigint, rateBp: number): { net: bigint; vat: bigint; total: bigint } {
  if (netMinor < 0n) throw new Error("negative net");
  const v = divRound(netMinor * BigInt(rateBp), 10_000n);
  return { net: netMinor, vat: v, total: netMinor + v };
}

/** Extract VAT from a VAT-inclusive gross price. */
export function vatFromGross(grossMinor: bigint, rateBp: number) {
  const net = divRound(grossMinor * 10_000n, 10_000n + BigInt(rateBp));
  return { net, vat: grossMinor - net, total: grossMinor };
}

/** Mid-cycle proration (INV-7): charge/credit for `daysLeft` of a `daysInPeriod` period. */
export function prorate(priceMinor: bigint, daysLeft: number, daysInPeriod: number): bigint {
  if (daysLeft < 0 || daysInPeriod <= 0 || daysLeft > daysInPeriod) throw new Error("bad period");
  return divRound(priceMinor * BigInt(daysLeft), BigInt(daysInPeriod));
}

/** Upgrade charge = prorated new plan minus prorated credit of the old plan. */
export function upgradeCharge(oldPrice: bigint, newPrice: bigint, daysLeft: number, daysInPeriod: number): bigint {
  return prorate(newPrice, daysLeft, daysInPeriod) - prorate(oldPrice, daysLeft, daysInPeriod);
}

/** Invoice number like INV-2026-000042. Allocation itself must happen in the DB txn (see invoice_series). */
export const formatInvoiceNo = (prefix: string, year: number, n: bigint) => `${prefix}-${year}-${n.toString().padStart(6, "0")}`;

/** Format minor units for display, e.g. 150000n -> "1,500.00". */
export function formatMoney(minor: bigint): string {
  const neg = minor < 0n, a = neg ? -minor : minor;
  const whole = (a / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${whole}.${(a % 100n).toString().padStart(2, "0")}`;
}
