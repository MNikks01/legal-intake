import pg from "pg";
import type { SlaHours } from "../requests/domain.js";

interface Row {
  api_key_id: string;
  team_id: string;
  bot_token_enc: string;
  default_assignee: string;
  escalation_user: string;
  sla_hours: SlaHours;
  updated_at: Date;
}
export interface Workspace {
  apiKeyId: number;
  teamId: string;
  botTokenEnc: string;
  defaultAssignee: string;
  escalationUser: string;
  slaHours: SlaHours;
  updatedAt: Date;
}
const toWorkspace = (r: Row): Workspace => ({
  apiKeyId: Number(r.api_key_id),
  teamId: r.team_id,
  botTokenEnc: r.bot_token_enc,
  defaultAssignee: r.default_assignee,
  escalationUser: r.escalation_user,
  slaHours: r.sla_hours,
  updatedAt: r.updated_at,
});

export class WorkspaceRepository {
  constructor(private readonly pool: pg.Pool) {}

  async get(apiKeyId: number): Promise<Workspace | undefined> {
    const { rows } = await this.pool.query<Row>("SELECT * FROM workspaces WHERE api_key_id = $1", [apiKeyId]);
    return rows[0] && toWorkspace(rows[0]);
  }

  async byTeam(teamId: string): Promise<Workspace | undefined> {
    const { rows } = await this.pool.query<Row>("SELECT * FROM workspaces WHERE team_id = $1", [teamId]);
    return rows[0] && toWorkspace(rows[0]);
  }

  /** "taken": another key already connected this Slack workspace. */
  async save(apiKeyId: number, w: Omit<Workspace, "apiKeyId" | "updatedAt">): Promise<Workspace | "taken"> {
    try {
      const { rows } = await this.pool.query<Row>(
        `INSERT INTO workspaces (api_key_id, team_id, bot_token_enc, default_assignee, escalation_user, sla_hours)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (api_key_id) DO UPDATE SET team_id = EXCLUDED.team_id, bot_token_enc = EXCLUDED.bot_token_enc,
           default_assignee = EXCLUDED.default_assignee, escalation_user = EXCLUDED.escalation_user,
           sla_hours = EXCLUDED.sla_hours, updated_at = now()
         RETURNING *`,
        [apiKeyId, w.teamId, w.botTokenEnc, w.defaultAssignee, w.escalationUser, JSON.stringify(w.slaHours)],
      );
      return toWorkspace(rows[0]!);
    } catch (err) {
      if (err instanceof pg.DatabaseError && err.code === "23505") return "taken";
      throw err;
    }
  }
}
