import { z } from "zod";
import { TeamId, UserId } from "../slack/schemas.js";

const Hours = z
  .number()
  .int()
  .min(1)
  .max(24 * 60);
export const SlaHours = z.object({ urgent: Hours, high: Hours, normal: Hours });
export const WorkspaceBody = z.object({
  teamId: TeamId,
  botToken: z.string().regex(/^xoxb-[\w-]{10,200}$/, "must be a Slack bot token (xoxb-…)"),
  defaultAssignee: UserId,
  escalationUser: UserId,
  slaHours: SlaHours.default({ urgent: 4, high: 24, normal: 72 }),
});
