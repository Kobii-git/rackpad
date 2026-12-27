import { z } from "zod/v4";
import { machineProposalInput } from "./mcp-proposals.js";
import { observationSchema, capabilities } from "./machine-schema.js";
import { inventoryResources } from "./machine-inventory.js";
import { idempotencyPattern } from "./machine-observations.js";

const string = { type: "string" };
const integer = { type: "integer" };
const timestamp = { type: "string", format: "date-time" };
const nullable = { type: ["string", "null"] };
const object = (properties: Record<string, unknown>) => ({ type: "object", properties });
const json = (schema: object) => ({ content: { "application/json": { schema } } });
const reply = (schema: object) => ({
  "200": { description: "Success or idempotent replay", ...json(schema) },
  default: { description: "Request rejected", ...json({ $ref: "#/components/schemas/Error" }) },
});
const list = (items: object, cursor: object = { type: ["integer","null"] }) => object({
  items: { type: "array", items }, next: cursor,
});
const lab = { in: "path", name: "labId", required: true, schema: string };
const limit = { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 100, default: 100 } };
const before = { in: "query", name: "before", schema: integer };
const event = object({ id: string, sequence: integer, labId: string, kind: string, occurredAt: timestamp, source: string,
  deviceId: nullable, monitorId: nullable, label: string, beforeValue: nullable, afterValue: nullable, ipAddress: nullable,
  macAddress: nullable, vlanId: nullable, ssidId: nullable, firstSeen: nullable, lastSeen: nullable, suppressed: integer });
const ingested = object({ id: string, replay: { type: "boolean" }, conflictWith: nullable });
const proposal = object({ id: string, createdAt: timestamp, expiresAt: timestamp });

export const machineOpenApi = {
  openapi: "3.1.0",
  info: { title: "Rackpad machine API", version: "1.0.0", description:
    "HTTPS only. Grant capabilities individually for a single lab. No cookie, browser or MCP credentials." },
  servers: [{ url: "/api/v1" }],
  security: [{ serviceToken: [] }],
  components: {
    securitySchemes: { serviceToken: { type: "http", scheme: "bearer", bearerFormat: "Rackpad service token" } },
    schemas: {
      Error: { ...object({ code: string, error: string, id: string, conflictWith: string }), required: ["code","error"] },
      Observation: z.toJSONSchema(observationSchema, { io: "input" }),
      Proposal: z.toJSONSchema(machineProposalInput, { io: "input" }),
      Event: event,
    },
  },
  paths: {
    "/openapi.json": { get: { summary: "Obtain this contract", responses: reply({ type: "object" }) } },
    "/me": { get: { summary: "Resolve the authenticated service identity", responses: reply(object({
      id: string, labId: string, source: string, capabilities: { type: "array", items: { type: "string", enum: capabilities } },
    })) } },
    "/labs/{labId}/inventory": { get: {
      summary: "Read a page of inventory (read)", "x-capability": "read",
      parameters: [lab, limit, { in: "query", name: "resource", schema: { type: "string", enum: Object.keys(inventoryResources), default: "devices" } },
        { in: "query", name: "after", schema: string }],
      responses: reply(list(object({ id: string }), nullable)),
    } },
    "/labs/{labId}/observations": {
      get: { summary: "Read newest observations first (read)", "x-capability": "read", parameters: [lab, limit, before,
        { in: "query", name: "conflicts", schema: { type: "boolean" } }],
        responses: reply(list(object({ sequence: integer, id: string, source: string, labId: string, tokenId: string,
          kind: string, observedAt: timestamp, receivedAt: timestamp, subjectId: string, value: { type: "object" }, priorValue: { type: ["object","null"] }, conflictWith: nullable }))) },
      post: {
        summary: "Ingest one observation (ingest)", "x-capability": "ingest",
        description: "Source must match the service. Use UTC timestamps with milliseconds. Keys live for the retention period.",
        parameters: [lab, { in: "header", name: "Idempotency-Key", required: true, schema: { type: "string", pattern: idempotencyPattern.source } }],
        requestBody: { required: true, ...json({ $ref: "#/components/schemas/Observation" }) },
        responses: { ...reply(ingested), "201": { description: "Observation accepted", ...json(ingested) },
          "409": { description: "Conflicting observation recorded", ...json({ $ref: "#/components/schemas/Error" }) } },
      },
    },
    "/labs/{labId}/events": { get: { summary: "Read lab events (read)", "x-capability": "read",
      parameters: [lab, limit, before], responses: reply(list({ $ref: "#/components/schemas/Event" })) } },
    "/labs/{labId}/proposals": {
      get: { summary: "Review live proposals (read)", "x-capability": "read", parameters: [lab],
        responses: reply({ type: "array", items: object({ ...proposal.properties, kind: string, batch: { type: "object" },
          summary: { type: "object" }, appliedAt: nullable }) }) },
      post: { summary: "Preview inventory creation or device updates (propose)", "x-capability": "propose", parameters: [lab],
        requestBody: { required: true, ...json({ $ref: "#/components/schemas/Proposal" }) },
        responses: { ...reply(proposal), "201": { description: "Proposal created for one hour", ...json(proposal) } } },
    },
    "/labs/{labId}/proposals/{id}/apply": { post: {
      summary: "Apply an unchanged proposal once (apply)", "x-capability": "apply",
      parameters: [lab, { in: "path", name: "id", schema: string, required: true }],
      responses: reply(object({ id: string, appliedAt: timestamp, replay: { type: "boolean" } })),
    } },
  },
  webhooks: {
    event: { post: { security: [], summary: "Signed lab event notification",
      description: "Verify X-Rackpad-Signature as sha256= followed by HMAC-SHA256 hex of the timestamp, a dot, then the raw body.",
      parameters: ["X-Rackpad-Timestamp", "X-Rackpad-Event-Id", "X-Rackpad-Signature"]
        .map(name => ({ name, in: "header", required: true, schema: string })),
      requestBody: { required: true, ...json(object({ version: { const: 1 }, event: { $ref: "#/components/schemas/Event" } })) },
      responses: { "2XX": { description: "Event accepted" } },
    } },
  },
};
