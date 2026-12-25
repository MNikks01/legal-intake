// A stand-in for Slack's Web API for CI and the demo. It accepts chat.postMessage and views.open,
// prints each message, and lists them at GET /messages. Never point a real deployment at it.
import { createServer } from "node:http";

const messages = [];
createServer((req, res) => {
  if (req.method === "GET" && req.url === "/messages")
    return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(messages));
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const method = (req.url ?? "").replace(/^\/api\//, "");
    let parsed = {};
    try {
      parsed = JSON.parse(body || "{}");
    } catch {}
    messages.push({ method, ...parsed });
    console.log(`${method} ${parsed.channel ?? ""} ${parsed.text ?? parsed.view?.title?.text ?? ""}`);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: `${Date.now() / 1000}` }));
  });
}).listen(4000, "0.0.0.0");
