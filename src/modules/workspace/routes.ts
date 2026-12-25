import express, { Router, type RequestHandler } from "express";
import { encrypt } from "../../lib/crypto.js";
import type { Workspace, WorkspaceRepository } from "./repository.js";
import { WorkspaceBody } from "./schemas.js";

// The bot token is never sent back.
const view = (w: Workspace) => ({
  teamId: w.teamId,
  defaultAssignee: w.defaultAssignee,
  escalationUser: w.escalationUser,
  slaHours: w.slaHours,
  updatedAt: w.updatedAt,
});

/** Connects one Slack workspace to an API key: its bot token, who gets unrouted requests, who hears about missed deadlines. */
export function workspaceRoutes(deps: { repo: WorkspaceRepository; authenticate: RequestHandler; tokenKey: Buffer }): Router {
  const router = Router();
  router.get("/v1/workspace", deps.authenticate, async (_req, res) => {
    const w = await deps.repo.get(res.locals.apiKeyId!);
    if (!w) return void res.status(404).json({ error: "No Slack workspace connected yet" });
    res.json(view(w));
  });
  router.put("/v1/workspace", deps.authenticate, express.json({ limit: "10kb" }), async (req, res) => {
    const b = WorkspaceBody.parse(req.body);
    const saved = await deps.repo.save(res.locals.apiKeyId!, { ...b, botTokenEnc: encrypt(b.botToken, deps.tokenKey) });
    if (saved === "taken") return void res.status(409).json({ error: "That Slack workspace is connected to another key" });
    res.json(view(saved));
  });
  return router;
}
