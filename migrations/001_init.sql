CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- The Slack workspace a legal team connected, one per API key.
CREATE TABLE workspaces (
  api_key_id           bigint PRIMARY KEY REFERENCES api_keys(id),
  team_id              text NOT NULL UNIQUE,
  -- The bot token, encrypted with TOKEN_ENCRYPTION_KEY (AES-256-GCM): it must be readable to call Slack.
  bot_token_enc        text NOT NULL,
  default_assignee     text NOT NULL,
  escalation_user      text NOT NULL,
  sla_hours            jsonb NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

-- Who gets which kind of request. The most specific rule wins: a type with a value threshold before the type alone.
CREATE TABLE rules (
  id            bigserial PRIMARY KEY,
  api_key_id    bigint NOT NULL REFERENCES api_keys(id),
  request_type  text NOT NULL,
  min_value     numeric(16, 2),
  assignee      text NOT NULL,
  priority      text NOT NULL CHECK (priority IN ('urgent', 'high', 'normal')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rules_key_idx ON rules (api_key_id, request_type);

CREATE TABLE requests (
  id               bigserial PRIMARY KEY,
  api_key_id       bigint NOT NULL REFERENCES api_keys(id),
  -- Where it came from: a mention or DM (a thread to answer in), or the /legal form.
  source           text NOT NULL CHECK (source IN ('message', 'form')),
  dedupe_key       text NOT NULL,
  requester        text NOT NULL,
  channel          text NOT NULL,
  thread_ts        text,
  text             text NOT NULL,
  status           text NOT NULL DEFAULT 'classifying'
                   CHECK (status IN ('classifying', 'needs_info', 'open', 'accepted', 'done')),
  request_type     text,
  summary          text,
  counterparty     text,
  value            numeric(16, 2),
  currency         text,
  deadline         date,
  classified_by    text CHECK (classified_by IN ('claude', 'rules', 'form')),
  assignee         text,
  priority         text CHECK (priority IN ('urgent', 'high', 'normal')),
  due_at           timestamptz,
  reminded_at      timestamptz,
  breached_at      timestamptz,
  routed_at        timestamptz,
  accepted_at      timestamptz,
  done_at          timestamptz,
  -- Replies the requester added after being asked for more; each one is classified again.
  replies          int NOT NULL DEFAULT 0,
  last_reply_ts    text,
  attempts         int NOT NULL DEFAULT 0,
  run_after        timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- Slack retries an event it thinks was missed; the same message must not become two requests.
  UNIQUE (api_key_id, dedupe_key)
);
CREATE INDEX requests_classifying_idx ON requests (run_after) WHERE status = 'classifying';
CREATE INDEX requests_sla_idx ON requests (due_at) WHERE status IN ('open', 'accepted') AND breached_at IS NULL;
CREATE INDEX requests_list_idx ON requests (api_key_id, status, id DESC);
CREATE INDEX requests_all_idx ON requests (api_key_id, id DESC);
-- A reply in a thread finds the request waiting on it.
CREATE INDEX requests_thread_idx ON requests (channel, thread_ts) WHERE status = 'needs_info';

-- Messages to Slack, sent by the worker with retries. One of each kind per request.
CREATE TABLE outbox (
  id           bigserial PRIMARY KEY,
  request_id   bigint NOT NULL REFERENCES requests(id),
  kind         text NOT NULL,
  channel      text NOT NULL,
  thread_ts    text,
  body         jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  attempts     int NOT NULL DEFAULT 0,
  run_after    timestamptz NOT NULL DEFAULT now(),
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, kind)
);
CREATE INDEX outbox_due_idx ON outbox (run_after) WHERE status IN ('queued', 'sending');

CREATE TABLE idempotency_keys (
  api_key_id    bigint NOT NULL REFERENCES api_keys(id),
  key           text NOT NULL,
  request_hash  char(64) NOT NULL,
  status_code   int,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
