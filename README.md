# Legal Intake

A legal front door in Slack for an in-house team. People mention the bot, send it a DM or fill in the `/legal` form. Legal Intake works out what kind of request it is and pulls out the facts: Claude does this when a key is set, keyword rules when not. It asks in the thread for anything a lawyer needs before starting, then routes the request by rules to the right lawyer with a deadline. Before the deadline it reminds them, and if the deadline passes it escalates to the general counsel.

![legal-intake demo](docs/demo.gif)

## Features

- **Intake from Slack:**
  - **Messages:** a mention in any channel, or a top-level DM to the bot, becomes a request. The bot answers in that message's thread.
  - **The `/legal` form:** it has fields for the kind of request, a description, the other party, the deal value, a needed-by date and urgency. Slack shows field errors when a kind needs something that is missing; contract reviews, for example, need the other party and the value.
- **Classification:** seven kinds of request: NDA, contract review, privacy, employment, dispute, regulatory and other. For each one it records:
  - a one-line summary
  - the other party
  - the value and currency
  - the needed-by date ("by Friday", "31 Dec")
  - whether it is urgent

  Claude does this with schema-checked output. Without a key, or when Claude keeps failing, keyword rules and patterns do it.

- **Asking for what is missing:** a contract review with no value gets one question in its thread. The requester's reply is added to the request, which is then classified again. After two replies the request is routed with what it has, so nobody waits on the bot.
- **Routing:**
  - Each rule maps a kind, and optionally a minimum deal value, to a lawyer and a priority. The highest value threshold the request meets wins, and anything unmatched goes to the default assignee.
  - The deadline is the SLA for the priority (urgent 4 h, high 24 h, normal 72 h by default), or the requester's own date if that is sooner.
  - The requester is told who has the request and when it is due. The lawyer gets a DM with **Accept** and **Mark done** buttons.
- **Deadlines:** one reminder to the lawyer once three quarters of the time has passed. If the deadline passes, one escalation goes to the general counsel and to the lawyer.

| Method    | Path                              | What it does                                                                                           |
| --------- | --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| POST      | `/slack/events`                   | Slack Events API: `app_mention`, `message.im`, `message.channels` (thread replies)                     |
| POST      | `/slack/commands`                 | The `/legal` slash command: opens the form                                                             |
| POST      | `/slack/interactions`             | Form submissions and the Accept / Mark done buttons                                                    |
| GET, PUT  | `/v1/workspace`                   | Connect a Slack workspace: team id, bot token, default assignee, escalation user, SLAs                 |
| GET, POST | `/v1/rules`                       | Routing rules (POST accepts `Idempotency-Key`)                                                         |
| DELETE    | `/v1/rules/:id`                   | Remove a rule                                                                                          |
| GET       | `/v1/requests`                    | Requests by `status` and `type`, newest first, with a `before` cursor                                  |
| GET       | `/v1/requests/:id`                | One request                                                                                            |
| GET       | `/v1/summary`                     | Requests per status, how many are overdue, and the last 30 days: routed, missed, median time to accept |
| GET       | `/healthz`, `/readyz`, `/metrics` | Liveness, readiness, Prometheus                                                                        |

Every `/slack` call must carry Slack's signature. Every `/v1` route needs `Authorization: Bearer <key>`, and each key sees only its own workspace, rules and requests.

**Frontend:** none. The product lives in Slack, where the requests already arrive. The legal team sets it up through the API.

## Run

```bash
cp .env.example .env    # set POSTGRES_PASSWORD, SLACK_SIGNING_SECRET and TOKEN_ENCRYPTION_KEY (openssl rand -base64 32)
docker compose up -d --build --wait    # postgres, api on :3000, worker
KEY=$(docker compose exec -T api node dist/keys.js legal)    # printed once
curl -X PUT localhost:3000/v1/workspace -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"teamId":"T…","botToken":"xoxb-…","defaultAssignee":"U…","escalationUser":"U…"}'
```

**Setting up the Slack app:**

- **Events:** Request URL `https://<host>/slack/events`, with the bot events `app_mention`, `message.im` and `message.channels`.
- **Slash command:** `/legal`, pointing at `/slack/commands`.
- **Interactivity:** `/slack/interactions`.
- **Bot scopes:** `app_mentions:read`, `channels:history`, `im:history`, `chat:write` and `commands`.

Set `ANTHROPIC_API_KEY` in `.env` for Claude. To try it without Slack, add `docker-compose.demo.yml`. It runs a stand-in for Slack's Web API that prints every message:

```bash
COMPOSE_FILE=docker-compose.yml:docker-compose.demo.yml docker compose up -d --build --wait
scripts/smoke.sh http://localhost:3000 "$(docker compose exec -T api node dist/keys.js smoke)" "$(grep SLACK_SIGNING_SECRET .env | cut -d= -f2)"
```

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test   # integration tests skip without it
```

## Tech

```
src/modules/slack/       signature.ts, schemas.ts (events, commands, interactions), routes.ts, client.ts (Web API), blocks.ts (messages, form), deliver.ts
src/modules/requests/    domain.ts (kinds, extraction, routing, deadlines), claude.ts, service.ts (triage, deadline sweep), repository.ts, routes.ts
src/modules/rules/, workspace/, auth/, health/
src/lib/                 http, pool, migrate, lifecycle, metrics, idempotency, crypto (token encryption)
src/worker.ts            sends Slack messages, classifies and routes, checks deadlines
ops/prometheus/  scrape config, p95/p99 recording rules, alerts
scripts/         smoke.sh, fake-slack.mjs, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** TypeScript is strict, with `noUncheckedIndexedAccess` and typescript-eslint's type-checked rules. Every SQL query has a typed row. zod validates env, every Slack payload, request bodies, Claude's answers and Slack's replies.

**Operations:**

- **Fast answers to Slack:** Slack retries any call that takes more than 3 s, so the API only stores the request and answers. Classification and every Slack message happen in the worker, through Postgres queues claimed with `SKIP LOCKED` and a lease. The one exception is the form: Slack's trigger id expires after 3 s, so the API opens it straight away.
- **Duplicates:** a retried event, or a mention that also arrives as a channel message, never becomes a second request or a second reply. This rests on a unique key per message and on the ts of the last reply taken. Each Slack message has a unique kind per request, so a reminder or an escalation is queued once, in the same transaction that marks it.
- **Races:** two workers never classify the same request, and a worker whose lease was taken over writes nothing. Accept and done lock the request's row and change only an open request.
- **Failures:**
  - Claude is retried on overload and timeouts: the SDK makes 2 retries, then the worker tries again up to `JOB_MAX_ATTEMPTS` times with backoff. After that, keyword rules classify the request.
  - Slack messages are retried on 429 (after `Retry-After`), 5xx and timeouts, up to `SEND_MAX_ATTEMPTS`. Slack's own refusals, such as `channel_not_found`, are marked failed at once.
- **Database pool:** `DB_POOL_MAX` is 10 per process. Keep (API + worker replicas) × 10 below Postgres `max_connections`; the default of 100 allows up to 9 processes.
- **Shutdown:** SIGTERM fails readiness, drains requests, lets running jobs finish, then closes the pool under `SHUTDOWN_TIMEOUT_MS`. `docker compose stop` exits 0 for every service.
- **What to watch:** `ops/prometheus/alerts.yml` covers:
  - the API or worker being down
  - the 5xx rate and p99 latency
  - readiness and a stalled worker
  - a backlog of work
  - failing Slack messages
  - more than 10 overdue requests
  - failing Claude calls

  `docker compose --profile monitoring up` starts Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.

- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations only add (expand, then contract in a later release), so the previous image still runs.
- **Backups:** `backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts.

**Security:**

- **Slack calls:** every call from Slack is checked against the app's signing secret over the raw body, with a constant-time compare, and refused if it is more than 5 minutes old.
- **Bot tokens:** encrypted at rest with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) and never returned by the API.
- **Button presses:** only the request's assignee or the escalation user can act, and only within their own workspace.
- **Output:** what people write is escaped before it goes back into Slack, so it cannot ping `@channel` or hide a link. To Claude it is data: Claude is told so, and the tags around it are escaped.
- **API keys:** random, stored as SHA-256 hashes and shown once.
- **Limits:** rate limits apply per IP, with a separate limit for Slack's own calls. Slack bodies are capped at 64 kB and API bodies at 10 kB. CORS allows only `CORS_ORIGINS` (none by default).
- **Logs:** credential and signature headers stay out of the logs, and clients never see 5xx details.
- **Containers:** they run as non-root and read-only, with all capabilities dropped.

**Measured:** API on the host, Postgres in Docker, a MacBook, k6 for 45 s.

- **Data:** 50,000 requests and 100,000 sent messages in the database.
- **Load:** 30 lawyers paged the queue, opened requests and read the summary, while Slack delivered 20 signed mentions a second.
- **Result:** 88,902 requests at 1,972 req/s, with 0 failures.
- **p95:** 24 ms for a page of the queue, 24 ms for one request, 33 ms for a mention and 105 ms for the summary.
- **Query plans:** the queue pages are index-only scans (0.16 ms). Finding the request a thread reply belongs to takes 0.05 ms, and claiming work 0.1 ms. The summary scans the key's requests: 17 ms, plus 21 ms for the 30-day median.

## Tradeoffs

- **Claude was tested against a stand-in only** (there is no API key here). The tests cover the request, escaping, retries and fallback, but not the quality of real classifications. The keyword rules are a floor, not a match for a model.
- **Slack was tested against a stand-in too.** Signatures, payloads and replies follow Slack's documented formats, but this has not run in a real workspace.
- **No dashboard:** the queue and the summary are API only. A team that wants a board would build one on `/v1/requests`.
- **One deadline per request:** time to done, not time to first response. There are no business hours and no holidays.
- **Not built:** reassignment, comments, attachments, Teams or email intake, and contract review itself. A request that is still missing facts after two replies is routed anyway.
- **The checklist's suggested Next.js, pgvector and Redis/BullMQ were not used:** a Slack bot needs no frontend, nothing is searched by meaning, and a Postgres queue is enough.
