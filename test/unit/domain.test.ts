import { describe, expect, it } from "vitest";
import {
  dueAt,
  extractByRules,
  missing,
  parseCounterparty,
  parseDeadline,
  parseValue,
  remindAt,
  route,
  type Rule,
} from "../../src/modules/requests/domain.js";

const today = new Date("2026-12-23T09:00:00Z"); // a Wednesday

describe("parseDeadline", () => {
  it.each([
    ["need it back by Friday", "2026-12-25"],
    ["before next monday please", "2026-12-28"],
    ["due Wednesday", "2026-12-23"],
    ["by tomorrow", "2026-12-24"],
    ["asap", "2026-12-23"],
    ["by EOD", "2026-12-23"],
    ["signing on 2027-01-15", "2027-01-15"],
    ["deadline 31 Dec", "2026-12-31"],
    ["for Jan 4th", "2027-01-04"],
    ["back by 3 March", "2027-03-03"],
    ["no rush", null],
    ["32 dec", null],
  ])("%s", (text, expected) => expect(parseDeadline(text, today)).toBe(expected));
});

describe("parseValue", () => {
  it.each([
    ["$1.8M deal", { value: 1_800_000, currency: "USD" }],
    ["about £250k", { value: 250_000, currency: "GBP" }],
    ["€40,000 a year", { value: 40_000, currency: "EUR" }],
    ["120k GBP", { value: 120_000, currency: "GBP" }],
    ["3 million usd", { value: 3_000_000, currency: "USD" }],
    ["version 2 of the doc", null],
  ])("%s", (text, expected) => expect(parseValue(text)).toEqual(expected));
});

describe("parseCounterparty", () => {
  it.each([
    ["Need an MSA reviewed for Axis Group, $1.8M deal.", "Axis Group"],
    ["NDA with Globex Ltd before Friday", "Globex Ltd"],
    ["redline from Initech", "Initech"],
    ["review for Axis Group. Counterparty sent a redline", "Axis Group"],
    ["contract with Bank of Scotland & Co", "Bank of Scotland & Co"],
    ["need this by Friday", null],
    ["help with our hiring plan", null],
  ])("%s", (text, expected) => expect(parseCounterparty(text)).toBe(expected));
});

describe("extractByRules", () => {
  it("reads the kind and facts from plain words", () => {
    expect(
      extractByRules("Need an MSA reviewed for Axis Group, $1.8M deal. Counterparty sent a redline. Need it by Friday", today),
    ).toEqual({
      type: "contract_review",
      summary: "Need an MSA reviewed for Axis Group, $1.8M deal.",
      counterparty: "Axis Group",
      value: 1_800_000,
      currency: "USD",
      deadline: "2026-12-25",
    });
  });
  it.each([
    ["Can you send me our NDA template for Globex?", "nda"],
    ["A customer asked us to sign their DPA", "privacy"],
    ["We got a demand letter from a supplier", "dispute"],
    ["Offer letter for a new hire in Berlin", "employment"],
    ["Question about FCA rules for our app", "regulatory"],
    ["Who owns the office plants?", "other"],
  ])("%s", (text, type) => expect(extractByRules(text, today).type).toBe(type));
  it("sums up the original message, not the replies added to it", () => {
    expect(extractByRules("Need the MSA for Axis Group by Friday\n\nAbout $1.8M", today)).toMatchObject({
      summary: "Need the MSA for Axis Group by Friday",
      value: 1_800_000,
    });
  });
  it("puts an NDA before contract review, though an NDA is an agreement", () => {
    expect(extractByRules("Mutual non-disclosure agreement with Acme", today).type).toBe("nda");
  });
});

describe("missing", () => {
  it("asks only for what that kind of request needs", () => {
    expect(missing({ type: "contract_review", counterparty: null, value: null })).toEqual(["counterparty", "value"]);
    expect(missing({ type: "nda", counterparty: "Acme", value: null })).toEqual([]);
    expect(missing({ type: "privacy", counterparty: null, value: null })).toEqual([]);
  });
});

describe("route", () => {
  const rules: Rule[] = [
    { id: 1, requestType: "contract_review", minValue: null, assignee: "UCOMM", priority: "normal" },
    { id: 2, requestType: "contract_review", minValue: 1_000_000, assignee: "USENIOR", priority: "high" },
    { id: 3, requestType: "contract_review", minValue: 250_000, assignee: "UMID", priority: "normal" },
    { id: 4, requestType: "nda", minValue: null, assignee: "UNDA", priority: "normal" },
  ];
  it("takes the highest value threshold the request meets", () => {
    expect(route(rules, { type: "contract_review", value: 1_800_000 }, "UGC")).toEqual({
      assignee: "USENIOR",
      priority: "high",
      ruleId: 2,
    });
    expect(route(rules, { type: "contract_review", value: 300_000 }, "UGC").ruleId).toBe(3);
    expect(route(rules, { type: "contract_review", value: 10 }, "UGC").ruleId).toBe(1);
  });
  it("does not use a value rule when the value is unknown", () => {
    expect(route(rules, { type: "contract_review", value: null }, "UGC").ruleId).toBe(1);
  });
  it("falls back to the default assignee", () => {
    expect(route(rules, { type: "dispute", value: null }, "UGC")).toEqual({ assignee: "UGC", priority: "normal", ruleId: null });
  });
});

describe("dueAt and remindAt", () => {
  const sla = { urgent: 4, high: 24, normal: 72 };
  it("uses the SLA for the priority", () => {
    expect(dueAt(today, "high", sla, null).toISOString()).toBe("2026-12-24T09:00:00.000Z");
  });
  it("uses the requester's day (17:00 UTC) when it is sooner", () => {
    expect(dueAt(today, "normal", sla, "2026-12-24").toISOString()).toBe("2026-12-24T17:00:00.000Z");
    expect(dueAt(today, "urgent", sla, "2026-12-24").toISOString()).toBe("2026-12-23T13:00:00.000Z");
  });
  it("ignores a requester's day that has already passed", () => {
    expect(dueAt(today, "high", sla, "2026-12-22").toISOString()).toBe("2026-12-24T09:00:00.000Z");
  });
  it("reminds at three quarters of the time", () => {
    expect(remindAt(today, new Date("2026-12-23T13:00:00Z")).toISOString()).toBe("2026-12-23T12:00:00.000Z");
  });
});
