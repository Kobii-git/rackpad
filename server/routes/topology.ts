import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { assertLabRead, assertLabWrite } from "../lib/lab-access.js";
import { ValidationError } from "../lib/validation.js";
import { dismissEvidence, excludeInterface, syncTopology, topologyReview } from "../lib/topology.js";

type Params = { labId: string };
const selection = z.strictObject({ deviceIds: z.array(z.string().min(1).max(80)).min(1).max(8) });
const exclusion = z.strictObject({ excluded: z.boolean() });

export const topologyRoutes: FastifyPluginAsync = async app => {
  app.get<{ Params: Params }>("/:labId", async (req, reply) => {
    const { labId } = req.params;
    if (!assertLabRead(req, reply, labId)) return;
    if (!db.prepare("SELECT 1 FROM labs WHERE id = ?").get(labId)) throw new ValidationError("Lab not found.", 404);
    return topologyReview(labId);
  });

  app.post<{ Params: Params }>("/:labId/sync", async (req, reply) => {
    const { labId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    const parsed = selection.safeParse(req.body);
    if (!parsed.success) throw new ValidationError("Select up to eight inventory switches.");
    const results = await syncTopology(labId, [...new Set(parsed.data.deviceIds)], req.authUser.username);
    return { ...topologyReview(labId), results };
  });

  app.put<{ Params: Params & { portId: string } }>("/:labId/exclusions/:portId", async (req, reply) => {
    const { labId, portId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    const parsed = exclusion.safeParse(req.body);
    if (!parsed.success) throw new ValidationError("Expected an interface exclusion.");
    excludeInterface(labId, portId, parsed.data.excluded, req.authUser.username);
    return topologyReview(labId);
  });

  app.post<{ Params: Params & { id: string } }>("/:labId/dismiss/:id", async (req, reply) => {
    const { labId, id } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    dismissEvidence(labId, id, req.authUser.username);
    return topologyReview(labId);
  });
};
