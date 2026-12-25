/** Kinds of legal request, with what legal needs before anyone can start. */
export const TYPES = {
  nda: { label: "NDA", needs: ["counterparty"] },
  contract_review: { label: "Contract review", needs: ["counterparty", "value"] },
  privacy: { label: "Privacy or data protection", needs: [] },
  employment: { label: "Employment", needs: [] },
  dispute: { label: "Dispute or claim", needs: ["counterparty"] },
  regulatory: { label: "Regulatory", needs: [] },
  other: { label: "Other", needs: [] },
} as const satisfies Record<string, { label: string; needs: readonly Field[] }>;
export type RequestType = keyof typeof TYPES;
export const REQUEST_TYPES = Object.keys(TYPES) as [RequestType, ...RequestType[]];
export type Field = "counterparty" | "value";
export const PRIORITIES = ["urgent", "high", "normal"] as const;
export type Priority = (typeof PRIORITIES)[number];
export type SlaHours = Record<Priority, number>;

export interface Facts {
  type: RequestType;
  summary: string;
  counterparty: string | null;
  value: number | null;
  currency: string | null;
  /** YYYY-MM-DD, the day the requester asked for. */
  deadline: string | null;
}

const KINDS: [RequestType, RegExp][] = [
  ["nda", /\bNDAs?\b|non[- ]disclosure|confidentiality agreement/i],
  ["privacy", /\bDPA\b|\bGDPR\b|personal data|privacy|data processing|data subject|\bDSAR\b/i],
  ["employment", /\bemployee|offer letter|employment|contractor agreement|dismiss|redundan|\bhiring\b|\bhire\b|disciplinary/i],
  ["dispute", /\bdispute|\bclaim\b|lawsuit|\bsued?\b|demand letter|cease and desist|litigation|threatened legal/i],
  ["regulatory", /\bregulat|\bFCA\b|\bSEC\b|licen[cs]e (?:application|condition)|compliance (?:query|question)|sanction/i],
  ["contract_review", /\bMSA\b|\bSOW\b|contract|agreement|redline|order form|terms and conditions|\bT&Cs?\b|renewal/i],
];

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NOT_NAMES = new Set([...DAYS, ...MONTHS, "today", "tomorrow", "eod", "the", "a", "an", "our", "us", "me", "next", "this", "end"]);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n));

/** "by Friday", "tomorrow", "EOD", "31 Dec", "Dec 31", "2027-01-15": the day, in UTC, from today. A past date means next year. */
export function parseDeadline(text: string, today: Date): string | null {
  const t = text.toLowerCase();
  if (/\b(today|eod|end of (the )?day|asap|urgent(ly)?)\b/.test(t)) return iso(today);
  if (/\btomorrow\b/.test(t)) return iso(addDays(today, 1));
  const isoDate = /\b(20\d\d)-(\d\d)-(\d\d)\b/.exec(t);
  if (isoDate) return isoDate[0];
  const day = new RegExp(`\\b(?:by|before|on|until|due)\\s+(?:next\\s+|this\\s+)?(${DAYS.join("|")})\\b`).exec(t);
  if (day) {
    const ahead = (DAYS.indexOf(day[1]!) - today.getUTCDay() + 7) % 7;
    return iso(addDays(today, ahead));
  }
  const m = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS.join("|")})[a-z]*\\b|\\b(${MONTHS.join("|")})[a-z]*\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`,
  ).exec(t);
  if (m) {
    const dayNum = Number(m[1] ?? m[4]);
    const month = MONTHS.indexOf((m[2] ?? m[3])!);
    if (dayNum < 1 || dayNum > 31) return null;
    let d = new Date(Date.UTC(today.getUTCFullYear(), month, dayNum));
    if (d < today) d = new Date(Date.UTC(today.getUTCFullYear() + 1, month, dayNum));
    return iso(d);
  }
  return null;
}

const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };
const SYMBOL: Record<string, string> = { $: "USD", "£": "GBP", "€": "EUR" };

/** "$1.8M", "£250k", "€40,000", "120k GBP": the amount and its currency. */
export function parseValue(text: string): { value: number; currency: string } | null {
  const m =
    /([$£€])\s?(\d[\d,]*(?:\.\d+)?)\s?(k|m|mm|bn|thousand|million|billion)?\b/i.exec(text) ??
    /\b(\d[\d,]*(?:\.\d+)?)\s?(k|m|mm|bn|thousand|million|billion)?\s?(usd|gbp|eur)\b/i.exec(text);
  if (!m) return null;
  const symbol = m[1]!.length === 1 && SYMBOL[m[1]!];
  const [num, scale, currency] = symbol ? [m[2]!, m[3], symbol] : [m[1]!, m[2], m[3]!.toUpperCase()];
  const value = Number(num.replace(/,/g, "")) * (scale ? SCALE[scale.toLowerCase()]! : 1);
  return Number.isFinite(value) && value > 0 ? { value: Math.round(value * 100) / 100, currency } : null;
}

/** "for Axis Group", "with Globex Ltd": up to five capitalised words after for, with, from or between us and. */
export function parseCounterparty(text: string): string | null {
  for (const m of text.matchAll(/\b(?:for|with|from|between us and)\s+((?:[A-Z][\w&'.-]*)(?:\s+(?:[A-Z][\w&'.-]*|&|of)){0,4})/g)) {
    const words: string[] = [];
    // A name never runs past the end of a sentence: "for Axis Group. Counterparty sent".
    for (const w of m[1]!.split(/[.!?](?=\s)/)[0]!.split(/\s+/)) {
      if (NOT_NAMES.has(w.toLowerCase().replace(/[^a-z]/g, ""))) break;
      words.push(w);
    }
    while (words.length && /^(&|of)$/i.test(words.at(-1)!)) words.pop();
    const name = words.join(" ").replace(/[.']+$/, "");
    if (name.length >= 2) return name;
  }
  return null;
}

/** Without a model: keywords for the kind, patterns for the facts. */
export function extractByRules(text: string, today: Date): Facts {
  const type = KINDS.find(([, re]) => re.test(text))?.[0] ?? "other";
  const value = parseValue(text);
  // The summary comes from the original message, not from replies added below it.
  const original = text.split(/\n\s*\n/)[0] ?? "";
  const first =
    original
      .replace(/\s+/g, " ")
      .trim()
      .split(/(?<=[.!?])\s/)[0] ?? "";
  return {
    type,
    summary: first.length > 140 ? `${first.slice(0, 139)}…` : first,
    counterparty: parseCounterparty(text),
    value: value?.value ?? null,
    currency: value?.currency ?? null,
    deadline: parseDeadline(text, today),
  };
}

export const missing = (f: Pick<Facts, "type" | "counterparty" | "value">): Field[] =>
  TYPES[f.type].needs.filter((n) => (n === "counterparty" ? !f.counterparty : f.value === null));

export interface Rule {
  id: number;
  requestType: RequestType;
  minValue: number | null;
  assignee: string;
  priority: Priority;
}

/** The most specific rule wins: for the type, the highest value threshold the request meets, then the type alone. */
export function route(
  rules: Rule[],
  f: Pick<Facts, "type" | "value">,
  fallback: string,
): { assignee: string; priority: Priority; ruleId: number | null } {
  const fits = rules
    .filter((r) => r.requestType === f.type && (r.minValue === null || (f.value !== null && f.value >= r.minValue)))
    .sort((a, b) => (b.minValue ?? -1) - (a.minValue ?? -1));
  const r = fits[0];
  return r ? { assignee: r.assignee, priority: r.priority, ruleId: r.id } : { assignee: fallback, priority: "normal", ruleId: null };
}

/** The SLA from now, or the requester's own deadline (17:00 UTC that day) if that is sooner. */
export function dueAt(now: Date, priority: Priority, sla: SlaHours, deadline: string | null): Date {
  const bySla = new Date(now.getTime() + sla[priority] * 3_600_000);
  if (!deadline) return bySla;
  const asked = new Date(`${deadline}T17:00:00Z`);
  return asked > now && asked < bySla ? asked : bySla;
}

/** A reminder once three quarters of the time is gone. */
export const remindAt = (routedAt: Date, due: Date) => new Date(routedAt.getTime() + (due.getTime() - routedAt.getTime()) * 0.75);
