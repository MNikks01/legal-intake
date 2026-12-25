import type { Logger } from "pino";
import { decrypt } from "../../lib/crypto.js";
import type { Metrics } from "../../lib/metrics.js";
import { backoffMs } from "../../lib/retry.js";
import type { Delivery, RequestRepository } from "../requests/repository.js";
import { SlackError, type Slack } from "./client.js";

/** Sends one queued Slack message. Transient failures are retried with backoff up to maxAttempts; Slack's own refusals are not. */
export async function deliver(
  d: Delivery,
  deps: { repo: RequestRepository; slack: Slack; tokenKey: Buffer; metrics: Metrics; log: Logger; maxAttempts: number },
) {
  try {
    await deps.metrics.track(
      "slack",
      () => deps.slack.post(decrypt(d.tokenEnc, deps.tokenKey), { channel: d.channel, thread_ts: d.threadTs, ...d.body }),
      (err) => err instanceof SlackError && !err.retryable,
    );
    await deps.repo.delivered(d, { status: "sent" });
    deps.metrics.slackMessages.inc({ status: "sent" });
  } catch (err) {
    const e = err instanceof SlackError ? err : new SlackError("could not send", false);
    if (e.retryable && d.attempts < deps.maxAttempts) {
      await deps.repo.delivered(d, { status: "queued", delayMs: e.retryAfterMs ?? backoffMs(d.attempts), error: e.message });
      deps.metrics.slackMessages.inc({ status: "retry" });
    } else {
      await deps.repo.delivered(d, { status: "failed", error: e.message });
      deps.metrics.slackMessages.inc({ status: "failed" });
      deps.log.error({ outboxId: d.id, error: e.message }, "Slack message failed");
    }
  }
}
