import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams } from "../../lib/params.js";
import { REQUEST_TYPES } from "./domain.js";
import { STATUSES, type RequestRepository } from "./repository.js";

const ListQuery = z.object({
  status: z.enum(STATUSES).optional(),
  type: z.enum(REQUEST_TYPES).optional(),
  before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** Read side for the legal team: the queue, one request, and how the team is doing against its deadlines. */
export function requestRoutes(deps: { repo: RequestRepository; authenticate: RequestHandler }): Router {
  const router = Router();
  router.get("/v1/requests", deps.authenticate, async (req, res) => {
    const q = ListQuery.parse(req.query);
    const items = await deps.repo.list(res.locals.apiKeyId!, q);
    res.json({ items, next: items.length === q.limit ? items.at(-1)!.id : null });
  });
  router.get("/v1/requests/:id", deps.authenticate, async (req, res) => {
    const r = await deps.repo.get(res.locals.apiKeyId!, IdParams.parse(req.params).id);
    if (!r) return void res.status(404).json({ error: "Request not found" });
    res.json(r);
  });
  router.get("/v1/summary", deps.authenticate, async (_req, res) => void res.json(await deps.repo.summary(res.locals.apiKeyId!)));
  return router;
}
