import type { FastifyPluginAsync } from "fastify";
import { db } from "../db.js";
import { parseInventoryOptions, storedInventoryOptions } from "../lib/docker-observations.js";
import {
  assertGlobalAdmin,
  assertLabRead,
  assertLabWrite,
  getAccessibleLabIds,
} from "../lib/lab-access.js";
import {
  buildNetboxDeviceDraft,
  buildNetboxPortTemplateDraft,
  findExistingNetboxDevice,
  findExistingNetboxTemplate,
  parseNetBoxDeviceTypeYaml,
  previewNetboxDeviceTypeImport,
} from "../lib/netbox-device-type.js";
import { createId } from "../lib/ids.js";
import { initializeDevicePhysicalLayout } from "../lib/device-physical-layout.js";
import { listPortTemplates } from "../lib/port-templates.js";
import {
  addDockhandSource,
  createDockerInventoryDevice,
  fetchDockerContainersPreview,
  isDockerHostInLab,
  listDockerImportSources,
  listDockerStackMembers,
  syncDockerImportSource,
  syncDockerImportSourcesForLab,
  upsertDockerImportSource,
} from "../lib/docker-import.js";
import {
  asObject,
  optionalBoolean,
  optionalEnum,
  optionalString,
  requiredInteger,
  requiredString,
} from "../lib/validation.js";

const NETBOX_IMPORT_MODES = ["template", "device"] as const;

export const importsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { labId?: string } }>(
    "/docker/sources",
    async (req, reply) => {
      const labId = requiredString(req.query, "labId", { maxLength: 80 });
      if (!assertLabRead(req, reply, labId)) return;
      return listDockerImportSources(labId);
    },
  );

  app.get<{ Querystring: { labId?: string } }>(
    "/docker/stacks",
    async (req, reply) => {
      const labId = requiredString(req.query, "labId", { maxLength: 80 });
      if (!assertLabRead(req, reply, labId)) return;
      return listDockerStackMembers(labId);
    },
  );

  app.post("/docker/dockhand", async (req, reply) => {
    const body = asObject(req.body);
    const labId = requiredString(body, "labId", { maxLength: 80 });
    if (!assertLabWrite(req, reply, labId)) return;
    const hostId = requiredString(body, "autoImportHostDeviceId", { maxLength: 80 });
    if (!isDockerHostInLab(hostId, labId)) return reply.status(404).send({ error: "Host device not found in lab." });
    const source = await addDockhandSource(labId,
      requiredString(body, "connectionId", { maxLength: 80 }),
      requiredInteger(body, "environmentId", { min: 0, max: Number.MAX_SAFE_INTEGER }),
      hostId, body.inventoryOptions === undefined ? storedInventoryOptions(null) : parseInventoryOptions(body.inventoryOptions));
    return reply.status(201).send(source);
  });

  app.patch<{ Params: { id: string } }>(
    "/docker/sources/:id",
    async (req, reply) => {
      const source = db
        .prepare("SELECT id, labId FROM dockerImportSources WHERE id = ?")
        .get(req.params.id) as { id: string; labId: string } | undefined;
      if (!source) {
        return reply
          .status(404)
          .send({ error: "Docker import source not found." });
      }
      if (!assertLabWrite(req, reply, source.labId)) return;
      const body = asObject(req.body);
      const enabled = optionalBoolean(body, "enabled");
      const verifyTls = optionalBoolean(body, "verifyTls");
      const autoImportHostDeviceId = optionalString(body, "autoImportHostDeviceId", { maxLength: 80 });
      const options = body.inventoryOptions === undefined ? null : parseInventoryOptions(body.inventoryOptions);
      if (enabled == null && verifyTls == null && autoImportHostDeviceId === undefined && !options) {
        return reply
          .status(400)
          .send({ error: "enabled, verifyTls, autoImportHostDeviceId or inventoryOptions is required." });
      }
      if (autoImportHostDeviceId && !isDockerHostInLab(autoImportHostDeviceId, source.labId)) {
        return reply.status(404).send({ error: "Host device not found in lab." });
      }
      db.transaction(() => {
        const updatedAt = new Date().toISOString();
        db.prepare(
          `
          UPDATE dockerImportSources
          SET enabled = COALESCE(?, enabled),
              verifyTls = COALESCE(?, verifyTls),
              autoImportHostDeviceId = CASE WHEN ? THEN ? ELSE autoImportHostDeviceId END,
              inventoryOptions = COALESCE(?, inventoryOptions),
              updatedAt = ?
          WHERE id = ?
        `,
        ).run(
          enabled == null ? null : enabled ? 1 : 0,
          verifyTls == null ? null : verifyTls ? 1 : 0,
          autoImportHostDeviceId !== undefined ? 1 : 0,
          autoImportHostDeviceId ?? null,
          options ? JSON.stringify(options) : null,
          updatedAt,
          source.id,
        );
        if (options && !options.observeNetwork) {
          db.prepare("UPDATE dockerContainerLinks SET networkObservations = NULL WHERE sourceId = ?").run(source.id);
        }
      })();
      return listDockerImportSources(source.labId).find(
        (entry) => entry.id === source.id,
      );
    },
  );

  app.post("/netbox-device-type/preview", async (req, reply) => {
    if (!req.authUser) {
      return reply.status(401).send({ error: "Authentication required." });
    }

    const body = asObject(req.body);
    const yaml = requiredString(body, "yaml", { maxLength: 512_000 });
    return previewNetboxDeviceTypeImport(yaml, getAccessibleLabIds(req.authUser, req.labAccess ?? []));
  });

  app.post("/netbox-device-type/import", async (req, reply) => {
    if (!req.authUser) {
      return reply.status(401).send({ error: "Authentication required." });
    }

    const body = asObject(req.body);
    const yaml = requiredString(body, "yaml", { maxLength: 512_000 });
    const mode = optionalEnum(body, "mode", NETBOX_IMPORT_MODES) ?? "template";
    const parsed = parseNetBoxDeviceTypeYaml(yaml);
    const draft = buildNetboxPortTemplateDraft(parsed);

    if (mode === "template") {
      if (!assertGlobalAdmin(req, reply)) return;
      const existing = findExistingNetboxTemplate(
        parsed.manufacturer,
        parsed.model,
        listPortTemplates(),
      );

      if (existing) {
        return reply.status(409).send({
          error: `A port template already exists for ${parsed.manufacturer} ${parsed.model}.`,
          existingTemplate: {
            id: existing.id,
            name: existing.name,
            builtIn: existing.builtIn ?? false,
          },
        });
      }

      const id = createId("pt");
      const now = new Date().toISOString();

      db.prepare(
        `
        INSERT INTO portTemplates (id, name, description, deviceTypes, ports, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        id,
        draft.name,
        draft.description,
        JSON.stringify(draft.deviceTypes),
        JSON.stringify(draft.ports),
        now,
        now,
      );

      const created =
        listPortTemplates().find((template) => template.id === id) ?? null;
      return reply.status(201).send({ mode: "template", template: created });
    }

    const labId = requiredString(body, "labId", { maxLength: 80 });
    const hostname = requiredString(body, "hostname", { maxLength: 120 });
    if (!assertLabWrite(req, reply, labId)) return;

    const existingDevice = findExistingNetboxDevice(
      parsed.manufacturer,
      parsed.model,
      [labId],
    );
    if (existingDevice) {
      return reply.status(409).send({
        error: `A device already exists for ${parsed.manufacturer} ${parsed.model}.`,
        existingDevice,
      });
    }

    const hostnameTaken = db
      .prepare("SELECT id FROM devices WHERE labId = ? AND hostname = ?")
      .get(labId, hostname) as { id: string } | undefined;
    if (hostnameTaken) {
      return reply.status(409).send({
        error: `Hostname ${hostname} is already used in this lab.`,
      });
    }

    const deviceDraft = buildNetboxDeviceDraft(parsed);
    const deviceId = createId("d");

    const insertDevice = db.prepare(`
      INSERT INTO devices
        (id, labId, rackId, hostname, displayName, deviceType, manufacturer, model,
         serial, managementIp, macAddress, status, placement, parentDeviceId, networkMode, roomId,
         cpuCores, memoryGb, storageGb, specs, startU, heightU, face, tags, notes, lastSeen)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    const insertPort = db.prepare(`
      INSERT INTO ports (id, deviceId, name, position, kind, speed, linkState, mode, vlanId, allowedVlanIds, description, face, virtualSwitchId, macAddress)
      VALUES (@id, @deviceId, @name, @position, @kind, @speed, @linkState, @mode, @vlanId, @allowedVlanIds, @description, @face, @virtualSwitchId, @macAddress)
    `);

    const createDevice = db.transaction(() => {
      insertDevice.run(
        deviceId,
        labId,
        null,
        hostname,
        deviceDraft.displayName,
        deviceDraft.deviceType,
        deviceDraft.manufacturer,
        deviceDraft.model,
        null,
        null,
        null,
        "unknown",
        deviceDraft.placement,
        null,
        "normal",
        null,
        null,
        null,
        null,
        null,
        null,
        deviceDraft.heightU,
        null,
        null,
        deviceDraft.notes,
        null,
      );

      for (const port of draft.ports) {
        insertPort.run({
          id: createId("p"),
          deviceId,
          name: port.name,
          position: port.position,
          kind: port.kind,
          speed: port.speed ?? null,
          linkState: "down",
          mode: port.mode ?? "access",
          vlanId: null,
          allowedVlanIds: null,
          description: null,
          face: port.face ?? "front",
          virtualSwitchId: null,
          macAddress: null,
        });
      }
      initializeDevicePhysicalLayout(deviceId);
    });

    createDevice();

    const device = db
      .prepare("SELECT * FROM devices WHERE id = ?")
      .get(deviceId);
    const ports = db
      .prepare("SELECT * FROM ports WHERE deviceId = ? ORDER BY position, name")
      .all(deviceId);

    return reply.status(201).send({ mode: "device", device, ports });
  });

  app.post("/docker/preview", async (req, reply) => {
    const body = asObject(req.body);
    const labId = requiredString(body, "labId", { maxLength: 80 });
    const endpoint = requiredString(body, "endpoint", { maxLength: 500 });
    const token = optionalString(body, "token", { maxLength: 500 });
    const verifyTls = optionalBoolean(body, "verifyTls") ?? true;
    if (!assertLabWrite(req, reply, labId)) return;

    const containers = await fetchDockerContainersPreview(
      endpoint,
      token ?? undefined,
      { verifyTls },
    );
    return { containers };
  });

  app.post("/docker/import", async (req, reply) => {
    const body = asObject(req.body);
    const endpoint = requiredString(body, "endpoint", { maxLength: 500 });
    const token = optionalString(body, "token", { maxLength: 500 });
    const verifyTls = optionalBoolean(body, "verifyTls") ?? true;
    const containerId = requiredString(body, "containerId", { maxLength: 120 });
    const labId = requiredString(body, "labId", { maxLength: 80 });
    const hostDeviceId = requiredString(body, "hostDeviceId", {
      maxLength: 80,
    });
    const hostnameOverride = optionalString(body, "hostname", {
      maxLength: 120,
    });

    if (!assertLabWrite(req, reply, labId)) return;

    if (!isDockerHostInLab(hostDeviceId, labId)) {
      return reply.status(404).send({ error: "Host device not found in lab." });
    }

    const containers = await fetchDockerContainersPreview(
      endpoint,
      token ?? undefined,
      { verifyTls },
    );
    const container = containers.find((entry) => entry.id === containerId);
    if (!container) {
      return reply
        .status(404)
        .send({ error: "Container not found in preview." });
    }

    const createImportedContainer = db.transaction(() => {
      const source = upsertDockerImportSource({ labId, endpoint, token, verifyTls });
      const deviceId = createDockerInventoryDevice({
        source, hostDeviceId, container, hostname: hostnameOverride ?? container.name.slice(0, 120),
        importedAt: new Date().toISOString(),
      });
      return db.prepare("SELECT * FROM devices WHERE id = ?").get(deviceId);
    });

    const device = createImportedContainer();
    return reply.status(201).send(device);
  });

  app.post("/docker/sync", async (req, reply) => {
    if (!req.authUser) {
      return reply.status(401).send({ error: "Authentication required." });
    }

    const body = asObject(req.body);
    const labId = requiredString(body, "labId", { maxLength: 80 });
    const sourceId = optionalString(body, "sourceId", { maxLength: 80 });

    if (!assertLabWrite(req, reply, labId)) return;

    if (sourceId) {
      const source = db
        .prepare("SELECT id, labId FROM dockerImportSources WHERE id = ?")
        .get(sourceId) as { id: string; labId: string } | undefined;
      if (!source || source.labId !== labId) {
        return reply
          .status(404)
          .send({ error: "Docker import source not found." });
      }
      return syncDockerImportSource(sourceId);
    }

    return syncDockerImportSourcesForLab(labId);
  });
};
