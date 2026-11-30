// Writes the MCP tool reference in docs/mcp.html (between <!-- tools:start --> and <!-- tools:end -->) from the
// server's own tool list (gateway/src/mcp.ts), so the docs always match what the server offers.
//   cd gateway && npx tsx ../scripts/mcp-docs.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MCP_TOOLS } from "../gateway/src/mcp";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const groups: [string, string[]][] = [
  ["Read", ["get_account", "list_plans", "list_customers", "get_customer_access", "get_subscription", "get_invoice", "get_usage", "get_webhook", "list_webhook_deliveries"]],
  ["Sell", ["create_customer", "create_subscription", "create_payment_link", "change_plan", "change_quantity", "add_addon", "cancel_subscription", "report_usage"]],
  ["Plans", ["create_plan", "update_plan_features", "request_price_change", "retire_plan"]],
  ["Webhooks", ["set_webhook_url", "send_test_webhook", "resend_webhook"]],
];
const listed = groups.flatMap(([, n]) => n);
const missing = MCP_TOOLS.filter((t) => !listed.includes(t.name)).map((t) => t.name);
if (missing.length) throw new Error("add these tools to a group: " + missing.join(", "));

const out: string[] = [];
for (const [title, names] of groups) {
  out.push(`<h3 id="tools-${title.toLowerCase()}" data-toc="${title}">${title}</h3>`);
  out.push(`<table>\n  <tr><th>Tool</th><th>What it does</th><th>Inputs</th></tr>`);
  for (const name of names) {
    const t = MCP_TOOLS.find((x) => x.name === name)!;
    const props = (t.input.properties ?? {}) as Record<string, { description?: string }>;
    const req = new Set((t.input.required as string[]) ?? []);
    const inputs = Object.keys(props).length
      ? Object.keys(props).map((k) => `<code>${k}</code>${req.has(k) ? ' <span class="req">required</span>' : ""}`).join("<br>")
      : '<span class="muted">none</span>';
    const tag = t.readOnly ? "" : t.destructive ? ' <span class="req">asks first</span>' : "";
    out.push(`  <tr${t.destructive ? ' class="key"' : ""}><td><code>${t.name}</code>${tag}<div class="perm">${t.scope ?? "any key"}</div></td>` +
      `<td>${esc(t.description)}<div class="call">${t.method} ${esc(t.path)}</div></td><td>${inputs}</td></tr>`);
  }
  out.push("</table>");
}
const file = join(__dirname, "..", "docs", "mcp.html");
const html = readFileSync(file, "utf8");
const a = html.indexOf("<!-- tools:start -->"), b = html.indexOf("<!-- tools:end -->");
if (a < 0 || b < 0) throw new Error("markers not found in docs/mcp.html");
writeFileSync(file, html.slice(0, a + "<!-- tools:start -->".length) + "\n" + out.join("\n") + "\n" + html.slice(b));
console.log(`docs/mcp.html: ${MCP_TOOLS.length} tools written`);
