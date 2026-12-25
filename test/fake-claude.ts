import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Stands in for the Anthropic API: answers each call with the next reply, and keeps what it was sent. */
export async function fakeClaude(replies: ({ json: unknown } | { status: number } | { stop: string })[]) {
  const sent: { system: string; content: string }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const r = JSON.parse(body);
      sent.push({ system: r.system, content: r.messages[0].content });
      const reply = replies.shift() ?? { status: 500 };
      if ("status" in reply)
        return void res
          .writeHead(reply.status, { "content-type": "application/json", "retry-after-ms": "1" })
          .end('{"type":"error","error":{"type":"x","message":"x"}}');
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "fake",
          content: [{ type: "text", text: "json" in reply ? JSON.stringify(reply.json) : "" }],
          stop_reason: "stop" in reply ? reply.stop : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    close: () => new Promise((done) => server.close(done)),
  };
}
