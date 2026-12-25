import express, { Router, type RequestHandler } from "express";
import { IdParams } from "../../lib/params.js";
import type { RuleRepository } from "./repository.js";
import { RuleBody } from "./schemas.js";

/** Routing rules: which lawyer gets which kind of request, and from what deal value. */
export function ruleRoutes(deps: { repo: RuleRepository; authenticate: RequestHandler; idempotent: RequestHandler }): Router {
  const router = Router();
  router.get("/v1/rules", deps.authenticate, async (_req, res) => void res.json({ items: await deps.repo.list(res.locals.apiKeyId!) }));
  router.post("/v1/rules", deps.authenticate, express.json({ limit: "10kb" }), deps.idempotent, async (req, res) => {
    res.status(201).json(await deps.repo.create(res.locals.apiKeyId!, RuleBody.parse(req.body)));
  });
  router.delete("/v1/rules/:id", deps.authenticate, async (req, res) => {
    const { id } = IdParams.parse(req.params);
    if (!(await deps.repo.remove(res.locals.apiKeyId!, id))) return void res.status(404).json({ error: "Rule not found" });
    res.status(204).end();
  });
  return router;
}
