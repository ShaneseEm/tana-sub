import { ProjectCfg } from "./kb";

/**
 * Keeps Kaui (the INSA admin console, port 9090) in step with Tana: every product is a Kill Bill tenant, and
 * Kaui only shows tenants it was told about. This signs in to Kaui as its admin and submits Kaui's own
 * "configure tenant" form for each product, exactly as a person would in Kaui > Tenants. Kaui skips products it
 * already knows. Products made by INSA's automatic tests (internal) are not shown. Best effort: if Kaui is down, Tana keeps working and the next start tries again.
 *
 * KAUI_URL (default http://127.0.0.1:9090; "off" disables), KAUI_USER / KAUI_PASSWORD (default admin / password).
 */
const base = () => (process.env.KAUI_URL ?? "http://127.0.0.1:9090").replace(/\/$/, "");
export const kauiEnabled = () => process.env.KAUI_URL !== "off";

class Browser {
  private cookies = new Map<string, string>();
  private keep(res: Response) {
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(";"); const i = kv.indexOf("="); this.cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
  }
  async fetch(path: string, form?: Record<string, string>) {
    const res = await fetch(base() + path, {
      method: form ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(15_000),
      headers: { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    this.keep(res);
    return { status: res.status, location: res.headers.get("location") ?? "", html: await res.text() };
  }
  async token(path: string) {
    const page = await this.fetch(path);
    const m = page.html.match(/name="authenticity_token" value="([^"]+)"/) ?? page.html.match(/name="csrf-token" content="([^"]+)"/);
    if (!m) throw new Error("Kaui page " + path + " has no form token");
    return m[1].replace(/&#x2F;/g, "/").replace(/&#x3D;/g, "=").replace(/&amp;/g, "&");
  }
}

/** Signs in to Kaui as its root admin. */
async function rootBrowser() {
  const b = new Browser();
  const login = await b.fetch("/users/sign_in", {
    authenticity_token: await b.token("/users/sign_in"),
    "user[kb_username]": process.env.KAUI_USER ?? "admin", "user[password]": process.env.KAUI_PASSWORD ?? "password",
  });
  if (login.status !== 302 || login.location.includes("sign_in")) throw new Error("Kaui sign-in failed (check KAUI_USER / KAUI_PASSWORD)");
  return b;
}

/** Returns which products were sent to Kaui. Throws only if Kaui cannot be signed in to. */
export async function syncKauiTenants(projects: Record<string, ProjectCfg>, only?: string[]) {
  const b = await rootBrowser();
  const done: string[] = [];
  for (const [id, p] of Object.entries(projects)) {
    if (p.internal || (only && !only.includes(id))) continue; // test products stay out of Kaui
    const r = await b.fetch("/admin_tenants", {
      authenticity_token: await b.token("/admin_tenants"), // "/admin_tenants/new" opens INSA > Products
      "tenant[name]": `${p.name} (${id})`, "tenant[api_key]": p.kbTenantKey, "tenant[api_secret]": p.kbTenantSecret,
    });
    if (r.status === 302 && /admin_tenants\/\d+/.test(r.location)) done.push(id);
  }
  return done;
}

// ---------------------------------------------------------------------------------------------------------------
// Product teams in Kaui.
//
// A product team (Debo, Erga, ...) signs in to Kaui with the email and password it signed up with and sees ONLY
// its own product (Kaui tenant): customers, subscriptions, invoices, payments. It cannot open Kaui's Tenants or
// Users pages or the INSA menu, and Kill Bill refuses it catalog and overdue changes.
//
//  - Kill Bill user: username = the team's email, password = its account password (set at sign-up, and again when a
//    team from the old /dev/ portal signs up once more; the only moments the gateway knows the password). Role "product_team" while the team has
//    an active live key, no role otherwise.
//  - Kaui: an "allowed user" with the same name, linked to the team's products only.
// Staff usernames never contain "@", so Kaui tells staff and teams apart by that.
// ---------------------------------------------------------------------------------------------------------------
export const TEAM_ROLE = "product_team";
/**
 * Everything a product needs day to day. Not given: catalog, overdue, tenant, user and admin permissions, and
 * account:create (buyers are created by the product's website through /v1, so their webhooks reach the product).
 */
export const TEAM_PERMISSIONS = [
  "account:update", "account:add_emails", "account:delete_emails", "account:charge", "account:credit",
  "entitlement:create", "entitlement:change_plan", "entitlement:pause_resume", "entitlement:cancel", "entitlement:transfer",
  "invoice:credit", "invoice:item_adjust", "invoice:delete_cba", "invoice:trigger", "invoice:dry_run", "invoice:write_off", "invoice:commit", "invoice:void",
  "payment:trigger", "payment:refund", "payment:chargeback", "payment:transition", "payment:notification",
  "payment_method:create", "payment_method:update", "payment_method:delete",
  "tag:add", "tag:delete", "custom_field:add", "custom_field:update", "custom_field:delete", "usage:record",
];

const kbBase = () => (process.env.KB_URL ?? "http://localhost:8080").replace(/\/$/, "") + "/1.0/kb";
async function kbAdmin(method: string, path: string, body?: unknown) {
  const res = await fetch(kbBase() + path, {
    method, signal: AbortSignal.timeout(15_000), body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Authorization: "Basic " + Buffer.from(`${process.env.KB_ADMIN_USER ?? "admin"}:${process.env.KB_ADMIN_PASSWORD ?? "password"}`).toString("base64"),
      "X-Killbill-CreatedBy": "birtu-bill", "Content-Type": "application/json", Accept: "application/json" },
  });
  const text = await res.text();
  let data: any = text;
  try { data = text ? JSON.parse(text) : undefined; } catch { /* plain text */ }
  return { status: res.status, data };
}
const kbCode = (r: { data: any }) => (r.data && typeof r.data === "object" ? r.data.code : undefined);

let roleReady = false;
async function ensureTeamRole() {
  if (roleReady) return;
  const r = await kbAdmin("POST", "/security/roles", { role: TEAM_ROLE, permissions: TEAM_PERMISSIONS });
  if (r.status === 400 && kbCode(r) === 40004) { // exists: keep its list current
    const u = await kbAdmin("PUT", "/security/roles", { role: TEAM_ROLE, permissions: TEAM_PERMISSIONS });
    if (u.status !== 204) throw new Error("Kill Bill refused the product team role update: HTTP " + u.status);
  } else if (r.status !== 201) throw new Error("Kill Bill refused the product team role: HTTP " + r.status);
  roleReady = true;
}

/** Creates the team's Kill Bill user, or sets its password if it exists. Called with the password the team just typed. */
export async function ensureTeamUser(email: string, password: string) {
  await ensureTeamRole();
  const r = await kbAdmin("POST", "/security/users", { username: email, password, roles: [] });
  if (r.status === 201) return "created";
  if (r.status === 400 && kbCode(r) === 40002) {
    const p = await kbAdmin("PUT", `/security/users/${encodeURIComponent(email)}/password`, { username: email, password });
    if (p.status !== 204) throw new Error("Kill Bill refused the password update: HTTP " + p.status);
    return "updated";
  }
  throw new Error("Kill Bill refused the user: HTTP " + r.status);
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const reEsc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Gives the team Kaui access to exactly these products (none = no access). Returns "no_user" when the team has no
 * Kill Bill user yet (a team from the old portal: it is made when the team uses Create an account once).
 */
export async function setTeamAccess(email: string, projects: Record<string, ProjectCfg>, projectIds: string[]) {
  const u = encodeURIComponent(email);
  if ((await kbAdmin("GET", `/security/users/${u}/roles`)).status !== 200) return "no_user";
  await ensureTeamRole();
  const roles = await kbAdmin("PUT", `/security/users/${u}/roles`, { username: email, roles: projectIds.length ? [TEAM_ROLE] : [] });
  if (roles.status !== 204) throw new Error("Kill Bill refused the roles update: HTTP " + roles.status);

  const b = await rootBrowser();
  const userLink = new RegExp(`href="/admin_allowed_users/(\\d+)">${reEsc(esc(email))}</a>`);
  let id = (await b.fetch("/admin_allowed_users")).html.match(userLink)?.[1];
  if (!id) {
    if (!projectIds.length) return "ok"; // nothing to take away
    const made = await b.fetch("/admin_allowed_users", {
      authenticity_token: await b.token("/admin_allowed_users/new"), external: "1",
      "allowed_user[kb_username]": email, "allowed_user[description]": "Product team",
    });
    // Two updates for one team at once (sign-in and approval): the other one may have just made it.
    id = made.location.match(/admin_allowed_users\/(\d+)/)?.[1] ?? (await b.fetch("/admin_allowed_users")).html.match(userLink)?.[1];
    if (!id) throw new Error("Kaui did not create the user " + email);
  }
  // Kaui tenant ids of the products (tenant names end with "(<product id>)", see syncKauiTenants).
  const tenantLink = (html: string, pid: string) => html.match(new RegExp(`href="/admin_tenants/(\\d+)">[^<]*\\(${reEsc(esc(pid))}\\)</a>`));
  let tenantsHtml = (await b.fetch("/admin_tenants")).html;
  const missing = projectIds.filter((pid) => !projects[pid]?.internal && !tenantLink(tenantsHtml, pid));
  if (missing.length) { await syncKauiTenants(projects, missing); tenantsHtml = (await b.fetch("/admin_tenants")).html; } // e.g. a product just created
  const form: Record<string, string> = { authenticity_token: await b.token(`/admin_allowed_users/${id}`), "allowed_user[id]": id };
  for (const pid of projectIds) {
    if (projects[pid]?.internal) continue; // INSA's test products are never in Kaui
    const m = tenantLink(tenantsHtml, pid);
    if (m) form["tenant_" + m[1]] = "1";
    else throw new Error(`Product ${pid} is not in Kaui yet`);
  }
  const set = await b.fetch("/admin_allowed_users/add_tenant", form);
  if (set.status !== 302) throw new Error("Kaui did not save the products for " + email + ": HTTP " + set.status);
  return "ok";
}
