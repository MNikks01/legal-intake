import { createServer } from "node:http";
import pino from "pino";
import { loadConfig } from "./config.js";
import { initErrorTracking } from "./lib/errors.js";
import { closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeLlm, noLlm } from "./modules/requests/claude.js";
import { RequestRepository } from "./modules/requests/repository.js";
import { sweepDeadlines, triage } from "./modules/requests/service.js";
import { RuleRepository } from "./modules/rules/repository.js";
import { SlackClient } from "./modules/slack/client.js";
import { deliver } from "./modules/slack/deliver.js";
import { WorkspaceRepository } from "./modules/workspace/repository.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "legal-intake-worker");
await migrate(pool);
const metrics = createMetrics();
const stop = new AbortController();
const requests = new RequestRepository(pool);
const llm = config.ANTHROPIC_API_KEY
  ? new ClaudeLlm(config.ANTHROPIC_API_KEY, config.MODEL, config.LLM_TIMEOUT_MS, config.ANTHROPIC_BASE_URL)
  : noLlm;
if (!llm.enabled) log.warn("ANTHROPIC_API_KEY is not set: requests are classified by keyword rules");
const triageDeps = {
  repo: requests,
  rules: new RuleRepository(pool),
  workspaces: new WorkspaceRepository(pool),
  llm,
  metrics,
  log,
  maxAttempts: config.JOB_MAX_ATTEMPTS,
  signal: stop.signal,
};
const sendDeps = {
  repo: requests,
  slack: new SlackClient(config.SLACK_API_URL, config.SLACK_TIMEOUT_MS),
  tokenKey: config.TOKEN_ENCRYPTION_KEY,
  metrics,
  log,
  maxAttempts: config.SEND_MAX_ATTEMPTS,
};
// Leases outlive the slowest job: a model call with the SDK's 2 retries, or one Slack call.
const triageLeaseMs = config.LLM_TIMEOUT_MS * 3 + 30_000;
const sendLeaseMs = config.SLACK_TIMEOUT_MS + 30_000;

let lastLoop = Date.now();

const health = createServer((req, res) => {
  void (async () => {
    if (req.url === "/metrics") {
      res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
      return;
    }
    if (req.url !== "/healthz") return void res.writeHead(404).end();
    // Unhealthy if the loop has not polled for a minute (or 20 poll intervals, if longer).
    const stalled = Date.now() - lastLoop > Math.max(60_000, config.POLL_INTERVAL_MS * 20);
    res.writeHead(stalled ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ status: stalled ? "stalled" : "ok" }));
  })();
});
health.listen(config.WORKER_PORT, config.HOST);

const inFlight = new Set<Promise<void>>();
let loopDone: Promise<void> = Promise.resolve();
installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Stop claiming and let in-flight jobs finish; an interrupted one is claimed again when its lease runs out.
  async () => {
    stop.abort();
    await loopDone;
    await Promise.allSettled(inFlight);
  },
  () => closeServer(health),
  () => pool.end(),
]);

function start(p: Promise<void>, what: object) {
  const tracked = p
    .catch((err: unknown) => log.error({ err, ...what }, "job failed; it is retried after its lease"))
    .finally(() => {
      inFlight.delete(tracked);
      wake();
    });
  inFlight.add(tracked);
}

let wake = () => {};
let lastSweep = 0;

async function tick() {
  let claimed = 0;
  const free = () => config.WORKER_CONCURRENCY - inFlight.size;
  // Messages first: someone in Slack is waiting on them. Then classification.
  for (const d of free() > 0 ? await requests.claimOutbox(free(), sendLeaseMs) : []) {
    start(deliver(d, sendDeps), { outboxId: d.id });
    claimed++;
  }
  for (const j of free() > 0 ? await requests.claimClassifying(free(), triageLeaseMs) : []) {
    start(triage(j, triageDeps), { requestId: j.id });
    claimed++;
  }
  if (Date.now() - lastSweep >= config.POLL_INTERVAL_MS) {
    lastSweep = Date.now();
    const swept = await sweepDeadlines(requests, metrics);
    claimed += swept.reminded + swept.breached;
    const backlog = await requests.backlog();
    metrics.queueBacklog.set({ queue: "classifying" }, backlog.classifying);
    metrics.queueBacklog.set({ queue: "outbox" }, backlog.outbox);
    metrics.queueBacklog.set({ queue: "overdue" }, backlog.overdue);
  }
  return claimed;
}

async function loop() {
  while (!stop.signal.aborted) {
    let claimed = 0;
    try {
      claimed = await tick();
    } catch (err) {
      log.error({ err }, "worker tick failed");
    }
    lastLoop = Date.now();
    metrics.workerLastLoop.set(lastLoop / 1000);
    if (claimed > 0 && inFlight.size < config.WORKER_CONCURRENCY) continue;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", done);
        wake = () => {};
        resolve();
      };
      const timer = setTimeout(done, config.POLL_INTERVAL_MS);
      stop.signal.addEventListener("abort", done);
      wake = done;
    });
  }
}

loopDone = loop();
await loopDone;
