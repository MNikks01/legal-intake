import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import { ClaudeLlm, noLlm, type Llm } from "../../src/modules/requests/claude.js";
import { RequestRepository, type LegalRequest } from "../../src/modules/requests/repository.js";
import { sweepDeadlines, triage } from "../../src/modules/requests/service.js";
import { RuleRepository } from "../../src/modules/rules/repository.js";
import { SlackClient } from "../../src/modules/slack/client.js";
import { deliver } from "../../src/modules/slack/deliver.js";
import { signSlack } from "../../src/modules/slack/signature.js";
import { WorkspaceRepository } from "../../src/modules/workspace/repository.js";
import { fakeClaude } from "../fake-claude.js";
import { fakeSlack } from "../fake-slack.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const dbName = `legalintake_test_${process.pid}_${Date.now()}`;
const log = pino({ level: "silent" });
const SECRET = "test-signing-secret-0123456789";
const TOKEN_KEY = Buffer.alloc(32, 3);
const TEAM = "T0LEGAL";
const OTHER_TEAM = "T0OTHER";
const BOT_TOKEN = "xoxb-1111-2222-legalbot";
// Requester, two lawyers, the general counsel.
const [ALICE, PRIYA, SAM, GC] = ["UALICE", "UPRIYA", "USAM", "UGCOUNSEL"];

describe.skipIf(!adminUrl)("legal-intake (Postgres, fake Slack and Claude)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let slack: Awaited<ReturnType<typeof fakeSlack>>;
  let app: ReturnType<typeof buildApp>;
  let build: (env?: Record<string, string>, isShuttingDown?: () => boolean, db?: pg.Pool) => ReturnType<typeof buildApp>;
  let key: string;
  let otherKey: string;
  let ts = 1_766_480_000;

  const send = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, k = key, headers: Record<string, string> = {}) =>
    inject(app, { method, url, headers: { authorization: `Bearer ${k}`, ...headers }, ...(payload ? { payload } : {}) });
  const signedPost = (url: string, body: string, type: string, headers = signSlack(body, SECRET)) =>
    inject(app, { method: "POST", url, headers: { "content-type": type, ...headers }, payload: body });
  const nextTs = () => `${++ts}.000100`;
  /** A message event as Slack sends it. Returns the event's ts. */
  const say = async (
    text: string,
    o: { user?: string; channel?: string; thread?: string; type?: "app_mention" | "message"; team?: string; ts?: string } = {},
  ) => {
    const t = o.ts ?? nextTs();
    const body = JSON.stringify({
      type: "event_callback",
      team_id: o.team ?? TEAM,
      event_id: `Ev${t.replace(".", "")}`,
      event: {
        type: o.type ?? "app_mention",
        user: o.user ?? ALICE,
        text,
        channel: o.channel ?? "C0SALES",
        ts: t,
        ...(o.thread ? { thread_ts: o.thread } : {}),
        ...((o.channel ?? "C").startsWith("D") ? { channel_type: "im" } : { channel_type: "channel" }),
      },
    });
    const res = await signedPost("/slack/events", body, "application/json");
    expect(res.statusCode).toBe(200);
    return { ts: t, result: res.json().result as string };
  };
  const interact = (payload: object) =>
    signedPost("/slack/interactions", `payload=${encodeURIComponent(JSON.stringify(payload))}`, "application/x-www-form-urlencoded");
  const click = (user: string, action: "accept" | "done", id: number, team = TEAM) =>
    interact({ type: "block_actions", team: { id: team }, user: { id: user }, actions: [{ action_id: action, value: String(id) }] });

  const requests = () => new RequestRepository(pool);
  /** One pass of the worker: classify and route, check deadlines, send Slack messages. */
  const work = async (llm: Llm = noLlm, now?: () => Date) => {
    const repo = requests();
    for (const j of await repo.claimClassifying(50, 60_000))
      await triage(j, {
        repo,
        rules: new RuleRepository(pool),
        workspaces: new WorkspaceRepository(pool),
        llm,
        metrics: createMetrics(),
        log,
        maxAttempts: 2,
        ...(now ? { now } : {}),
      });
    await sweepDeadlines(repo, createMetrics());
    for (const d of await repo.claimOutbox(50, 60_000))
      await deliver(d, {
        repo,
        slack: new SlackClient(slack.url, 2_000),
        tokenKey: TOKEN_KEY,
        metrics: createMetrics(),
        log,
        maxAttempts: 3,
      });
  };
  const get = async (id: number, k = key) => (await send("GET", `/v1/requests/${id}`, undefined, k)).json() as LegalRequest;
  const latest = async () => (await send("GET", "/v1/requests?limit=1")).json().items[0] as LegalRequest;
  const connect = (k = key, team = TEAM) =>
    send(
      "PUT",
      "/v1/workspace",
      { teamId: team, botToken: BOT_TOKEN, defaultAssignee: SAM, escalationUser: GC, slaHours: { urgent: 4, high: 24, normal: 72 } },
      k,
    );

  beforeAll(async () => {
    slack = await fakeSlack();
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => {});
    await Promise.all([migrate(pool), migrate(pool)]);
    build = (env = {}, isShuttingDown = () => false, db = pool) =>
      buildApp({
        config: loadConfig({
          DATABASE_URL: url.toString(),
          LOG_LEVEL: "silent",
          RATE_LIMIT_PER_MINUTE: "5000",
          SLACK_SIGNING_SECRET: SECRET,
          TOKEN_ENCRYPTION_KEY: TOKEN_KEY.toString("base64"),
          SLACK_API_URL: slack.url,
          ...env,
        }),
        pool: db,
        log,
        metrics: createMetrics(),
        isShuttingDown,
      });
    app = build();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE api_keys, workspaces, rules, requests, outbox, idempotency_keys RESTART IDENTITY CASCADE");
    slack.reset();
    const keys = new ApiKeyRepository(pool);
    key = await keys.create("test");
    otherKey = await keys.create("other");
    expect((await connect()).statusCode).toBe(200);
    for (const rule of [
      { requestType: "contract_review", assignee: PRIYA },
      { requestType: "contract_review", minValue: 1_000_000, assignee: PRIYA, priority: "high" },
      { requestType: "nda", assignee: SAM },
    ])
      expect((await send("POST", "/v1/rules", rule)).statusCode).toBe(201);
  });
  afterAll(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
    await admin.end();
    await slack.close();
  });

  it("takes a Slack message, asks for the missing value, routes it, and tracks it to done", async () => {
    const first = await say("<@UBOT> Need an MSA reviewed for Axis Group. Counterparty sent their redline. Need it back by Friday");
    expect(first.result).toBe("created");
    // Slack retries, and the same mention also arrives as a channel message: neither becomes a second request.
    expect((await say("<@UBOT> Need an MSA reviewed for Axis Group.", { ts: first.ts })).result).toBe("duplicate");
    expect((await say("<@UBOT> Need an MSA", { ts: first.ts, type: "message" })).result).toBe("ignored");
    await work();

    const asked = await latest();
    expect(asked).toMatchObject({
      status: "needs_info",
      type: "contract_review",
      counterparty: "Axis Group",
      value: null,
      classifiedBy: "rules",
    });
    expect(asked.text).not.toContain("UBOT");
    expect(slack.posts()).toEqual([
      expect.objectContaining({ channel: "C0SALES", thread_ts: first.ts, text: expect.stringContaining("need a little more") }),
    ]);
    expect(slack.calls[0]!.token).toBe(BOT_TOKEN);

    // Chatter in the thread from someone else is not an answer.
    expect((await say("following", { thread: first.ts, user: SAM, type: "message" })).result).toBe("ignored");
    const answer = await say("It's about $1.8M", { thread: first.ts, type: "message" });
    expect(answer.result).toBe("reply");
    expect((await say("It's about $1.8M", { thread: first.ts, ts: answer.ts })).result).toBe("duplicate");
    slack.reset();
    await work();

    const routed = await get(asked.id);
    expect(routed).toMatchObject({ status: "open", value: 1_800_000, currency: "USD", assignee: PRIYA, priority: "high", replies: 1 });
    expect(new Date(routed.dueAt!).getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000 + 5_000);
    const [ack, assigned] = slack.posts();
    expect(ack).toMatchObject({ channel: "C0SALES", thread_ts: first.ts, text: expect.stringContaining(`is with <@${PRIYA}>`) });
    expect(assigned).toMatchObject({ channel: PRIYA, text: expect.stringContaining(`from <@${ALICE}>`) });
    expect(JSON.stringify(assigned!.blocks)).toContain('"value":"1"');

    // Only the assignee or the general counsel can act on it; a second accept changes nothing.
    expect((await click(ALICE, "accept", routed.id)).statusCode).toBe(200);
    expect((await get(routed.id)).status).toBe("open");
    await click(PRIYA, "accept", routed.id);
    await click(PRIYA, "accept", routed.id);
    expect((await get(routed.id)).status).toBe("accepted");
    await click(GC, "done", routed.id);
    slack.reset();
    await work();
    expect(await get(routed.id)).toMatchObject({ status: "done", assignee: PRIYA });
    expect(slack.posts().map((p) => p.text)).toEqual([`<@${PRIYA}> is working on request #1.`, `<@${GC}> marked request #1 done.`]);

    const summary = (await send("GET", "/v1/summary")).json();
    expect(summary.byStatus).toMatchObject({ done: 1, open: 0 });
    expect(summary.last30Days).toMatchObject({ routed: 1, breached: 0 });
  });

  it("opens the /legal form, shows Slack what is missing, and routes a complete form without a model", async () => {
    const cmd = new URLSearchParams({
      team_id: TEAM,
      user_id: ALICE,
      channel_id: "C0SALES",
      command: "/legal",
      text: "NDA for Globex",
      trigger_id: "13345224609.738474920.8088930838d88f008e0",
    }).toString();
    const opened = await signedPost("/slack/commands", cmd, "application/x-www-form-urlencoded");
    expect(opened.statusCode).toBe(200);
    const view = slack.calls[0]!;
    expect(view).toMatchObject({
      method: "views.open",
      token: BOT_TOKEN,
      body: { trigger_id: "13345224609.738474920.8088930838d88f008e0" },
    });
    expect(JSON.stringify(view.body)).toContain('"initial_value":"NDA for Globex"');

    const submit = (values: Record<string, object>) =>
      interact({
        type: "view_submission",
        team: { id: TEAM },
        user: { id: ALICE },
        view: { id: "V123", callback_id: "legal-request", private_metadata: "C0SALES", state: { values } },
      });
    const field = (v: object) => ({ v });
    const errors = await submit({
      type: field({ selected_option: { value: "contract_review" } }),
      summary: field({ value: "Order form" }),
    });
    expect(errors.json()).toEqual({
      response_action: "errors",
      errors: { counterparty: "Contract review requests need the other party.", value: "Contract review requests need the deal value." },
    });
    const ok = await submit({
      type: field({ selected_option: { value: "nda" } }),
      summary: field({ value: "Mutual NDA for Globex" }),
      counterparty: field({ value: "Globex" }),
      priority: field({ selected_option: { value: "urgent" } }),
    });
    expect(ok.json()).toEqual({ response_action: "clear" });
    expect(
      (
        await submit({
          type: field({ selected_option: { value: "nda" } }),
          summary: field({ value: "again" }),
          counterparty: field({ value: "Globex" }),
        })
      ).statusCode,
    ).toBe(200);
    slack.reset();
    await work();
    const r = await latest();
    expect(r).toMatchObject({ source: "form", status: "open", type: "nda", classifiedBy: "form", assignee: SAM, priority: "urgent" });
    expect((await send("GET", "/v1/summary")).json().byStatus.open).toBe(1);
    // Answers to a form go to the requester by DM.
    expect(slack.posts()[0]).toMatchObject({ channel: ALICE, text: expect.stringContaining("Urgent priority") });
  });

  it("checks Slack's signature on every call and answers the URL handshake", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
    expect((await signedPost("/slack/events", body, "application/json")).json()).toEqual({
      challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
    });
    expect((await signedPost("/slack/events", body, "application/json", signSlack(body, "wrong-secret-0123456789"))).statusCode).toBe(401);
    expect(
      (await signedPost("/slack/events", body, "application/json", signSlack(body, SECRET, Math.floor(Date.now() / 1000) - 600)))
        .statusCode,
    ).toBe(401);
    expect(
      (await inject(app, { method: "POST", url: "/slack/events", headers: { "content-type": "application/json" }, payload: body }))
        .statusCode,
    ).toBe(401);
    expect((await signedPost("/slack/interactions", "payload=not-json", "application/x-www-form-urlencoded")).statusCode).toBe(400);
    expect((await signedPost("/slack/events", "{", "application/json")).statusCode).toBe(400);
    expect((await signedPost("/slack/events", "x".repeat(70_000), "application/json")).statusCode).toBe(413);
    // An unknown workspace is acknowledged (so Slack stops retrying) and dropped.
    expect((await say("hello", { team: OTHER_TEAM })).result).toBe("unknown_team");
    expect((await send("GET", "/v1/requests")).json().items).toEqual([]);
  });

  it("starts requests only from mentions and top-level DMs, and keeps the bot's own messages out", async () => {
    expect((await say("lunch?", { type: "message" })).result).toBe("ignored");
    expect((await say("Can you look at a DPA for Initech?", { type: "message", channel: "D0ALICE" })).result).toBe("created");
    const body = JSON.stringify({
      type: "event_callback",
      team_id: TEAM,
      event_id: "Ev1",
      event: { type: "message", bot_id: "B1", text: "Request #1 is with", channel: "D0ALICE", channel_type: "im", ts: nextTs() },
    });
    expect((await signedPost("/slack/events", body, "application/json")).json().result).toBe("ignored");
    expect((await say("<@UBOT>", {})).result).toBe("ignored");
    await work();
    expect(await latest()).toMatchObject({ type: "privacy", status: "open", assignee: SAM, priority: "normal" });
  });

  it("stops asking after two replies and routes with what it has", async () => {
    const q = await say("Please review the attached MSA");
    await work();
    await say("thanks", { thread: q.ts, type: "message" });
    await work();
    expect((await latest()).status).toBe("needs_info");
    await say("not sure", { thread: q.ts, type: "message" });
    await work();
    expect(await latest()).toMatchObject({ status: "open", assignee: PRIYA, replies: 2 });
  });

  it("reminds the assignee near the deadline and escalates once when it is missed", async () => {
    await say("NDA with Globex, urgent");
    await work();
    const r = await latest();
    expect(r).toMatchObject({ status: "open", priority: "urgent", assignee: SAM });
    slack.reset();
    await pool.query("UPDATE requests SET routed_at = now() - interval '3 hours 10 minutes', due_at = now() + interval '50 minutes'");
    await work();
    expect(slack.posts()).toEqual([expect.objectContaining({ channel: SAM, text: expect.stringContaining("is due") })]);
    slack.reset();
    await pool.query("UPDATE requests SET due_at = now() - interval '1 minute'");
    await work();
    await work();
    expect(
      slack
        .posts()
        .map((p) => p.channel)
        .sort(),
    ).toEqual([GC, SAM]);
    expect(slack.posts()[0]!.text).toContain("missed its deadline");
    expect((await get(r.id)).breachedAt).not.toBeNull();
    expect((await send("GET", "/v1/summary")).json()).toMatchObject({ overdue: 1, last30Days: { breached: 1 } });
    // A request finished before its deadline is never chased.
    await say("NDA with Initech");
    await work();
    const second = await latest();
    await click(SAM, "done", second.id);
    await pool.query("UPDATE requests SET due_at = now() - interval '1 minute' WHERE id = $1", [second.id]);
    slack.reset();
    await work();
    expect(slack.posts().map((p) => p.text)).toEqual([`<@${SAM}> marked request #${second.id} done.`]);
  });

  it("classifies with Claude, retries overload, and falls back to keyword rules", async () => {
    const reply = {
      type: "contract_review",
      summary: "Review Axis Group's order form.",
      counterparty: "Axis Group",
      value: 300000,
      currency: "GBP",
      deadline: null,
      urgent: false,
    };
    const f = await fakeClaude([
      { json: reply },
      { status: 400 },
      { status: 529 },
      { status: 529 },
      { status: 529 },
      { status: 529 },
      { status: 529 },
      { status: 529 },
    ]);
    try {
      const claude = new ClaudeLlm("sk-test", "claude-test", 5_000, f.url);
      await say("can someone look at the attached thing from axis, it's 300 grand");
      await work(claude);
      expect(await latest()).toMatchObject({
        classifiedBy: "claude",
        type: "contract_review",
        counterparty: "Axis Group",
        value: 300000,
        currency: "GBP",
        status: "open",
        assignee: PRIYA,
      });
      expect(f.sent[0]!.content).toContain("<request>can someone look");

      await say("NDA for Initech");
      await work(claude); // 400: not worth retrying
      expect(await latest()).toMatchObject({ classifiedBy: "rules", type: "nda", status: "open" });

      await say("Mutual NDA for Hooli");
      await work(claude); // overloaded on the first attempt: tried again later
      const waiting = await latest();
      expect(waiting.status).toBe("classifying");
      await pool.query("UPDATE requests SET run_after = now() WHERE id = $1", [waiting.id]);
      await work(claude); // overloaded again on the last attempt: rules
      expect(await latest()).toMatchObject({ classifiedBy: "rules", type: "nda", status: "open" });
    } finally {
      await f.close();
    }
  });

  it("retries Slack when it is busy and stops when Slack refuses", async () => {
    await say("NDA with Globex");
    slack.next.push({ status: 429, retryAfter: 30 }, { error: "channel_not_found" });
    await work();
    const rows = async () =>
      (
        await pool.query<{ kind: string; status: string; attempts: number; error: string | null }>(
          "SELECT kind, status, attempts, error FROM outbox ORDER BY id",
        )
      ).rows;
    expect(await rows()).toEqual([
      { kind: "ack", status: "queued", attempts: 1, error: "chat.postMessage rate limited" },
      { kind: "assign", status: "failed", attempts: 1, error: "chat.postMessage: channel_not_found" },
    ]);
    const due = await pool.query<{ s: number }>("SELECT extract(epoch FROM run_after - now())::int AS s FROM outbox WHERE kind = 'ack'");
    expect(due.rows[0]!.s).toBeGreaterThan(20);
    await pool.query("UPDATE outbox SET run_after = now()");
    slack.next.push({ status: 503 }, { status: 503 });
    await work();
    await pool.query("UPDATE outbox SET run_after = now()");
    await work();
    expect((await rows())[0]).toMatchObject({ status: "failed", attempts: 3, error: "chat.postMessage returned 503" });
  });

  it("keeps each key to its own workspace, rules and requests", async () => {
    await say("NDA with Globex");
    await work();
    const r = await latest();
    expect((await inject(app, "/v1/requests")).statusCode).toBe(401);
    expect((await send("GET", "/v1/requests", undefined, "li_wrong")).statusCode).toBe(401);
    expect((await send("GET", `/v1/requests/${r.id}`, undefined, otherKey)).statusCode).toBe(404);
    expect((await send("GET", "/v1/requests", undefined, otherKey)).json().items).toEqual([]);
    expect((await send("GET", "/v1/workspace", undefined, otherKey)).statusCode).toBe(404);
    const rules = (await send("GET", "/v1/rules")).json().items;
    expect((await send("DELETE", `/v1/rules/${rules[0].id}`, undefined, otherKey)).statusCode).toBe(404);
    expect((await send("DELETE", `/v1/rules/${rules[0].id}`)).statusCode).toBe(204);
    // One Slack workspace belongs to one key; the token is never returned.
    expect((await connect(otherKey, TEAM)).statusCode).toBe(409);
    expect(JSON.stringify((await send("GET", "/v1/workspace")).json())).not.toContain("xoxb");
    expect((await pool.query<{ t: string }>("SELECT bot_token_enc AS t FROM workspaces")).rows[0]!.t).not.toContain("xoxb");
    // A button press from another workspace cannot touch this request.
    expect((await connect(otherKey, OTHER_TEAM)).statusCode).toBe(200);
    await pool.query("UPDATE workspaces SET escalation_user = $1 WHERE team_id = $2", [SAM, OTHER_TEAM]);
    await click(SAM, "done", r.id, OTHER_TEAM);
    expect((await get(r.id)).status).toBe("open");
  });

  it("validates input and replays create calls with the same Idempotency-Key", async () => {
    expect(
      (await send("PUT", "/v1/workspace", { teamId: "nope", botToken: "xoxp-user", defaultAssignee: "bob", escalationUser: GC })).json()
        .issues.fieldErrors,
    ).toMatchObject({
      teamId: expect.any(Array),
      botToken: expect.any(Array),
      defaultAssignee: expect.any(Array),
    });
    expect((await send("POST", "/v1/rules", { requestType: "tax", assignee: SAM })).statusCode).toBe(400);
    expect((await send("GET", "/v1/requests?status=lost")).statusCode).toBe(400);
    expect((await send("GET", "/v1/requests/abc")).statusCode).toBe(400);
    expect((await send("PUT", "/v1/workspace", { teamId: TEAM, botToken: `xoxb-${"a".repeat(12_000)}` })).statusCode).toBe(413);
    const idem = { "idempotency-key": "rule-create-0001" };
    const a = await send("POST", "/v1/rules", { requestType: "dispute", assignee: GC }, key, idem);
    const b = await send("POST", "/v1/rules", { requestType: "dispute", assignee: GC }, key, idem);
    expect(b.json()).toEqual(a.json());
    expect((await send("POST", "/v1/rules", { requestType: "privacy", assignee: GC }, key, idem)).statusCode).toBe(422);
    expect((await send("GET", "/v1/rules")).json().items.filter((r: { requestType: string }) => r.requestType === "dispute")).toHaveLength(
      1,
    );
  });

  it("lets one worker classify a request, and drops a write from a worker whose lease was taken", async () => {
    await say("NDA with Globex");
    const [a, b] = await Promise.all([requests().claimClassifying(5, 60_000), requests().claimClassifying(5, 60_000)]);
    expect(a.length + b.length).toBe(1);
    const stale = (a.length ? a : b)[0]!;
    await pool.query("UPDATE requests SET run_after = now()");
    const fresh = (await requests().claimClassifying(5, 60_000))[0]!;
    const deps = {
      repo: requests(),
      rules: new RuleRepository(pool),
      workspaces: new WorkspaceRepository(pool),
      llm: noLlm,
      metrics: createMetrics(),
      log,
      maxAttempts: 2,
    };
    await triage(stale, deps);
    expect((await latest()).status).toBe("classifying");
    await triage(fresh, deps);
    expect((await latest()).status).toBe("open");
    expect((await pool.query("SELECT count(*)::int AS n FROM outbox")).rows[0].n).toBe(2);
  });

  it("pages the queue with a cursor", async () => {
    for (let i = 0; i < 5; i++) await say(`NDA with Company${i}`);
    const page1 = (await send("GET", "/v1/requests?limit=2")).json();
    const page2 = (await send("GET", `/v1/requests?limit=2&before=${page1.next}`)).json();
    expect(page1.items.map((r: LegalRequest) => r.id)).toEqual([5, 4]);
    expect(page2.items.map((r: LegalRequest) => r.id)).toEqual([3, 2]);
    expect((await send("GET", "/v1/requests?status=classifying&type=nda")).json().items).toHaveLength(0);
  });

  it("rate limits per IP, and readiness fails while draining or with the database down", async () => {
    const limited = build({ RATE_LIMIT_PER_MINUTE: "2" });
    for (let i = 0; i < 2; i++)
      expect((await inject(limited, { url: "/v1/rules", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(200);
    expect((await inject(limited, { url: "/v1/rules", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(429);
    expect((await inject(app, "/readyz")).statusCode).toBe(200);
    expect(
      (
        await inject(
          build({}, () => true),
          "/readyz",
        )
      ).json(),
    ).toEqual({ status: "shutting_down" });
    const dead = new pg.Pool({ connectionString: "postgres://x:y@127.0.0.1:1/none", connectionTimeoutMillis: 200 });
    dead.on("error", () => {});
    expect(
      (
        await inject(
          build({}, () => false, dead),
          "/readyz",
        )
      ).statusCode,
    ).toBe(503);
    await dead.end();
    const metrics = await inject(app, "/metrics");
    expect(metrics.body).toContain("http_request_duration_seconds");
  });
});
