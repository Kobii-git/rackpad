import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { assertLabRead, assertLabWrite } from "../lib/lab-access.js";
import { ValidationError } from "../lib/validation.js";
import { bindStorageDisk, refreshStorage, saveStorageSource, storageSources } from "../lib/storage-observations.js";

type Target = { Params: { labId: string; deviceId: string } };

const settings = z.strictObject({
  endpoint: z.string().min(1).max(512), enabled: z.boolean(),
  apiKey: z.string().trim().min(8).max(500).regex(/^[!-~]+$/).optional(), clearKey: z.boolean().optional(),
});
const mapping = z.strictObject({
  diskKey: z.string().min(1).max(180), driveId: z.string().min(1).max(80).nullable(), automatic: z.boolean(),
});

export const storageObservationRoutes: FastifyPluginAsync = async app => {
  app.get<{ Params: { labId: string } }>("/:labId", async (req, reply) => {
    if (!assertLabRead(req, reply, req.params.labId)) return;
    return storageSources(req.params.labId);
  });
  app.put<Target>("/:labId/:deviceId", async (req, reply) => {
    const { labId, deviceId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    if (!db.prepare("SELECT 1 FROM devices WHERE labId=? AND id=?").get(labId, deviceId)) {
      throw new ValidationError("Storage device not found.", 404);
    }
    const config = settings.safeParse(req.body);
    if (!config.success) throw new ValidationError("Invalid storage settings.");
    saveStorageSource(labId, deviceId, req.authUser.username, config.data);
    return reply.status(204).send();
  });
  app.put<Target>("/:labId/:deviceId/mapping", async (req, reply) => {
    const { labId, deviceId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    const data = mapping.safeParse(req.body);
    if (!data.success) throw new ValidationError("Invalid storage disk mapping.");
    bindStorageDisk(labId, deviceId, req.authUser.username, data.data.diskKey, data.data.driveId, data.data.automatic);
    return reply.status(204).send();
  });
  app.post<Target>("/:labId/:deviceId/refresh", async (req, reply) => {
    const { labId, deviceId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    await refreshStorage(labId, deviceId, req.authUser.username);
    return reply.status(204).send();
  });
};
