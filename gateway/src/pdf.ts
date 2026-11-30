import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { LegalInvoice } from "./invoices";
import { formatMoney } from "./billing";

/**
 * Bilingual (English / Amharic) invoice PDF with a QR code (INV-4).
 * The Amharic wording and the QR payload are a first draft: have a native speaker and INSA legal confirm them,
 * and replace the QR payload with the official format once the ERCA requirement is known (INV-8).
 */
const FONT_DIR = resolve(process.env.FONT_DIR ?? join(__dirname, "..", "assets", "fonts"));
const LOGO = resolve(process.env.LOGO_FILE ?? join(__dirname, "..", "..", "portal", "assets", "logo.png"));
const NAVY = "#0b2e6b", ORANGE = "#f28c1c", MUTED = "#667085", LINE = "#d5dbe6";

const TITLE: Record<LegalInvoice["kind"], [string, string]> = {
  tax: ["TAX INVOICE", "የታክስ ደረሰኝ"],
  proforma: ["PROFORMA INVOICE", "ፕሮፎርማ ደረሰኝ"],
  credit_note: ["CREDIT NOTE", "የክሬዲት ማስታወሻ"],
};
const L = {
  number: ["Number", "ቁጥር"], date: ["Date", "ቀን"], seller: ["Seller", "ሻጭ"], buyer: ["Buyer", "ገዢ"],
  tin: ["TIN", "የግብር ከፋይ መለያ ቁጥር"], description: ["Description", "መግለጫ"], amount: ["Amount", "መጠን"],
  subtotal: ["Subtotal", "ንዑስ ድምር"], vat: ["VAT", "ተ.እ.ታ"], total: ["Total", "ጠቅላላ ድምር"],
  against: ["Credits invoice", "የሚሰረዘው ደረሰኝ"], reason: ["Reason", "ምክንያት"],
} as const;

/** What a scanner reads. Compact and self-describing until the official format is confirmed. */
export const qrPayload = (i: LegalInvoice) => JSON.stringify({
  doc: i.kind, no: i.number, seller_tin: i.sellerTin, buyer_tin: i.buyerTin ?? "", net: formatMoney(i.netMinor), vat: formatMoney(i.vatMinor),
  total: formatMoney(i.totalMinor), cur: i.currency, date: i.issuedAt.toISOString().slice(0, 10),
});

export async function renderInvoicePdf(inv: LegalInvoice): Promise<Buffer> {
  const qr = await QRCode.toBuffer(qrPayload(inv), { errorCorrectionLevel: "M", margin: 1, width: 240 });
  const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: `${TITLE[inv.kind][0]} ${inv.number}`, Author: inv.sellerName } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res) => doc.on("end", () => res(Buffer.concat(chunks))));

  doc.registerFont("am", join(FONT_DIR, "NotoSansEthiopic-Regular.ttf"));
  doc.registerFont("am-bold", join(FONT_DIR, "NotoSansEthiopic-Bold.ttf"));
  const left = doc.page.margins.left, right = doc.page.width - doc.page.margins.right, width = right - left;

  /** English in Helvetica, Amharic in Noto Sans Ethiopic, on one line. */
  const bi = (pair: readonly [string, string] | readonly string[], x: number, y: number, opts: { size?: number; bold?: boolean; color?: string; width?: number; align?: "left" | "right" } = {}) => {
    const size = opts.size ?? 9;
    const latin = opts.bold ? "Helvetica-Bold" : "Helvetica", ethiopic = opts.bold ? "am-bold" : "am";
    // Split into runs so each character is drawn in a font that has it (the Ethiopic font has no ASCII dot),
    // and place every run by measured width: pdfkit cannot right-align text that changes font mid-line.
    const runs = `${pair[0]} / ${pair[1]}`.match(/[ሀ-᎟ⶀ-⷟]+|[^ሀ-᎟ⶀ-⷟]+/g) ?? [];
    doc.fontSize(size);
    const measured = runs.map((text) => {
      const isEthiopic = /[ሀ-᎟ⶀ-⷟]/.test(text);
      doc.font(isEthiopic ? ethiopic : latin);
      return { text, isEthiopic, w: doc.widthOfString(text) };
    });
    const total = measured.reduce((s, r) => s + r.w, 0);
    let cx = opts.align === "right" && opts.width !== undefined ? x + opts.width - total : x;
    doc.fillColor(opts.color ?? MUTED);
    for (const r of measured) {
      // The Ethiopic font's taller ascent pushes its glyphs down; lift them back onto the Latin baseline.
      doc.font(r.isEthiopic ? ethiopic : latin).text(r.text, cx, r.isEthiopic ? y - size * 0.3 : y, { lineBreak: false });
      cx += r.w;
    }
    doc.x = x;
    doc.y = y + size * 1.25;
  };
  const money = (minor: bigint) => `${formatMoney(minor)} ${inv.currency}`;

  // Header
  if (existsSync(LOGO)) doc.image(LOGO, left, 40, { height: 62 });
  bi(TITLE[inv.kind], left, 46, { size: 15, bold: true, color: NAVY, width, align: "right" });
  doc.font("Helvetica-Bold").fontSize(12).fillColor("#1c2536").text(inv.number, left, 70, { width, align: "right" });
  doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(inv.issuedAt.toISOString().slice(0, 10), left, 87, { width, align: "right" });
  doc.moveTo(left, 116).lineTo(right, 116).lineWidth(2).strokeColor(ORANGE).stroke();

  // Parties
  const half = width / 2 - 10;
  const party = (label: readonly string[], name: string, tin: string | null, x: number) => {
    bi(label, x, 132, { bold: true, color: NAVY });
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#1c2536").text(name, x, 148, { width: half });
    const y = doc.y + 3;
    bi(L.tin, x, y, { size: 8 });
    doc.font("Helvetica").fontSize(10).fillColor("#1c2536").text(tin || "-", x, y + 12, { width: half });
    return doc.y;
  };
  const y1 = party(L.seller, inv.sellerName, inv.sellerTin, left);
  const y2 = party(L.buyer, inv.buyerName, inv.buyerTin, left + half + 20);
  let y = Math.max(y1, y2) + 18;

  // Sandbox: an invoice from a product's TEST copy (seller "TEST - ...", see index.ts ensureTestTwin) is not a tax document.
  if (inv.sellerName.startsWith("TEST - ")) {
    doc.rect(left, y, width, 22).fill("#fde8e8");
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#b42318").text("TEST INVOICE - made with a test key, no real money, not valid for tax", left + 8, y + 6, { width: width - 16 });
    y += 34;
  }

  if (inv.kind === "credit_note") {
    bi(L.against, left, y, { size: 9 });
    doc.font("Helvetica-Bold").fontSize(10).fillColor("#1c2536").text(inv.creditForNumber ?? "-", left + 190, y);
    y += 16;
    bi(L.reason, left, y, { size: 9 });
    doc.font("Helvetica").fontSize(10).fillColor("#1c2536").text(inv.reason ?? "-", left + 190, y, { width: width - 190 });
    y = doc.y + 14;
  }

  // Lines
  doc.rect(left, y, width, 22).fill("#eef2f9");
  bi(L.description, left + 8, y + 6, { bold: true, color: NAVY });
  bi(L.amount, left, y + 6, { bold: true, color: NAVY, width: width - 8, align: "right" });
  y += 30;
  for (const line of inv.lines) {
    doc.font("Helvetica").fontSize(10).fillColor("#1c2536").text(line.description, left + 8, y, { width: width - 150 });
    const bottom = doc.y;
    doc.text(money(BigInt(line.netMinor)), left, y, { width: width - 8, align: "right" });
    y = Math.max(bottom, doc.y) + 6;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor(LINE).stroke();
    y += 8;
  }

  // Totals
  const totalsX = right - 250;
  const row = (label: readonly string[], value: string, bold = false) => {
    bi(label, totalsX, y, { bold, color: bold ? NAVY : MUTED, size: bold ? 11 : 9 });
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 12 : 10).fillColor("#1c2536").text(value, totalsX, y, { width: 242, align: "right" });
    y += bold ? 22 : 17;
  };
  y += 6;
  const totalsTop = y;
  row(L.subtotal, money(inv.netMinor));
  row([`${L.vat[0]} ${inv.vatRateBp / 100}%`, L.vat[1]], money(inv.vatMinor));
  doc.moveTo(totalsX, y).lineTo(right, y).lineWidth(1).strokeColor(NAVY).stroke();
  y += 8;
  row(L.total, money(inv.totalMinor), true);

  // QR
  doc.image(qr, left, totalsTop, { width: 96 });
  doc.font("Helvetica").fontSize(7).fillColor(MUTED).text("Scan to read the invoice number, TINs and totals.", left, totalsTop + 100, { width: 140 });

  doc.font("Helvetica").fontSize(8).fillColor(MUTED)
    .text("Tana - Subscription & Billing Platform. Issued invoices are never edited; corrections are made by credit note.", left, doc.page.height - 70, { width, align: "center" });

  doc.end();
  return done;
}
