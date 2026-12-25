import { z } from "zod";

export const TeamId = z.string().regex(/^T[A-Z0-9]{2,20}$/, "must be a Slack team id, like T024BE7LD");
export const UserId = z.string().regex(/^[UW][A-Z0-9]{2,20}$/, "must be a Slack user id, like U024BE7LD");
const ChannelId = z.string().regex(/^[CDG][A-Z0-9]{2,20}$/);
const Ts = z.string().regex(/^\d{1,12}\.\d{1,8}$/);

/** The message events we act on. Everything else Slack sends is acknowledged and ignored. */
const MessageEvent = z.object({
  type: z.enum(["app_mention", "message"]),
  user: UserId.optional(),
  text: z.string().max(40_000).default(""),
  channel: ChannelId,
  channel_type: z.string().optional(),
  ts: Ts,
  thread_ts: Ts.optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
});
export type MessageEvent = z.infer<typeof MessageEvent>;

export const EventEnvelope = z.discriminatedUnion("type", [
  z.object({ type: z.literal("url_verification"), challenge: z.string().max(200) }),
  z.object({
    type: z.literal("event_callback"),
    team_id: TeamId,
    event_id: z.string().max(64),
    event: z.looseObject({ type: z.string() }),
  }),
]);
export const parseMessageEvent = (e: unknown) => MessageEvent.safeParse(e);

/** A slash command arrives form-encoded. */
export const Command = z.object({
  team_id: TeamId,
  user_id: UserId,
  channel_id: ChannelId,
  command: z.string().max(40),
  text: z.string().max(4_000).default(""),
  trigger_id: z.string().min(1).max(200),
});

const Input = z.object({ value: z.string().max(4_000).nullish() }).partial();
const Select = z.object({ selected_option: z.object({ value: z.string().max(64) }).nullish() }).partial();
const DatePick = z
  .object({
    selected_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
  })
  .partial();
/** state.values is block_id -> action_id -> element state. */
const Values = z.record(z.string(), z.record(z.string(), z.looseObject({ ...Input.shape, ...Select.shape, ...DatePick.shape })));

export const Interaction = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("view_submission"),
    team: z.object({ id: TeamId }),
    user: z.object({ id: UserId }),
    view: z.object({
      id: z.string().max(64),
      callback_id: z.string().max(64),
      private_metadata: z.string().max(3_000),
      state: z.object({ values: Values }),
    }),
  }),
  z.object({
    type: z.literal("block_actions"),
    team: z.object({ id: TeamId }),
    user: z.object({ id: UserId }),
    actions: z
      .array(z.object({ action_id: z.string().max(64), value: z.string().max(64).optional() }))
      .min(1)
      .max(5),
  }),
]);
export type Interaction = z.infer<typeof Interaction>;
export type FormValues = z.infer<typeof Values>;
