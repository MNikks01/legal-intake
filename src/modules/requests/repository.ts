import type pg from "pg";
import { transaction } from "../../lib/tx.js";
import type { Facts, Priority, RequestType } from "./domain.js";

export const STATUSES = ["classifying", "needs_info", "open", "accepted", "done"] as const;
export type Status = (typeof STATUSES)[number];
export interface Body {
  text: string;
  blocks?: unknown[];
}
export interface Outgoing {
  kind: string;
  channel: string;
  threadTs: string | null;
  body: Body;
}

interface Row {
  id: string;
  api_key_id: string;
  source: "message" | "form";
  requester: string;
  channel: string;
  thread_ts: string | null;
  text: string;
  status: Status;
  request_type: RequestType | null;
  summary: string | null;
  counterparty: string | null;
  value: string | null;
  currency: string | null;
  deadline: string | null;
  classified_by: "claude" | "rules" | "form" | null;
  assignee: string | null;
  priority: Priority | null;
  due_at: Date | null;
  reminded_at: Date | null;
  breached_at: Date | null;
  routed_at: Date | null;
  accepted_at: Date | null;
  done_at: Date | null;
  replies: number;
  attempts: number;
  created_at: Date;
}
const COLUMNS = `id, api_key_id, source, requester, channel, thread_ts, text, status, request_type, summary, counterparty, value, currency,
  to_char(deadline, 'YYYY-MM-DD') AS deadline, classified_by, assignee, priority, due_at, reminded_at, breached_at, routed_at,
  accepted_at, done_at, replies, attempts, created_at`;

export interface LegalRequest {
  id: number;
  source: "message" | "form";
  requester: string;
  channel: string;
  threadTs: string | null;
  text: string;
  status: Status;
  type: RequestType | null;
  summary: string | null;
  counterparty: string | null;
  value: number | null;
  currency: string | null;
  deadline: string | null;
  classifiedBy: "claude" | "rules" | "form" | null;
  assignee: string | null;
  priority: Priority | null;
  dueAt: Date | null;
  remindedAt: Date | null;
  breachedAt: Date | null;
  routedAt: Date | null;
  acceptedAt: Date | null;
  doneAt: Date | null;
  replies: number;
  createdAt: Date;
}
const toRequest = (r: Row): LegalRequest => ({
  id: Number(r.id),
  source: r.source,
  requester: r.requester,
  channel: r.channel,
  threadTs: r.thread_ts,
  text: r.text,
  status: r.status,
  type: r.request_type,
  summary: r.summary,
  counterparty: r.counterparty,
  value: r.value === null ? null : Number(r.value),
  currency: r.currency,
  deadline: r.deadline,
  classifiedBy: r.classified_by,
  assignee: r.assignee,
  priority: r.priority,
  dueAt: r.due_at,
  remindedAt: r.reminded_at,
  breachedAt: r.breached_at,
  routedAt: r.routed_at,
  acceptedAt: r.accepted_at,
  doneAt: r.done_at,
  replies: r.replies,
  createdAt: r.created_at,
});

/** A request claimed for classification. attempts is the lease: a write only lands if it still matches. */
export interface Job extends LegalRequest {
  apiKeyId: number;
  attempts: number;
}

export interface NewMessage {
  requester: string;
  channel: string;
  ts: string;
  /** The thread to answer in: the message's own thread, or the message itself. */
  threadTs: string;
  text: string;
}
export interface NewForm {
  viewId: string;
  requester: string;
  type: RequestType;
  summary: string;
  counterparty: string | null;
  value: number | null;
  deadline: string | null;
  priority: Priority | null;
}
export interface Due {
  id: number;
  apiKeyId: number;
  summary: string;
  assignee: string;
  escalationUser: string;
  dueAt: Date;
  accepted: boolean;
}
interface DueRow {
  id: string;
  api_key_id: string;
  summary: string;
  assignee: string;
  escalation_user: string;
  due_at: Date;
  status: Status;
}
export interface Delivery {
  id: number;
  attempts: number;
  channel: string;
  threadTs: string | null;
  body: Body;
  tokenEnc: string;
}

const insertOutbox = (db: Pick<pg.PoolClient, "query">, requestId: number, out: Outgoing[]) =>
  out.length
    ? db.query(
        `INSERT INTO outbox (request_id, kind, channel, thread_ts, body)
         SELECT $1, o->>'kind', o->>'channel', o->>'threadTs', o->'body' FROM jsonb_array_elements($2::jsonb) o
         ON CONFLICT (request_id, kind) DO NOTHING`,
        [requestId, JSON.stringify(out)],
      )
    : Promise.resolve();

export class RequestRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** A new request from Slack. Slack retries an event it thinks was missed; the copy is dropped. */
  async fromMessage(apiKeyId: number, m: NewMessage): Promise<{ id: number; created: boolean }> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO requests (api_key_id, source, dedupe_key, requester, channel, thread_ts, text)
       VALUES ($1, 'message', $2, $3, $4, $5, $6) ON CONFLICT (api_key_id, dedupe_key) DO NOTHING RETURNING id`,
      [apiKeyId, `msg:${m.channel}:${m.ts}`, m.requester, m.channel, m.threadTs, m.text],
    );
    if (rows[0]) return { id: Number(rows[0].id), created: true };
    const again = await this.pool.query<{ id: string }>("SELECT id FROM requests WHERE api_key_id = $1 AND dedupe_key = $2", [
      apiKeyId,
      `msg:${m.channel}:${m.ts}`,
    ]);
    return { id: Number(again.rows[0]!.id), created: false };
  }

  /**
   * The requester answered in the thread of a request waiting on them: the answer is added and it is classified again.
   * Slack can deliver the same reply twice (a retry, or as a mention and a message): only a newer ts is taken.
   */
  async reply(apiKeyId: number, m: Omit<NewMessage, "threadTs"> & { threadTs: string }): Promise<"reply" | "duplicate" | undefined> {
    const { rows } = await this.pool.query<{ id: string }>(
      `UPDATE requests SET text = text || E'\\n\\n' || $5, replies = replies + 1, last_reply_ts = $6, status = 'classifying',
         attempts = 0, run_after = now(), updated_at = now()
       WHERE api_key_id = $1 AND channel = $2 AND thread_ts = $3 AND requester = $4 AND status = 'needs_info'
         AND (last_reply_ts IS NULL OR last_reply_ts::numeric < $6::numeric)
       RETURNING id`,
      [apiKeyId, m.channel, m.threadTs, m.requester, m.text, m.ts],
    );
    if (rows[0]) return "reply";
    // Already taken as an answer, so the copy must not start a new request either.
    const seen = await this.pool.query(
      `SELECT 1 FROM requests WHERE api_key_id = $1 AND channel = $2 AND thread_ts = $3 AND last_reply_ts::numeric >= $4::numeric`,
      [apiKeyId, m.channel, m.threadTs, m.ts],
    );
    return seen.rowCount ? "duplicate" : undefined;
  }

  /** From the /legal form: the requester gave the facts, so it skips the model. Answers go to them by DM. */
  async fromForm(apiKeyId: number, f: NewForm): Promise<{ id: number; created: boolean }> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO requests (api_key_id, source, dedupe_key, requester, channel, text, request_type, summary, counterparty, value,
         currency, deadline, priority, classified_by)
       VALUES ($1, 'form', $2, $3, $3, $4, $5, $6, $7, $8, CASE WHEN $8::numeric IS NULL THEN NULL ELSE 'USD' END, $9, $10, 'form')
       ON CONFLICT (api_key_id, dedupe_key) DO NOTHING RETURNING id`,
      [
        apiKeyId,
        `form:${f.viewId}`,
        f.requester,
        f.summary,
        f.type,
        f.summary.slice(0, 200),
        f.counterparty,
        f.value,
        f.deadline,
        f.priority,
      ],
    );
    return rows[0] ? { id: Number(rows[0].id), created: true } : { id: 0, created: false };
  }

  async claimClassifying(limit: number, leaseMs: number): Promise<Job[]> {
    const { rows } = await this.pool.query<Row>(
      `UPDATE requests SET run_after = now() + ($2 || ' milliseconds')::interval, attempts = attempts + 1, updated_at = now()
       WHERE id IN (SELECT id FROM requests WHERE status = 'classifying' AND run_after <= now()
                    ORDER BY run_after LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({ ...toRequest(r), apiKeyId: Number(r.api_key_id), attempts: r.attempts }));
  }

  async retryClassifying(job: Job, delayMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE requests SET run_after = now() + ($3 || ' milliseconds')::interval WHERE id = $1 AND attempts = $2 AND status = 'classifying'`,
      [job.id, job.attempts, delayMs],
    );
  }

  /** Stores what was understood and either asks for the rest or routes it. Lands only if this worker still holds the lease. */
  async triaged(
    job: Job,
    facts: Facts & { by: "claude" | "rules" | "form" },
    next: { status: "needs_info" } | { status: "open"; assignee: string; priority: Priority; dueAt: Date },
    out: Outgoing[],
  ): Promise<boolean> {
    return transaction(this.pool, async (db) => {
      const routed = next.status === "open";
      const { rowCount } = await db.query(
        `UPDATE requests SET status = $3, request_type = $4, summary = $5, counterparty = $6, value = $7, currency = $8, deadline = $9,
           classified_by = $10, assignee = $11, priority = $12, due_at = $13, routed_at = CASE WHEN $14 THEN now() END, updated_at = now()
         WHERE id = $1 AND attempts = $2 AND status = 'classifying'`,
        [
          job.id,
          job.attempts,
          next.status,
          facts.type,
          facts.summary,
          facts.counterparty,
          facts.value,
          facts.currency,
          facts.deadline,
          facts.by,
          routed ? next.assignee : null,
          routed ? next.priority : null,
          routed ? next.dueAt : null,
          routed,
        ],
      );
      if (rowCount !== 1) return false;
      await insertOutbox(db, job.id, out);
      return true;
    });
  }

  /** Accept or finish a request from its Slack buttons. Only its assignee or the escalation contact may. */
  async act(
    apiKeyId: number,
    id: number,
    user: string,
    action: "accept" | "done",
    message: (r: LegalRequest) => Outgoing,
  ): Promise<"ok" | "missing" | "forbidden" | "unchanged"> {
    return transaction(this.pool, async (db) => {
      const { rows } = await db.query<Row & { escalation_user: string }>(
        `SELECT ${COLUMNS}, w.escalation_user FROM requests r JOIN workspaces w USING (api_key_id)
         WHERE r.id = $1 AND r.api_key_id = $2 FOR UPDATE OF r`,
        [id, apiKeyId],
      );
      const row = rows[0];
      if (!row) return "missing";
      if (user !== row.assignee && user !== row.escalation_user) return "forbidden";
      const allowed = action === "accept" ? ["open"] : ["open", "accepted"];
      if (!allowed.includes(row.status)) return "unchanged";
      const { rows: updated } = await db.query<Row>(
        action === "accept"
          ? `UPDATE requests SET status = 'accepted', accepted_at = now(), assignee = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`
          : `UPDATE requests SET status = 'done', done_at = now(), accepted_at = coalesce(accepted_at, now()), updated_at = now()
             WHERE id = $1 RETURNING ${COLUMNS}`,
        action === "accept" ? [id, user] : [id],
      );
      await insertOutbox(db, id, [message(toRequest(updated[0]!))]);
      return "ok";
    });
  }

  /**
   * Requests three quarters of the way to their deadline get one reminder; past it, one escalation.
   * Each is marked and its message queued in the same transaction, so neither is sent twice.
   */
  async sweep(build: { remind: (d: Due) => Outgoing[]; breach: (d: Due) => Outgoing[] }): Promise<{ reminded: number; breached: number }> {
    return transaction(this.pool, async (db) => {
      const toDue = (r: DueRow): Due => ({
        id: Number(r.id),
        apiKeyId: Number(r.api_key_id),
        summary: r.summary,
        assignee: r.assignee,
        escalationUser: r.escalation_user,
        dueAt: r.due_at,
        accepted: r.status === "accepted",
      });
      const returning = "RETURNING r.id, r.api_key_id, r.summary, r.assignee, w.escalation_user, r.due_at, r.status";
      const breached = await db.query<DueRow>(
        `UPDATE requests r SET breached_at = now(), reminded_at = coalesce(reminded_at, now()) FROM workspaces w
         WHERE w.api_key_id = r.api_key_id AND r.status IN ('open', 'accepted') AND r.breached_at IS NULL AND r.due_at <= now()
         ${returning}`,
      );
      const reminded = await db.query<DueRow>(
        `UPDATE requests r SET reminded_at = now() FROM workspaces w
         WHERE w.api_key_id = r.api_key_id AND r.status IN ('open', 'accepted') AND r.breached_at IS NULL AND r.reminded_at IS NULL
           AND r.due_at IS NOT NULL AND r.routed_at + (r.due_at - r.routed_at) * 0.75 <= now()
         ${returning}`,
      );
      for (const r of breached.rows) await insertOutbox(db, Number(r.id), build.breach(toDue(r)));
      for (const r of reminded.rows) await insertOutbox(db, Number(r.id), build.remind(toDue(r)));
      return { reminded: reminded.rowCount ?? 0, breached: breached.rowCount ?? 0 };
    });
  }

  async claimOutbox(limit: number, leaseMs: number): Promise<Delivery[]> {
    const { rows } = await this.pool.query<{
      id: string;
      attempts: number;
      channel: string;
      thread_ts: string | null;
      body: Body;
      token: string;
    }>(
      `UPDATE outbox o SET status = 'sending', attempts = attempts + 1, run_after = now() + ($2 || ' milliseconds')::interval
       WHERE id IN (SELECT id FROM outbox WHERE status IN ('queued', 'sending') AND run_after <= now()
                    ORDER BY run_after, id LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING o.id, o.attempts, o.channel, o.thread_ts, o.body,
         (SELECT w.bot_token_enc FROM requests r JOIN workspaces w USING (api_key_id) WHERE r.id = o.request_id) AS token`,
      [limit, leaseMs],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      attempts: r.attempts,
      channel: r.channel,
      threadTs: r.thread_ts,
      body: r.body,
      tokenEnc: r.token,
    }));
  }

  async delivered(
    d: Delivery,
    outcome: { status: "sent" } | { status: "queued"; delayMs: number; error: string } | { status: "failed"; error: string },
  ) {
    await this.pool.query(
      `UPDATE outbox SET status = $3, error = $4, run_after = now() + ($5 || ' milliseconds')::interval WHERE id = $1 AND attempts = $2`,
      [
        d.id,
        d.attempts,
        outcome.status,
        "error" in outcome ? outcome.error.slice(0, 500) : null,
        "delayMs" in outcome ? outcome.delayMs : 0,
      ],
    );
  }

  async backlog(): Promise<{ classifying: number; outbox: number; overdue: number }> {
    const { rows } = await this.pool.query<{ classifying: number; outbox: number; overdue: number }>(
      `SELECT (SELECT count(*)::int FROM requests WHERE status = 'classifying' AND run_after <= now()) AS classifying,
              (SELECT count(*)::int FROM outbox WHERE status IN ('queued', 'sending') AND run_after <= now()) AS outbox,
              (SELECT count(*)::int FROM requests WHERE status IN ('open', 'accepted') AND due_at <= now()) AS overdue`,
    );
    return rows[0]!;
  }

  async list(apiKeyId: number, q: { status?: Status; type?: RequestType; before?: number; limit: number }): Promise<LegalRequest[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM requests WHERE api_key_id = $1 AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR request_type = $3)
         AND ($4::bigint IS NULL OR id < $4) ORDER BY id DESC LIMIT $5`,
      [apiKeyId, q.status ?? null, q.type ?? null, q.before ?? null, q.limit],
    );
    return rows.map(toRequest);
  }

  async get(apiKeyId: number, id: number): Promise<LegalRequest | undefined> {
    const { rows } = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM requests WHERE id = $1 AND api_key_id = $2`, [id, apiKeyId]);
    return rows[0] && toRequest(rows[0]);
  }

  /** Open work by status, what is overdue, and how fast requests were taken on in the last 30 days. */
  async summary(apiKeyId: number) {
    const { rows } = await this.pool.query<{
      status: Status;
      n: number;
      overdue: number;
    }>(
      `SELECT status, count(*)::int AS n, count(*) FILTER (WHERE status IN ('open', 'accepted') AND due_at <= now())::int AS overdue
       FROM requests WHERE api_key_id = $1 GROUP BY status`,
      [apiKeyId],
    );
    const recent = await this.pool.query<{ routed: number; breached: number; median_accept_minutes: number | null }>(
      `SELECT count(*)::int AS routed, count(breached_at)::int AS breached,
         round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM accepted_at - routed_at)) / 60)::numeric, 1)::float AS median_accept_minutes
       FROM requests WHERE api_key_id = $1 AND routed_at > now() - interval '30 days'`,
      [apiKeyId],
    );
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, rows.find((r) => r.status === s)?.n ?? 0])) as Record<Status, number>;
    return { byStatus, overdue: rows.reduce((a, r) => a + r.overdue, 0), last30Days: recent.rows[0]! };
  }
}
