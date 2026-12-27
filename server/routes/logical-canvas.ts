import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { db } from "../db.js";
import { writeAuditLogEntry } from "../lib/audit-log.js";
import { assertLabRead, assertLabWrite } from "../lib/lab-access.js";
import { canvasOwners } from "../lib/logical-canvas.js";
import { topologyCandidates } from "../lib/topology.js";
import { ValidationError } from "../lib/validation.js";

const coordinate = z.int().min(-1_000_000).max(1_000_000);
const position = z.strictObject({ x: coordinate, y: coordinate }).nullable();
const move = z.strictObject({
  kind: z.enum(["device", "vlan", "ssid"]),
  id: z.string().min(1).max(200),
  expected: position,
  position,
});

type Params = { labId: string };

export const logicalCanvasRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: Params }>("/:labId", async (req, reply) => {
    const { labId } = req.params;
    if (!assertLabRead(req, reply, labId)) return;
    if (!db.prepare("SELECT 1 FROM labs WHERE id = ?").get(labId)) {
      throw new ValidationError("Lab not found.", 404);
    }
    const positions = Object.entries(canvasOwners).flatMap(([kind, { column, table }]) =>
      db.prepare(`
        SELECT ? AS kind, owner.id, p.x, p.y
        FROM logicalCanvasPositions p
        JOIN ${table} owner ON owner.id = p.${column}
        WHERE owner.labId = ?
      `).all(kind, labId),
    );
    return {
      positions,
      dockerIds: db.prepare(`
        SELECT l.deviceId FROM dockerContainerLinks l
        JOIN devices d ON d.id = l.deviceId
        JOIN dockerImportSources s ON s.id = l.sourceId AND s.labId = d.labId
        WHERE d.labId = ?
      `).pluck().all(labId),
      lxcIds: db.prepare(`
        SELECT DISTINCT l.deviceId FROM proxmoxSyncRecords l
        JOIN devices d ON d.id = l.deviceId AND d.labId = l.labId
        WHERE d.labId = ? AND l.sourceKey LIKE 'lxc:%'
      `).pluck().all(labId),
      documentationLinks: db.prepare(`
        SELECT l.deviceId, l.documentationPageId FROM documentationDeviceLinks l
        JOIN devices d ON d.id = l.deviceId
        JOIN documentationPages p ON p.id = l.documentationPageId AND p.labId = d.labId
        WHERE d.labId = ?
      `).all(labId),
      health: db.prepare(`
        SELECT d.id, d.status, COUNT(m.id) AS monitors,
               SUM(CASE WHEN m.lastResult = 'offline' THEN 1 ELSE 0 END) AS failing,
               SUM(CASE WHEN m.lastResult = 'online' THEN 1 ELSE 0 END) AS passing
        FROM devices d
        LEFT JOIN deviceMonitors m ON m.deviceId = d.id AND m.enabled = 1 AND m.type <> 'none'
        WHERE d.labId = ? GROUP BY d.id
      `).all(labId),
      inferredLinks: topologyCandidates(labId).map(item => ({
        fromDeviceId: item.fromDeviceId,
        toDeviceId: item.peerDeviceId,
        source: item.sources.join(", "),
      })),
    };
  });

  app.put<{ Params: Params }>("/:labId", async (req, reply) => {
    const { labId } = req.params;
    if (!assertLabWrite(req, reply, labId)) return;
    const parsed = move.safeParse(req.body);
    if (!parsed.success) throw new ValidationError("Invalid logical canvas move.");
    const { kind, id, expected, position } = parsed.data;
    const { column, table } = canvasOwners[kind];

    // Compare only this owner so concurrent moves of unrelated nodes commute.
    db.transaction(() => {
      if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND labId = ?`).get(id, labId)) {
        throw new ValidationError("Canvas node not found.", 404);
      }
      const current = db.prepare(`SELECT x, y FROM logicalCanvasPositions WHERE ${column} = ?`)
        .get(id) as { x: number; y: number } | undefined;
      if (current?.x !== expected?.x || current?.y !== expected?.y) {
        throw new ValidationError("Canvas position changed. Refresh before moving this node.", 409, "CANVAS_CONFLICT");
      }
      if (current?.x === position?.x && current?.y === position?.y) return;
      if (position) {
        db.prepare(`
          INSERT INTO logicalCanvasPositions (${column}, x, y) VALUES (?, ?, ?)
          ON CONFLICT(${column}) DO UPDATE SET x = excluded.x, y = excluded.y
        `).run(id, position.x, position.y);
      } else {
        db.prepare(`DELETE FROM logicalCanvasPositions WHERE ${column} = ?`).run(id);
      }
      writeAuditLogEntry({
        user: req.authUser.username,
        action: position ? "logicalCanvas.move" : "logicalCanvas.reset",
        entityType: kind,
        entityId: id,
        summary: position ? "Pinned a logical canvas position." : "Reset a logical canvas position.",
        labIds: [labId],
      });
    }).immediate();
    return reply.status(204).send();
  });
};
