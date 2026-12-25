import { createHmac, timingSafeEqual } from "node:crypto";

/** Slack rejects replays older than five minutes; so do we. */
const MAX_AGE_S = 300;

/**
 * Checks Slack's request signature: `v0=` + hex HMAC-SHA256 of `v0:<timestamp>:<raw body>` with the app's signing secret.
 * https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function verifySlack(
  rawBody: Buffer,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowS = Date.now() / 1000,
): boolean {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || Math.abs(nowS - Number(timestamp)) > MAX_AGE_S) return false;
  if (!signature || !/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(`v0:${timestamp}:`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}

/** Signs a body the way Slack does; used by tests, the smoke test and the demo. */
export const signSlack = (body: string, secret: string, timestamp = Math.floor(Date.now() / 1000)) => ({
  "x-slack-request-timestamp": String(timestamp),
  "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`,
});
