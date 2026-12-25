import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  SLACK_SIGNING_SECRET: "0123456789abcdef0123",
  TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
};

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ PORT: 3000, MODEL: "claude-opus-5-5", SLACK_API_URL: "https://slack.com/api", TRUST_PROXY: false });
    expect(c.TOKEN_ENCRYPTION_KEY.length).toBe(32);
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("treats empty strings as unset", () => {
    const c = loadConfig({ ...base, ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "" });
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
    expect(c.ANTHROPIC_BASE_URL).toBeUndefined();
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({ ...base, TRUST_PROXY: "maybe" })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ ...base, TOKEN_ENCRYPTION_KEY: "short" })).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => loadConfig({ ...base, SLACK_SIGNING_SECRET: "" })).toThrow(/SLACK_SIGNING_SECRET/);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});
