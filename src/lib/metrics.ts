import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

/** Process, per-route latency, per-dependency health and worker metrics. One registry per process. */
export function createMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const httpDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration",
    labelNames: ["method", "route", "status_code"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const dependencyUp = new Gauge({
    name: "dependency_up",
    help: "1 if the last call to the dependency succeeded",
    labelNames: ["dependency"],
    registers: [registry],
  });
  const dependencyLatency = new Histogram({
    name: "dependency_latency_seconds",
    help: "Latency of calls to a dependency",
    labelNames: ["dependency"],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 30],
    registers: [registry],
  });

  /** Times a call to a dependency and records whether it worked. answered: an error that is a proper answer, such as "not found". */
  async function track<T>(dependency: string, fn: () => Promise<T>, answered: (err: unknown) => boolean = () => false): Promise<T> {
    const end = dependencyLatency.startTimer({ dependency });
    try {
      const result = await fn();
      dependencyUp.set({ dependency }, 1);
      return result;
    } catch (err) {
      dependencyUp.set({ dependency }, answered(err) ? 1 : 0);
      throw err;
    } finally {
      end();
    }
  }

  const requests = new Counter({
    name: "legal_requests_total",
    help: "Legal requests received, by source (message, form)",
    labelNames: ["source"],
    registers: [registry],
  });
  const triaged = new Counter({
    name: "legal_requests_triaged_total",
    help: "Requests triaged, by outcome (routed, needs_info) and classifier (claude, rules, form)",
    labelNames: ["outcome", "by"],
    registers: [registry],
  });
  const actions = new Counter({
    name: "legal_request_actions_total",
    help: "Accept and done clicks that changed a request",
    labelNames: ["action"],
    registers: [registry],
  });
  const slaEvents = new Counter({
    name: "legal_sla_events_total",
    help: "Deadline reminders and missed deadlines",
    labelNames: ["kind"],
    registers: [registry],
  });
  const slackMessages = new Counter({
    name: "slack_messages_total",
    help: "Slack messages by outcome (sent, retry, failed)",
    labelNames: ["status"],
    registers: [registry],
  });
  const llmCalls = new Counter({
    name: "llm_calls_total",
    help: "Model calls by outcome (ok, failed)",
    labelNames: ["status"],
    registers: [registry],
  });
  const queueBacklog = new Gauge({
    name: "job_queue_backlog",
    help: "Work waiting for the worker, by queue (classifying, outbox, overdue)",
    labelNames: ["queue"],
    registers: [registry],
  });
  const workerLastLoop = new Gauge({
    name: "worker_last_loop_timestamp_seconds",
    help: "Unix time the worker last completed a poll",
    registers: [registry],
  });

  return { registry, httpDuration, track, requests, triaged, actions, slaEvents, slackMessages, llmCalls, queueBacklog, workerLastLoop };
}

export type Metrics = ReturnType<typeof createMetrics>;
