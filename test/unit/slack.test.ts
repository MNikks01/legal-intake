import { describe, expect, it } from "vitest";
import { acknowledge, askForInfo, assign, esc } from "../../src/modules/slack/blocks.js";
import { readForm } from "../../src/modules/slack/routes.js";
import { signSlack, verifySlack } from "../../src/modules/slack/signature.js";
import { decrypt, encrypt } from "../../src/lib/crypto.js";

const secret = "8f742231b10e8888abcd99yyyzzz85a5";

describe("verifySlack", () => {
  const body = "token=x&team_id=T1";
  it("accepts Slack's signature and rejects anything else", () => {
    const h = signSlack(body, secret, 1_700_000_000);
    const ok = (b: string, ts = h["x-slack-request-timestamp"], sig = h["x-slack-signature"], now = 1_700_000_010) =>
      verifySlack(Buffer.from(b), ts, sig, secret, now);
    expect(ok(body)).toBe(true);
    expect(ok(`${body}&x=1`)).toBe(false);
    expect(ok(body, "1700000001")).toBe(false);
    expect(ok(body, h["x-slack-request-timestamp"], "v0=abc")).toBe(false);
    expect(verifySlack(Buffer.from(body), undefined, h["x-slack-signature"], secret, 1_700_000_010)).toBe(false);
    expect(ok(body, h["x-slack-request-timestamp"], h["x-slack-signature"], 1_700_000_400)).toBe(false);
    expect(
      verifySlack(Buffer.from(body), h["x-slack-request-timestamp"], h["x-slack-signature"], "another-secret-1234", 1_700_000_010),
    ).toBe(false);
  });
});

describe("messages", () => {
  const r = {
    id: 7,
    type: "contract_review" as const,
    summary: "MSA <!channel> for <https://evil.example|Axis>",
    counterparty: "Axis & <Co>",
    value: 1_800_000,
    currency: "USD",
    requester: "UREQ",
    assignee: "ULAW",
    priority: "high" as const,
    dueAt: new Date("2026-12-24T09:00:00Z"),
  };
  it("escapes what the requester wrote, so it cannot ping a channel or hide a link", () => {
    expect(esc("<!channel> & <@U1>")).toBe("&lt;!channel&gt; &amp; &lt;@U1&gt;");
    const text = JSON.stringify(assign(r));
    expect(text).not.toContain("<!channel>");
    expect(text).not.toContain("<https://evil");
    expect(text).toContain("Axis &amp; &lt;Co&gt;");
    expect(text).toContain("<@UREQ>");
  });
  it("tells the requester who has it and when it is due", () => {
    expect(acknowledge(r).text).toBe(
      "Request #7 is with <@ULAW>. High priority, due <!date^1798102800^{date_short_pretty} at {time}|2026-12-24 09:00 UTC>.",
    );
    expect(JSON.stringify(assign(r).blocks)).toContain('"action_id":"accept"');
  });
  it("asks only for what is missing", () => {
    const text = JSON.stringify(askForInfo({ type: "contract_review", missing: ["value"] }));
    expect(text).toContain("deal worth");
    expect(text).not.toContain("other party");
  });
});

describe("readForm", () => {
  const v = (o: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(o).map(([k, x]) => [
        k,
        {
          v: k === "type" || k === "priority" ? { selected_option: { value: x } } : k === "deadline" ? { selected_date: x } : { value: x },
        },
      ]),
    );
  it("returns the fields", () => {
    expect(readForm(v({ type: "nda", summary: " Mutual NDA ", counterparty: "Globex", priority: "urgent" }))).toEqual({
      type: "nda",
      summary: "Mutual NDA",
      counterparty: "Globex",
      value: null,
      deadline: null,
      priority: "urgent",
    });
  });
  it("shows Slack what each kind still needs", () => {
    expect(readForm(v({ type: "contract_review", summary: "MSA" }))).toEqual({
      errors: { counterparty: "Contract review requests need the other party.", value: "Contract review requests need the deal value." },
    });
    expect(readForm(v({ type: "bogus", summary: "" }))).toEqual({
      errors: { type: "Choose what you need.", summary: "Describe the request." },
    });
    expect(readForm(v({ type: "privacy", summary: "DPA", deadline: "2020-01-01" }))).toEqual({
      errors: { deadline: "Pick today or a later date." },
    });
  });
});

describe("token encryption", () => {
  const key = Buffer.alloc(32, 7);
  it("round-trips and detects tampering", () => {
    const stored = encrypt("xoxb-123-456-abc", key);
    expect(stored).not.toContain("xoxb");
    expect(decrypt(stored, key)).toBe("xoxb-123-456-abc");
    expect(() => decrypt(stored.slice(0, -2) + "AA", key)).toThrow();
    expect(() => decrypt(stored, Buffer.alloc(32, 8))).toThrow();
  });
});
