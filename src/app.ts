import type pg from "pg";
import type { Logger } from "pino";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { healthRoutes } from "./modules/health/routes.js";
import { RequestRepository } from "./modules/requests/repository.js";
import { requestRoutes } from "./modules/requests/routes.js";
import { RuleRepository } from "./modules/rules/repository.js";
import { ruleRoutes } from "./modules/rules/routes.js";
import { SlackClient, type Slack } from "./modules/slack/client.js";
import { slackRoutes } from "./modules/slack/routes.js";
import { WorkspaceRepository } from "./modules/workspace/repository.js";
import { workspaceRoutes } from "./modules/workspace/routes.js";

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  log: Logger;
  metrics?: Metrics;
  slack?: Slack;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services, SQL in repositories. */
export function buildApp({ config, pool, log, metrics = createMetrics(), slack, isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
    redact: ['req.headers["x-slack-signature"]'],
  });
  const keys = new ApiKeyRepository(pool);
  const authenticate = bearerAuth((k) => keys.findActiveId(k));
  const workspaces = new WorkspaceRepository(pool);
  const requests = new RequestRepository(pool);
  const tokenKey = config.TOKEN_ENCRYPTION_KEY;

  app.use(healthRoutes({ metrics, isShuttingDown, ping: () => pool.query("SELECT 1") }));
  // Slack's own calls come from Slack's addresses, so they get a limit of their own, before the per-IP one.
  app.use(
    "/slack",
    perMinute(config.SLACK_RATE_LIMIT_PER_MINUTE),
    slackRoutes({
      signingSecret: config.SLACK_SIGNING_SECRET,
      tokenKey,
      workspaces,
      requests,
      slack: slack ?? new SlackClient(config.SLACK_API_URL, Math.min(config.SLACK_TIMEOUT_MS, 2_500)),
      metrics,
      log,
    }),
  );
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(workspaceRoutes({ repo: workspaces, authenticate, tokenKey }));
  app.use(ruleRoutes({ repo: new RuleRepository(pool), authenticate, idempotent: idempotency(pool) }));
  app.use(requestRoutes({ repo: requests, authenticate }));
  return finish(app);
}
