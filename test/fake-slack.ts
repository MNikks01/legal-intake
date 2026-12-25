import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface SlackCall {
  method: string;
  token: string;
  body: Record<string, unknown>;
}

/** Stands in for Slack's Web API: records every call; `next` sets how the next calls are answered. */
export async function fakeSlack() {
  const calls: SlackCall[] = [];
  const next: ({ status: number; retryAfter?: number } | { error: string })[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const method = (req.url ?? "").replace(/^\/api\//, "");
      calls.push({ method, token: String(req.headers.authorization).replace(/^Bearer /, ""), body: JSON.parse(body || "{}") });
      const r = next.shift();
      if (r && "status" in r)
        return void res.writeHead(r.status, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {}).end('{"ok":false}');
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(r ? { ok: false, error: r.error } : { ok: true, ts: "1.1" }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    calls,
    next,
    posts: () =>
      calls
        .filter((c) => c.method === "chat.postMessage")
        .map((c) => c.body as { channel: string; thread_ts?: string; text: string; blocks: unknown[] }),
    reset: () => {
      calls.length = 0;
      next.length = 0;
    },
    close: () => new Promise((done) => server.close(done)),
  };
}
