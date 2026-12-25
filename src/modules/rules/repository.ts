import type pg from "pg";
import type { Priority, RequestType, Rule } from "../requests/domain.js";

interface Row {
  id: string;
  request_type: RequestType;
  min_value: string | null;
  assignee: string;
  priority: Priority;
}
const toRule = (r: Row): Rule => ({
  id: Number(r.id),
  requestType: r.request_type,
  minValue: r.min_value === null ? null : Number(r.min_value),
  assignee: r.assignee,
  priority: r.priority,
});

export class RuleRepository {
  constructor(private readonly pool: Pick<pg.Pool, "query">) {}

  async list(apiKeyId: number): Promise<Rule[]> {
    const { rows } = await this.pool.query<Row>(
      "SELECT id, request_type, min_value, assignee, priority FROM rules WHERE api_key_id = $1 ORDER BY request_type, min_value DESC NULLS LAST, id LIMIT 500",
      [apiKeyId],
    );
    return rows.map(toRule);
  }

  async create(apiKeyId: number, r: Omit<Rule, "id">): Promise<Rule> {
    const { rows } = await this.pool.query<Row>(
      `INSERT INTO rules (api_key_id, request_type, min_value, assignee, priority) VALUES ($1, $2, $3, $4, $5)
       RETURNING id, request_type, min_value, assignee, priority`,
      [apiKeyId, r.requestType, r.minValue, r.assignee, r.priority],
    );
    return toRule(rows[0]!);
  }

  async remove(apiKeyId: number, id: number): Promise<boolean> {
    const { rowCount } = await this.pool.query("DELETE FROM rules WHERE id = $1 AND api_key_id = $2", [id, apiKeyId]);
    return rowCount === 1;
  }
}
