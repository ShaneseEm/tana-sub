// Development mail sink: accepts any email on 127.0.0.1 and appends it to a file instead of sending it.
// Lets alert emails be tested without a real mail server.
//   node scripts/smtp-sink.mjs [port] [outfile]      then run the gateway with SMTP_URL=smtp://127.0.0.1:<port>
// Inbox page in the browser (newest first): http://127.0.0.1:8025   (INBOX_PORT to change it; needs the outfile)
import { createServer } from "node:net";
import { createServer as createHttp } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";

const port = Number(process.argv[2] ?? 2525);
const outFile = process.argv[3];

createServer((socket) => {
  let buffer = "", inData = false, message = "";
  socket.write("220 birtu-bill dev mail sink\r\n");
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      if (inData) {
        const end = buffer.indexOf("\r\n.\r\n");
        if (end < 0) return;
        message = buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        inData = false;
        const record = "----- MESSAGE -----\n" + message.replace(/\r\n/g, "\n") + "\n";
        console.log(record);
        if (outFile) appendFileSync(outFile, record);
        socket.write("250 stored\r\n");
        continue;
      }
      const nl = buffer.indexOf("\r\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).toUpperCase();
      buffer = buffer.slice(nl + 2);
      if (line.startsWith("EHLO") || line.startsWith("HELO")) socket.write("250 ok\r\n");
      else if (line.startsWith("DATA")) { inData = true; socket.write("354 end with <CRLF>.<CRLF>\r\n"); }
      else if (line.startsWith("QUIT")) { socket.write("221 bye\r\n"); socket.end(); return; }
      else socket.write("250 ok\r\n");
    }
  });
  socket.on("error", () => {});
}).listen(port, "127.0.0.1", () => console.log(`mail sink listening on ${port}`));

// ---- the inbox page: reads the saved emails back and shows them, newest first ----
const inboxPort = Number(process.env.INBOX_PORT ?? 8025);
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const qp = (t) => Buffer.from(t.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8");
function messages() {
  let text = ""; try { text = readFileSync(outFile, "utf8"); } catch { return []; }
  return text.split("----- MESSAGE -----\n").filter((m) => m.trim()).map((m) => {
    const i = m.indexOf("\n\n"); const head = m.slice(0, i), body = m.slice(i + 2);
    const h = (k) => (head.match(new RegExp("^" + k + ": (.*)$", "mi")) || [])[1] || "";
    return { from: h("From"), to: h("To"), subject: h("Subject"), date: h("Date"), body: /quoted-printable/i.test(head) ? qp(body) : body };
  }).reverse();
}
if (outFile) createHttp((req, res) => {
  const list = messages();
  const items = list.map((m) => `<details class="mail"><summary><b>${esc(m.subject)}</b><span>to ${esc(m.to)}</span><span class="when">${esc(new Date(m.date).toLocaleString())}</span></summary><pre>${esc(m.body)}</pre></details>`).join("");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fake mail box</title>
<meta http-equiv="refresh" content="5">
<style>body{margin:0;font:14px/1.45 system-ui,"Segoe UI",sans-serif;background:#f5f7fa;color:#101828}header{background:#0b3b5b;color:#fff;padding:14px 20px}
main{max-width:900px;margin:0 auto;padding:16px}.mail{background:#fff;border:1px solid #e4e7ec;border-radius:8px;margin-bottom:8px}
summary{cursor:pointer;padding:10px 14px;display:flex;gap:12px;flex-wrap:wrap;align-items:baseline}summary span{color:#667085;font-size:13px}.when{margin-left:auto}
pre{white-space:pre-wrap;margin:0;padding:12px 14px;border-top:1px solid #e4e7ec;font:13px/1.5 ui-monospace,Consolas,monospace}.empty{color:#667085}</style></head>
<body><header><b>Fake mail box</b> &nbsp;every email Tana sends on this computer (nothing really leaves it). Newest first, refreshes every 5 s.</header>
<main>${items || '<p class="empty">No emails yet.</p>'}</main></body></html>`);
}).listen(inboxPort, "127.0.0.1", () => console.log(`inbox page: http://127.0.0.1:${inboxPort}`));
