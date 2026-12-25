import type { Logger } from "pino";
import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import type { RuleRepository } from "../rules/repository.js";
import { acknowledge, askForInfo, assign, breach, remind, type Routed } from "../slack/blocks.js";
import type { WorkspaceRepository } from "../workspace/repository.js";
import { LlmError, type Llm } from "./claude.js";
import { dueAt, extractByRules, missing, route, type Facts, type Priority } from "./domain.js";
import type { Job, Outgoing, RequestRepository } from "./repository.js";

/** After this many replies a request is routed with what it has, so nobody waits on the bot forever. */
export const MAX_ASKS = 2;
const RANK: Record<Priority, number> = { normal: 0, high: 1, urgent: 2 };
const higher = (a: Priority, b: Priority | null) => (b && RANK[b] > RANK[a] ? b : a);
const URGENT = /\b(urgent(ly)?|asap|today|eod|end of (the )?day)\b/i;

export interface TriageDeps {
  repo: RequestRepository;
  rules: RuleRepository;
  workspaces: WorkspaceRepository;
  llm: Llm;
  metrics: Metrics;
  log: Logger;
  maxAttempts: number;
  now?: () => Date;
  signal?: AbortSignal;
}

/** What the request is about: from the form as given, else from Claude, else from keyword rules. */
async function understand(
  job: Job,
  deps: TriageDeps,
  today: Date,
): Promise<(Facts & { by: "claude" | "rules" | "form"; urgent: boolean }) | "retry"> {
  if (job.source === "form" && job.type)
    return {
      type: job.type,
      summary: job.summary ?? job.text.slice(0, 200),
      counterparty: job.counterparty,
      value: job.value,
      currency: job.currency,
      deadline: job.deadline,
      urgent: job.priority === "urgent",
      by: "form",
    };
  if (deps.llm.enabled) {
    try {
      const c = await deps.metrics.track("anthropic", () => deps.llm.classify(job.text, today.toISOString().slice(0, 10), deps.signal));
      deps.metrics.llmCalls.inc({ status: "ok" });
      return { ...c, by: "claude" };
    } catch (err) {
      deps.metrics.llmCalls.inc({ status: "failed" });
      const retryable = err instanceof LlmError && err.retryable;
      if (retryable && job.attempts < deps.maxAttempts) return "retry";
      deps.log.warn({ err, requestId: job.id }, "classifying with Claude failed; using keyword rules");
    }
  }
  return { ...extractByRules(job.text, today), urgent: URGENT.test(job.text), by: "rules" };
}

/** Classifies one request, then asks for what is missing or routes it to a lawyer with a deadline. */
export async function triage(job: Job, deps: TriageDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();
  const ws = await deps.workspaces.get(job.apiKeyId);
  if (!ws) return deps.log.warn({ requestId: job.id }, "request for a key with no workspace; left waiting");
  const facts = await understand(job, deps, now);
  if (facts === "retry") return deps.repo.retryClassifying(job, backoffMs(job.attempts));

  const gaps = missing(facts);
  if (gaps.length && job.replies < MAX_ASKS && job.source === "message") {
    const ask = askForInfo({ type: facts.type, missing: gaps });
    if (
      await deps.repo.triaged(job, facts, { status: "needs_info" }, [
        { kind: `ask:${job.replies}`, channel: job.channel, threadTs: job.threadTs, body: ask },
      ])
    )
      deps.metrics.triaged.inc({ outcome: "needs_info", by: facts.by });
    return;
  }

  const r = route(await deps.rules.list(job.apiKeyId), facts, ws.defaultAssignee);
  const priority = higher(r.priority, facts.urgent ? "urgent" : job.priority);
  const due = dueAt(now, priority, ws.slaHours, facts.deadline);
  const routed: Routed = { ...facts, id: job.id, requester: job.requester, assignee: r.assignee, priority, dueAt: due };
  const out: Outgoing[] = [
    { kind: "ack", channel: job.channel, threadTs: job.threadTs, body: acknowledge(routed) },
    { kind: "assign", channel: r.assignee, threadTs: null, body: assign(routed) },
  ];
  if (await deps.repo.triaged(job, facts, { status: "open", assignee: r.assignee, priority, dueAt: due }, out)) {
    deps.metrics.triaged.inc({ outcome: "routed", by: facts.by });
    deps.log.info({ requestId: job.id, type: facts.type, priority, ruleId: r.ruleId }, "request routed");
  }
}

/** Reminders to the assignee; escalations to both the assignee and the escalation contact. */
export async function sweepDeadlines(repo: RequestRepository, metrics: Metrics) {
  const result = await repo.sweep({
    remind: (d) => [{ kind: "remind", channel: d.assignee, threadTs: null, body: remind(d) }],
    breach: (d) => [
      { kind: "breach", channel: d.escalationUser, threadTs: null, body: breach(d) },
      ...(d.escalationUser === d.assignee ? [] : [{ kind: "breach:assignee", channel: d.assignee, threadTs: null, body: breach(d) }]),
    ],
  });
  metrics.slaEvents.inc({ kind: "reminder" }, result.reminded);
  metrics.slaEvents.inc({ kind: "breach" }, result.breached);
  return result;
}
