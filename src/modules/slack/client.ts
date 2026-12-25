import { z } from "zod";

/** A failed Slack call. retryable: rate limited, 5xx, timeout or network error. */
export class SlackError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const Reply = z.looseObject({ ok: z.boolean(), error: z.string().optional(), ts: z.string().optional() });

export interface SlackMessage {
  channel: string;
  thread_ts?: string | null;
  text: string;
  blocks?: unknown[];
}

export interface Slack {
  post(token: string, message: SlackMessage): Promise<void>;
  openView(token: string, triggerId: string, view: unknown): Promise<void>;
}

/** Slack's Web API over fetch: a timeout on every call, no redirects, and the reply checked with zod. */
export class SlackClient implements Slack {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  private async call(method: string, token: string, body: object): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new SlackError(`${method} timed out or could not connect`, true);
    }
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new SlackError(`${method} rate limited`, true, Number.isFinite(after) && after > 0 ? after * 1000 : undefined);
    }
    if (res.status >= 500) throw new SlackError(`${method} returned ${res.status}`, true);
    const reply = Reply.safeParse(await res.json().catch(() => null));
    if (!reply.success) throw new SlackError(`${method} returned ${res.status} with an unexpected body`, res.status >= 500);
    // ok:false is Slack's answer, such as channel_not_found or invalid_auth: sending again will not help.
    if (!reply.data.ok) throw new SlackError(`${method}: ${reply.data.error ?? "not ok"}`, reply.data.error === "ratelimited");
  }

  post(token: string, m: SlackMessage) {
    return this.call("chat.postMessage", token, { ...m, thread_ts: m.thread_ts ?? undefined, unfurl_links: false });
  }

  openView(token: string, triggerId: string, view: unknown) {
    return this.call("views.open", token, { trigger_id: triggerId, view });
  }
}
