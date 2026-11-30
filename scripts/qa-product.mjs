// The product the test scripts use: "QA lab" (id qa-lab), so tests never write into a real product's data (Debo,
// Erga, ...). Made once, with a paid monthly plan without trial, used by the tests. Hidden from product teams
// (internal), but teams in the tests still get a key for it through INSA's admin key.
//   import { qaProduct } from "./qa-product.mjs";  const pid = await qaProduct(GW, staffToken);
export const QA_PRODUCT = "qa-lab";
export async function qaProduct(GW, staffTok) {
  const h = { Authorization: "Bearer " + staffTok, "Content-Type": "application/json" };
  const list = await (await fetch(GW + "/admin/api/projects", { headers: h })).json();
  const has = (Array.isArray(list) ? list : list.projects ?? []).some((p) => p.id === QA_PRODUCT);
  if (!has) {
    const r = await fetch(GW + "/admin/api/projects", { method: "POST", headers: h,
      body: JSON.stringify({ id: QA_PRODUCT, name: "QA lab", invoiceCode: "QALAB", sellerName: "INSA - QA lab (tests only)", sellerTin: "0000000000" }) });
    if (r.status >= 300) throw new Error("could not create the QA product: " + r.status + " " + (await r.text()));
  }
  const plans = await (await fetch(`${GW}/admin/api/plans?project=${QA_PRODUCT}`, { headers: h })).json();
  if (!(Array.isArray(plans) ? plans : plans.plans ?? []).some((p) => (p.planId ?? p.plan) === "qa-monthly")) {
    const r = await fetch(`${GW}/admin/api/plans?project=${QA_PRODUCT}`, { method: "POST", headers: h,
      body: JSON.stringify({ planId: "qa-monthly", product: "QA lab", billingPeriod: "MONTHLY", price: 200, trialDays: 0, type: "flat", description: "Test plan" }) });
    if (r.status >= 300) throw new Error("could not create the QA plan: " + r.status + " " + (await r.text()));
  }
  return QA_PRODUCT;
}
