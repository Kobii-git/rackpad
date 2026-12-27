import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { db } from "../db.js";
import { createId } from "./ids.js";
import { writeAuditLogEntry } from "./audit-log.js";
import { inMaintenance } from "./availability.js";
import { requestPinnedUrl, resolveRoutableHost } from "./net-guard.js";
import { canEncryptSecrets, decryptSecret, encryptSecret } from "./secret-crypto.js";
import { ValidationError } from "./validation.js";

type Hook = { id: string; name: string; labId: string; revision: number; urlEnc: string; secretEnc: string; cursor: number };
type Event = { id: string; sequence: number; labId: string; deviceId: string | null; kind: string; occurredAt: string };
export const EVENT_FIELDS = "sequence,id,labId,deviceId,monitorId,kind,source,label,beforeValue,afterValue,ipAddress,macAddress,vlanId,ssidId,occurredAt,firstSeen,lastSeen,suppressed";
const retryDelaysMs = [15_000, 60_000, 300_000, 1_800_000] as const;
const signingKey = () => randomBytes(32).toString("base64url");

function parseDestination(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new ValidationError("Invalid webhook destination."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw new ValidationError("Use HTTPS without credentials, query parameters or a fragment.");
  return url;
}

export async function validateDestination(body: unknown) {
  const input = z.strictObject({ name: z.string().trim().min(1).max(80), url: z.string().trim().max(2048) }).safeParse(body);
  if (!input.success) throw new ValidationError("Invalid webhook name or destination.");
  if (!canEncryptSecrets()) throw new ValidationError("Configure RACKPAD_SECRET_KEY before creating webhooks.");
  const url = parseDestination(input.data.url);
  try { await resolveRoutableHost(url); }
  catch { throw new ValidationError("Webhook destination unavailable or blocked."); }
  return { name: input.data.name, url };
}

export function createWebhook(labId: string, destination: { name: string; url: URL }) {
  if (db.prepare("SELECT 1 FROM machineWebhooks WHERE labId=? LIMIT 1 OFFSET 7").get(labId))
    throw new ValidationError("At most eight webhooks per lab.", 409);
  const id = createId("hook");
  const secret = signingKey();
  db.prepare(`INSERT INTO machineWebhooks(id,labId,name,urlEnc,secretEnc,createdAt,cursor)
    VALUES(?,?,?,?,?,?,(SELECT COALESCE(MAX(sequence),0) FROM availabilityEvents WHERE labId=?))`)
    .run(id, labId, destination.name, encryptSecret(destination.url.href), encryptSecret(secret), new Date().toISOString(), labId);
  return { id, secret };
}

export function rotateWebhook(labId: string, id: string) {
  if (!canEncryptSecrets()) throw new ValidationError("Webhook encryption unavailable.");
  const secret = signingKey();
  if (!db.prepare("UPDATE machineWebhooks SET secretEnc=?,revision=revision+1 WHERE id=? AND labId=?")
    .run(encryptSecret(secret), id, labId).changes) throw new ValidationError("Webhook not found.", 404);
  return { id, secret };
}

// Queue only events created after subscription. Keep cursor and delivery rows
// atomic and do not perform HTTP or DNS work inside the inventory transaction.
function enqueue(now: string) {
  const insert = db.prepare(`INSERT INTO machineDeliveries(webhookId,eventId,nextAttemptAt)
    VALUES (?,?,?) ON CONFLICT(webhookId,eventId) DO NOTHING`);
  db.transaction(() => {
    const hooks = db.prepare("SELECT id,labId,cursor FROM machineWebhooks").all() as Pick<Hook,"id"|"labId"|"cursor">[];
    for (const hook of hooks) {
      const events = db.prepare(`SELECT id,sequence,suppressed FROM availabilityEvents
        WHERE labId=? AND sequence>? ORDER BY sequence LIMIT 100`)
        .all(hook.labId, hook.cursor) as { id: string; sequence: number; suppressed: number }[];
      for (const event of events) if (!event.suppressed) insert.run(hook.id, event.id, now);
      if (events.length) db.prepare("UPDATE machineWebhooks SET cursor=? WHERE id=?")
        .run(events[events.length - 1].sequence, hook.id);
    }
  })();
}

async function deliver(webhookId: string, eventId: string, attempts: number, now: number) {
  const hook = db.prepare("SELECT * FROM machineWebhooks WHERE id=?").get(webhookId) as Hook | undefined;
  if (!hook) return;
  const event = db.prepare(`SELECT ${EVENT_FIELDS} FROM availabilityEvents
    WHERE id=? AND labId=? AND suppressed=0`).get(eventId, hook.labId) as Event | undefined;
  if (!event) return;
  if (event.deviceId && inMaintenance(event.deviceId, new Date(now).toISOString())) {
    db.prepare("DELETE FROM machineDeliveries WHERE eventId=? AND webhookId=?").run(eventId, webhookId);
    return;
  }
  let status: number | null = null;
  try {
    const body = JSON.stringify({ version: 1, event });
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", decryptSecret(hook.secretEnc)).update(timestamp + "." + body).digest("hex");
    const result = await requestPinnedUrl(parseDestination(decryptSecret(hook.urlEnc)), {
      method: "POST", timeoutMs: 5000, deadlineMs: Date.now() + 5000, maxRedirects: 0, body,
      headers: { "Content-Type": "application/json", "X-Rackpad-Event-Id": event.id,
        "X-Rackpad-Timestamp": timestamp, "X-Rackpad-Signature": "sha256=" + signature },
    });
    status = result.statusCode;
  } catch {
    // Never store response bodies, endpoint addresses or transport details.
  }
  if (!db.open) return;
  const state = status !== null && status >= 200 && status < 300 ? "delivered" :
    attempts >= retryDelaysMs.length ? "failed" : "pending";
  const next = state === "pending" ? new Date(now + retryDelaysMs[attempts]).toISOString() : null;
  db.transaction(() => {
    const result = db.prepare(`UPDATE machineDeliveries SET state=?,attempts=attempts+1,nextAttemptAt=?,lastAttemptAt=?,statusCode=?
      WHERE webhookId=? AND eventId=? AND attempts=? AND state='pending'
        AND EXISTS(SELECT 1 FROM machineWebhooks WHERE id=? AND revision=? AND labId=?)`)
      .run(state, next, new Date(now).toISOString(), status, hook.id, event.id, attempts, hook.id, hook.revision, hook.labId);
    if (result.changes && state === "failed")
      writeAuditLogEntry({ user: "system", action: "machine.webhook.failed", entityType: "MachineWebhook",
        entityId: hook.id, labIds: [hook.labId], summary: "Webhook failed after five delivery attempts." });
  })();
}

let busy = false;
export async function deliverMachineWebhooks(now = Date.now()) {
  if (busy) return;
  busy = true;
  try {
    const timestamp = new Date(now).toISOString();
    enqueue(timestamp);
    const due = db.prepare(`SELECT webhookId,eventId,attempts FROM machineDeliveries
      WHERE state='pending' AND nextAttemptAt<=? ORDER BY nextAttemptAt LIMIT 20`).all(timestamp) as
      { webhookId: string; eventId: string; attempts: number }[];
    for (let index = 0; index < due.length && db.open; index += 4) {
      await Promise.all(due.slice(index, index + 4).map(item =>
        deliver(item.webhookId, item.eventId, item.attempts, now)));
    }
  } finally {
    busy = false;
  }
}

export function startMachineWebhooks() {
  const timer = setInterval(() => {
    void deliverMachineWebhooks().catch(() => console.error("[rackpad] webhook processing failed"));
  }, 5000);
  timer.unref();
  return () => clearInterval(timer);
}
