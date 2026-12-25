import { z } from "zod";
import { PRIORITIES, REQUEST_TYPES } from "../requests/domain.js";
import { UserId } from "../slack/schemas.js";

export const RuleBody = z.object({
  requestType: z.enum(REQUEST_TYPES),
  minValue: z.number().nonnegative().max(1e13).nullable().default(null),
  assignee: UserId,
  priority: z.enum(PRIORITIES).default("normal"),
});
