import { PRIORITIES, TYPES, type Field, type Priority, type RequestType } from "../requests/domain.js";

/** Slack mrkdwn escaping: user text cannot become <!channel>, <@U123> or a <url|link>. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: clip(text, 2_900) } });
// Slack renders <!date^…> in the reader's own time zone.
const when = (d: Date) =>
  `<!date^${Math.floor(d.getTime() / 1000)}^{date_short_pretty} at {time}|${d.toISOString().slice(0, 16).replace("T", " ")} UTC>`;

export interface Routed {
  id: number;
  type: RequestType;
  summary: string;
  counterparty: string | null;
  value: number | null;
  currency: string | null;
  requester: string;
  assignee: string;
  priority: Priority;
  dueAt: Date;
}

const money = (v: number, c: string | null) => `${c ?? ""} ${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`.trim();
const facts = (r: Pick<Routed, "type" | "counterparty" | "value" | "currency">) =>
  [TYPES[r.type].label, r.counterparty ? `with ${esc(r.counterparty)}` : null, r.value !== null ? money(r.value, r.currency) : null]
    .filter(Boolean)
    .join(" · ");
const PRIORITY_LABEL: Record<Priority, string> = { urgent: "Urgent", high: "High", normal: "Normal" };

const NEEDS: Record<Field, string> = {
  counterparty: "Who is the other party? (the company name)",
  value: "Roughly what is the deal worth? (for example $250k)",
};

export const askForInfo = (r: { type: RequestType; missing: Field[] }) => {
  const text = `To get this to the right lawyer I need a little more for this ${TYPES[r.type].label.toLowerCase()} request.`;
  return { text, blocks: [section(`${text}\n${r.missing.map((m) => `• ${NEEDS[m]}`).join("\n")}\nReply in this thread.`)] };
};

export const acknowledge = (r: Routed) => {
  const text = `Request #${r.id} is with <@${r.assignee}>. ${PRIORITY_LABEL[r.priority]} priority, due ${when(r.dueAt)}.`;
  return { text, blocks: [section(`*${facts(r)}*\n${text}`)] };
};

const buttons = (id: number, accepted: boolean) => ({
  type: "actions",
  block_id: `request-${id}`,
  elements: [
    ...(accepted
      ? []
      : [{ type: "button", action_id: "accept", text: { type: "plain_text", text: "Accept" }, style: "primary", value: String(id) }]),
    { type: "button", action_id: "done", text: { type: "plain_text", text: "Mark done" }, value: String(id) },
  ],
});

export const assign = (r: Routed) => {
  const text = `New legal request #${r.id} from <@${r.requester}>: ${esc(clip(r.summary, 200))}`;
  return {
    text,
    blocks: [section(`*${facts(r)}*\n${text}\n${PRIORITY_LABEL[r.priority]} priority · due ${when(r.dueAt)}`), buttons(r.id, false)],
  };
};

export const remind = (r: { id: number; summary: string; dueAt: Date; accepted: boolean }) => {
  const text = `Request #${r.id} is due ${when(r.dueAt)}: ${esc(clip(r.summary, 200))}`;
  return { text, blocks: [section(`:hourglass: ${text}`), buttons(r.id, r.accepted)] };
};

export const breach = (r: { id: number; summary: string; assignee: string; dueAt: Date }) => {
  const text = `Request #${r.id} for <@${r.assignee}> missed its deadline (${when(r.dueAt)}): ${esc(clip(r.summary, 200))}`;
  return { text, blocks: [section(`:rotating_light: ${text}`)] };
};

export const statusChanged = (r: { id: number; by: string; status: "accepted" | "done" }) => {
  const text = r.status === "accepted" ? `<@${r.by}> is working on request #${r.id}.` : `<@${r.by}> marked request #${r.id} done.`;
  return { text, blocks: [section(text)] };
};

export const FORM_ID = "legal-request";

/** The /legal form. private_metadata carries the channel it was opened from. */
export function requestForm(channel: string, prefill: string) {
  const option = (value: string, text: string) => ({ value, text: { type: "plain_text", text } });
  return {
    type: "modal",
    callback_id: FORM_ID,
    private_metadata: channel,
    title: { type: "plain_text", text: "Ask legal" },
    submit: { type: "plain_text", text: "Send" },
    blocks: [
      {
        type: "input",
        block_id: "type",
        label: { type: "plain_text", text: "What do you need?" },
        element: { type: "static_select", action_id: "v", options: Object.entries(TYPES).map(([k, t]) => option(k, t.label)) },
      },
      {
        type: "input",
        block_id: "summary",
        label: { type: "plain_text", text: "Describe it" },
        element: {
          type: "plain_text_input",
          action_id: "v",
          multiline: true,
          max_length: 3_000,
          ...(prefill ? { initial_value: clip(prefill, 3_000) } : {}),
        },
      },
      {
        type: "input",
        block_id: "counterparty",
        optional: true,
        label: { type: "plain_text", text: "Other party" },
        element: { type: "plain_text_input", action_id: "v", max_length: 200 },
      },
      {
        type: "input",
        block_id: "value",
        optional: true,
        label: { type: "plain_text", text: "Deal value (USD)" },
        element: { type: "number_input", action_id: "v", is_decimal_allowed: false, min_value: "0" },
      },
      {
        type: "input",
        block_id: "deadline",
        optional: true,
        label: { type: "plain_text", text: "Needed by" },
        element: { type: "datepicker", action_id: "v" },
      },
      {
        type: "input",
        block_id: "priority",
        optional: true,
        label: { type: "plain_text", text: "Is it urgent?" },
        element: { type: "static_select", action_id: "v", options: PRIORITIES.map((p) => option(p, PRIORITY_LABEL[p])) },
      },
    ],
  };
}
