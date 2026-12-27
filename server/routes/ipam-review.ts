import type { FastifyPluginAsync } from "fastify";
import { z } from "zod/v4";
import { db } from "../db.js";
import { writeAuditLogEntry } from "../lib/audit-log.js";
import { createId } from "../lib/ids.js";
import {
  addressInput, containsV6, importInput, ipv6Address, ipv6Prefix, overlapsV6, prefixInput, sourceName,
} from "../lib/ipam-model.js";
import { ingestIpamObservations } from "../lib/ipam-observations.js";
import { IPAM_LIMITS } from "../lib/ipam-schema.js";
import { deviceAddresses, reconcileIpam } from "../lib/ipam-reconciliation.js";
import { assertLabRead, assertLabWrite } from "../lib/lab-access.js";
import { requiredString, ValidationError } from "../lib/validation.js";

function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".");
    throw new ValidationError(field ? "Invalid IPAM field " + field + "." : "Invalid IPAM request.", 422);
  }
  return result.data;
}
function audit(user: string, labId: string, action: string, summary: string) {
  writeAuditLogEntry({ user, action: "ipam." + action, summary, entityType: "Lab", entityId: labId, labIds: [labId] });
}

const exception = z.strictObject({
  labId: z.string().trim().min(1).max(120), issueKey: z.string().regex(/^[a-f0-9]{64}$/), reason: sourceName.nullable(),
});
type Scope = { Querystring: { labId: string } };
type Target = Scope & { Params: { id: string } };

export const ipamReviewRoutes: FastifyPluginAsync = async app => {
  app.get<Scope>("/reconciliation", async (req,reply) => {
    const labId = requiredString(req.query, "labId", { maxLength: 120 });
    if (!assertLabRead(req,reply,labId)) return;
    return reconcileIpam(labId);
  });

  app.get<{ Querystring: { labId: string; deviceId: string } }>("/ipv6/addresses", async (req, reply) => {
    const labId = requiredString(req.query, "labId", { maxLength: 120 });
    if (!assertLabRead(req,reply,labId)) return;
    return deviceAddresses(labId, requiredString(req.query,"deviceId",{ maxLength: 120 }));
  });

  app.post("/ipv6/prefixes", async (req,reply) => {
    const body = parse(prefixInput,req.body);
    const { labId, vlanId } = body;
    if (!assertLabWrite(req,reply,labId)) return;
    const cidr = ipv6Prefix(body.cidr);
    return db.transaction(() => {
      if (!db.prepare("SELECT 1 FROM labs WHERE id=?").get(labId)) throw new ValidationError("Lab not found.", 404);
      if (vlanId && !db.prepare("SELECT 1 FROM vlans WHERE labId=? AND id=?").get(labId,vlanId)) {
        throw new ValidationError("VLAN not found in this lab.", 422);
      }
      const prefixes = db.prepare("SELECT id,cidr FROM ipv6Prefixes WHERE labId=?").all(labId) as { id: string; cidr: string }[];
      if (body.id && !prefixes.some(p => p.id === body.id)) throw new ValidationError("Prefix not found.",404);
      if (prefixes.some(p => p.id !== body.id && overlapsV6(cidr,p.cidr))) {
        throw new ValidationError("Overlapping IPv6 prefix.",409);
      }
      const id = body.id ?? createId("prefix");
      if (body.id) {
        const attached = db.prepare("SELECT ipAddress FROM ipv6Addresses WHERE prefixId=? AND labId=?").pluck().all(id,labId) as string[];
        if (attached.some(ip => !containsV6(cidr,ip))) throw new ValidationError("Assigned addresses outside this prefix.",409);
        db.prepare("UPDATE ipv6Prefixes SET name=?,cidr=?,vlanId=? WHERE id=? AND labId=?")
          .run(body.name,cidr,vlanId,id,labId);
      } else {
        db.prepare("INSERT INTO ipv6Prefixes (id,labId,name,cidr,vlanId) VALUES (?,?,?,?,?)")
          .run(id,labId,body.name,cidr,vlanId);
      }
      audit(req.authUser.username,labId,"prefix.save","Saved IPv6 prefix " + id);
      return { ...body, id, cidr };
    })();
  });

  app.delete<Target>("/ipv6/prefixes/:id", async (req,reply) => {
    const labId = requiredString(req.query, "labId", { maxLength: 120 });
    if (!assertLabWrite(req,reply,labId)) return;
    const { id } = req.params;
    return db.transaction(() => {
      if (db.prepare("SELECT 1 FROM ipv6Addresses WHERE prefixId=? AND labId=?").get(id,labId)) {
        throw new ValidationError("Remove attached IPv6 addresses first.",409);
      }
      if (!db.prepare("DELETE FROM ipv6Prefixes WHERE id=? AND labId=?").run(id,labId).changes) {
        throw new ValidationError("Prefix not found.",404);
      }
      audit(req.authUser.username,labId,"prefix.delete","Deleted IPv6 prefix " + id);
      return { deleted: true };
    })();
  });

  app.post("/ipv6/addresses", async (req,reply) => {
    const body = parse(addressInput,req.body);
    const { labId, prefixId, deviceId, hostname } = body;
    if (!assertLabWrite(req,reply,labId)) return;
    const ipAddress = ipv6Address(body.ipAddress);
    return db.transaction(() => {
      const prefix = db.prepare("SELECT cidr FROM ipv6Prefixes WHERE id=? AND labId=?").pluck().get(prefixId,labId) as string | undefined;
      if (!prefix || !containsV6(prefix,ipAddress)) throw new ValidationError("Address outside the selected prefix.",422);
      if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND labId=?").get(deviceId,labId)) {
        throw new ValidationError("Device not found in this lab.",422);
      }
      const id = body.id ?? createId("ipv6");
      if (db.prepare("SELECT 1 FROM ipv6Addresses WHERE labId=? AND ipAddress=? AND id<>?").get(labId,ipAddress,id)) {
        throw new ValidationError("IPv6 address already assigned.",409);
      }
      if (body.id) {
        if (!db.prepare("UPDATE ipv6Addresses SET prefixId=?,deviceId=?,ipAddress=?,hostname=? WHERE id=? AND labId=?")
          .run(prefixId,deviceId,ipAddress,hostname,id,labId).changes) throw new ValidationError("Address not found.",404);
      } else {
        db.prepare("INSERT INTO ipv6Addresses (id,labId,prefixId,deviceId,ipAddress,hostname) VALUES (?,?,?,?,?,?)")
          .run(id,labId,prefixId,deviceId,ipAddress,hostname);
      }
      audit(req.authUser.username,labId,"address.save","Saved IPv6 assignment " + id);
      return { ...body, id, ipAddress };
    })();
  });

  app.delete<Target>("/ipv6/addresses/:id", async (req,reply) => {
    const labId = requiredString(req.query, "labId", { maxLength: 120 });
    if (!assertLabWrite(req,reply,labId)) return;
    const { id } = req.params;
    return db.transaction(() => {
      if (!db.prepare("DELETE FROM ipv6Addresses WHERE id=? AND labId=?").run(id,labId).changes) {
        throw new ValidationError("Address not found.",404);
      }
      audit(req.authUser.username,labId,"address.delete","Deleted IPv6 assignment " + id);
      return { deleted: true };
    })();
  });

  app.post("/reconciliation/import", { bodyLimit: 2 * 1024 * 1024 }, async (req,reply) => {
    const input = parse(importInput,req.body);
    if (!assertLabWrite(req,reply,input.labId)) return;
    return db.transaction(() => {
      const result = ingestIpamObservations({ ...input, source: "manual:" + input.source });
      audit(req.authUser.username,input.labId,"observations.import",
        `Imported ${result.inserted} observations, refreshed ${result.unchanged} and retired ${result.retired}`);
      return result;
    })();
  });

  app.post("/reconciliation/expected", async (req,reply) => {
    const { labId, issueKey, reason } = parse(exception,req.body);
    if (!assertLabWrite(req,reply,labId)) return;
    return db.transaction(() => {
      if (reason) {
        if (!reconcileIpam(labId).rows.some(row => row.issueKey === issueKey && row.status !== "matched")) {
          throw new ValidationError("This discrepancy no longer exists.",409);
        }
        db.prepare(`INSERT INTO ipamExceptions (labId,issueKey,reason,createdAt) VALUES (?,?,?,?)
          ON CONFLICT(labId,issueKey) DO UPDATE SET reason=excluded.reason,createdAt=excluded.createdAt`)
          .run(labId,issueKey,reason,new Date().toISOString());
        if (db.prepare("SELECT 1 FROM ipamExceptions WHERE labId=? LIMIT 1 OFFSET ?").get(labId,IPAM_LIMITS.exceptions)) {
          throw new ValidationError("Exception limit reached.",409);
        }
      } else {
        db.prepare("DELETE FROM ipamExceptions WHERE labId=? AND issueKey=?").run(labId,issueKey);
      }
      audit(req.authUser.username,labId,"exception.update",reason ? "Marked discrepancy expected" : "Removed exception");
      return { issueKey, reason };
    })();
  });
};
