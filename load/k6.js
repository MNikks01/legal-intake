// Load test: lawyers reading the queue while Slack delivers new mentions.
// Run against the API on the host with load/seed.sql applied:
//   k6 run -e BASE=http://localhost:3801 -e SECRET=<SLACK_SIGNING_SECRET> load/k6.js
import crypto from "k6/crypto";
import http from "k6/http";
import { check } from "k6";

const BASE = __ENV.BASE || "http://localhost:3000";
const SECRET = __ENV.SECRET;
const auth = { headers: { authorization: "Bearer li_load_test_key" } };

export const options = {
  scenarios: {
    lawyers: { executor: "constant-vus", vus: 30, duration: "45s", exec: "lawyer" },
    slack: { executor: "constant-arrival-rate", rate: 20, timeUnit: "1s", duration: "45s", preAllocatedVUs: 20, exec: "mention" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{name:queue}": ["p(95)<150"],
    "http_req_duration{name:request}": ["p(95)<100"],
    "http_req_duration{name:summary}": ["p(95)<300"],
    "http_req_duration{name:mention}": ["p(95)<100"],
  },
};

export function lawyer() {
  const q = http.get(`${BASE}/v1/requests?status=open&limit=25`, { ...auth, tags: { name: "queue" } });
  check(q, { "queue 200": (r) => r.status === 200 });
  const id = 1 + Math.floor(Math.random() * 50000);
  check(http.get(`${BASE}/v1/requests/${id}`, { ...auth, tags: { name: "request" } }), { "request 200": (r) => r.status === 200 });
  check(http.get(`${BASE}/v1/requests?limit=25&before=${id}`, { ...auth, tags: { name: "queue" } }), {
    "page 200": (r) => r.status === 200,
  });
  if (Math.random() < 0.1)
    check(http.get(`${BASE}/v1/summary`, { ...auth, tags: { name: "summary" } }), { "summary 200": (r) => r.status === 200 });
}

export function mention() {
  const ts = `${Math.floor(Date.now() / 1000)}.${String(__VU).padStart(3, "0")}${String(__ITER).padStart(5, "0")}`;
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "T0LOAD",
    event_id: `Ev${ts}`,
    event: {
      type: "app_mention",
      user: "UALICE",
      text: "<@UBOT> NDA with Globex by Friday",
      channel: "C0SALES",
      channel_type: "channel",
      ts,
    },
  });
  const stamp = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${crypto.hmac("sha256", SECRET, `v0:${stamp}:${body}`, "hex")}`;
  const r = http.post(`${BASE}/slack/events`, body, {
    headers: { "content-type": "application/json", "x-slack-request-timestamp": stamp, "x-slack-signature": sig },
    tags: { name: "mention" },
  });
  check(r, { "mention taken": (x) => x.status === 200 && x.json("result") === "created" });
}
