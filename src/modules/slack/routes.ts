import express, { Router, type Request, type RequestHandler } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import { decrypt } from "../../lib/crypto.js";
import type { Metrics } from "../../lib/metrics.js";
import { missing, PRIORITIES, REQUEST_TYPES, TYPES, type Priority, type RequestType } from "../requests/domain.js";
import type { RequestRepository } from "../requests/repository.js";
import type { WorkspaceRepository } from "../workspace/repository.js";
import { FORM_ID, requestForm, statusChanged } from "./blocks.js";
import { SlackError, type Slack } from "./client.js";
import { Command, EventEnvelope, Interaction, parseMessageEvent, type FormValues, type MessageEvent } from "./schemas.js";
import { verifySlack } from "./signature.js";

export interface SlackDeps {
  signingSecret: string;
  tokenKey: Buffer;
  workspaces: WorkspaceRepository;
  requests: RequestRepository;
  slack: Slack;
  metrics: Metrics;
  log: Logger;
}

// Mentions of the bot (or anyone) are stripped so the lawyer reads the request, not "<@U123>".
const clean = (text: string) =>
  text
    .replace(/<@[UW][A-Z0-9]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Raw body, then Slack's signature, before anything is parsed. */
function signed(secret: string): RequestHandler[] {
  return [
    express.raw({ type: () => true, limit: "64kb" }),
    (req: Request, res, next) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const ok = verifySlack(raw, req.header("x-slack-request-timestamp"), req.header("x-slack-signature"), secret);
      if (!ok) return void res.status(401).json({ error: "Bad Slack signature" });
      req.body = raw.toString("utf8");
      next();
    },
  ];
}
const json = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const form = (body: unknown) => Object.fromEntries(new URLSearchParams(typeof body === "string" ? body : ""));

/** The legal front door in Slack: messages to the bot, the /legal form, and the Accept / Mark done buttons. */
export function slackRoutes(deps: SlackDeps): Router {
  const router = Router();
  const { log, metrics } = deps;

  async function onMessage(apiKeyId: number, e: MessageEvent) {
    if (!e.user || e.bot_id || (e.subtype && e.subtype !== "thread_broadcast")) return "ignored";
    const text = clean(e.text);
    if (!text) return "ignored";
    if (e.thread_ts) {
      const r = await deps.requests.reply(apiKeyId, { requester: e.user, channel: e.channel, ts: e.ts, threadTs: e.thread_ts, text });
      if (r) return r;
    }
    // New requests: a mention anywhere, or a top-level DM to the bot. Other channel chatter is not for us.
    const isDm = e.type === "message" && e.channel_type === "im" && !e.thread_ts;
    if (e.type !== "app_mention" && !isDm) return "ignored";
    const r = await deps.requests.fromMessage(apiKeyId, {
      requester: e.user,
      channel: e.channel,
      ts: e.ts,
      threadTs: e.thread_ts ?? e.ts,
      text,
    });
    if (r.created) metrics.requests.inc({ source: "message" });
    return r.created ? "created" : "duplicate";
  }

  router.post("/events", ...signed(deps.signingSecret), async (req, res) => {
    const parsed = EventEnvelope.safeParse(json(String(req.body)));
    if (!parsed.success) return void res.status(400).json({ error: "Not a Slack event" });
    const env = parsed.data;
    if (env.type === "url_verification") return void res.json({ challenge: env.challenge });
    const ws = await deps.workspaces.byTeam(env.team_id);
    // Slack needs a 2xx within 3 s or it retries; a workspace we do not know is acknowledged and dropped.
    if (!ws) return void res.json({ ok: true, result: "unknown_team" });
    const e = parseMessageEvent(env.event);
    const result = e.success ? await onMessage(ws.apiKeyId, e.data) : "ignored";
    log.debug({ eventId: env.event_id, result }, "slack event");
    res.json({ ok: true, result });
  });

  router.post("/commands", ...signed(deps.signingSecret), async (req, res) => {
    const c = Command.safeParse(form(req.body));
    if (!c.success) return void res.status(400).json({ error: "Not a Slack command" });
    const ws = await deps.workspaces.byTeam(c.data.team_id);
    if (!ws) return void res.json({ response_type: "ephemeral", text: "This workspace is not connected to legal intake yet." });
    try {
      // The trigger id expires 3 s after the command, so the form is opened now rather than queued.
      await metrics.track("slack", () =>
        deps.slack.openView(decrypt(ws.botTokenEnc, deps.tokenKey), c.data.trigger_id, requestForm(c.data.channel_id, clean(c.data.text))),
      );
      res.status(200).end();
    } catch (err) {
      log.warn({ err: err instanceof SlackError ? err.message : err }, "could not open the request form");
      res.json({ response_type: "ephemeral", text: "Sorry, the form would not open. Mention me with your request instead." });
    }
  });

  router.post("/interactions", ...signed(deps.signingSecret), async (req, res) => {
    const i = Interaction.safeParse(json(form(req.body).payload ?? ""));
    if (!i.success) return void res.status(400).json({ error: "Not a Slack interaction" });
    const ws = await deps.workspaces.byTeam(i.data.team.id);
    if (!ws) return void res.status(200).end();

    if (i.data.type === "view_submission") {
      if (i.data.view.callback_id !== FORM_ID) return void res.status(200).end();
      const f = readForm(i.data.view.state.values);
      // The form cannot make a field required for one type only, so Slack shows these errors next to the fields.
      if ("errors" in f) return void res.json({ response_action: "errors", errors: f.errors });
      const r = await deps.requests.fromForm(ws.apiKeyId, { viewId: i.data.view.id, requester: i.data.user.id, ...f });
      if (r.created) metrics.requests.inc({ source: "form" });
      return void res.json({ response_action: "clear" });
    }

    const a = i.data.actions[0]!;
    const id = Number(a.value);
    if ((a.action_id !== "accept" && a.action_id !== "done") || !Number.isSafeInteger(id) || id <= 0) return void res.status(200).end();
    const action = a.action_id;
    const outcome = await deps.requests.act(ws.apiKeyId, id, i.data.user.id, action, (r) => ({
      kind: action === "accept" ? "accepted" : "done",
      channel: r.channel,
      threadTs: r.threadTs,
      body: statusChanged({ id: r.id, by: i.data.user.id, status: action === "accept" ? "accepted" : "done" }),
    }));
    log.info({ requestId: id, action, outcome }, "request action");
    if (outcome === "ok") metrics.actions.inc({ action });
    res.status(200).end();
  });

  return router;
}

const val = (v: FormValues, block: string) => {
  const s = v[block]?.v;
  return s?.selected_option?.value ?? s?.selected_date ?? s?.value?.trim() ?? null;
};

/** The submitted /legal form, or the errors Slack should show beside its fields. */
export function readForm(v: FormValues):
  | {
      type: RequestType;
      summary: string;
      counterparty: string | null;
      value: number | null;
      deadline: string | null;
      priority: Priority | null;
    }
  | { errors: Record<string, string> } {
  const type = z.enum(REQUEST_TYPES).safeParse(val(v, "type"));
  const summary = val(v, "summary");
  const counterparty = val(v, "counterparty")?.slice(0, 200) || null;
  const rawValue = val(v, "value");
  const value = rawValue ? Number(rawValue) : null;
  const deadline = val(v, "deadline");
  const priority = z.enum(PRIORITIES).safeParse(val(v, "priority"));
  const errors: Record<string, string> = {};
  if (!type.success) errors.type = "Choose what you need.";
  if (!summary) errors.summary = "Describe the request.";
  if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e13)) errors.value = "Enter the value as a whole number.";
  if (deadline && deadline < new Date().toISOString().slice(0, 10)) errors.deadline = "Pick today or a later date.";
  if (type.success)
    for (const m of missing({ type: type.data, counterparty, value }))
      errors[m] = `${TYPES[type.data].label} requests need the ${m === "value" ? "deal value" : "other party"}.`;
  if (!type.success || !summary || Object.keys(errors).length) return { errors };
  return { type: type.data, summary, counterparty, value, deadline, priority: priority.success ? priority.data : null };
}
