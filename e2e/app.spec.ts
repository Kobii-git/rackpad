import { createStarterTemplate, createHardwareModule, replacePortBlock } from "../src/lib/hardware-template-builder";
import { rackCableFixture, rackShelfCableFixture } from "./fixtures/rack-cables";
import { devicePlacementState } from "../src/lib/rack-studio";
import type { Device, Port } from "../src/lib/types";
import AxeBuilder from "@axe-core/playwright";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import packageJson from "../package.json" with { type: "json" };

let token = "";

test("bundled fonts load successfully without fallback", async ({ page }) => {
  const failures: string[] = [];
  page.on("response", (response) => {
    if (response.request().resourceType() === "font" && !response.ok()) {
      failures.push(`${response.status()} ${response.url()}`);
    }
  });
  page.on("requestfailed", (request) => {
    if (request.resourceType() === "font") failures.push(request.url());
  });
  await page.goto("/");
  const statuses = await page.evaluate(async () => {
    const faces = [
      ...[400, 500, 600, 700].map((weight) => `${weight} 16px "IBM Plex Sans"`),
      ...[400, 500, 600].map((weight) => `${weight} 16px "IBM Plex Mono"`),
    ];
    return Promise.all(
      faces.map(async (face) => {
        const loaded = await document.fonts.load(face, "Rackpad 123");
        return {
          face,
          loaded:
            loaded.length > 0 &&
            loaded.every((font) => font.status === "loaded"),
        };
      }),
    );
  });
  expect(failures).toEqual([]);
  expect(statuses).toHaveLength(7);
  for (const status of statuses) expect(status.loaded, status.face).toBe(true);
});

const primaryRoutes = [
  "/",
  "/labs",
  "/racks",
  "/devices",
  "/compute",
  "/storage",
  "/wifi",
  "/discovery",
  "/imports",
  "/monitoring",
  "/ports",
  "/cables",
  "/networks",
  "/reports",
  "/audit-log",
  "/visualizer",
  "/documentation",
  "/admin",
];

test("storage workspace and dense device topology stay readable", async ({
  page,
}) => {
  await authenticate(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/storage");
  await expect(
    page.getByRole("heading", { name: "Storage", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Raw capacity", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Missing pool members", { exact: false }),
  ).toBeVisible();

  await page.getByRole("tab", { name: /Drive-bay templates/ }).click();
  await expect(
    page.getByRole("spinbutton", { name: "Slot count", exact: true }),
  ).toHaveValue("12");
  await expect(page.getByTitle("Bay 12", { exact: true })).toBeVisible();

  await page.getByRole("tab", { name: /Drives/ }).click();
  await expect(page.getByText("DEMO-STORE-01", { exact: false })).toBeVisible();
  await page.goto("/storage?tab=drives&driveId=drv_demo_1");
  await expect(
    page.getByRole("textbox", { name: "Serial", exact: true }),
  ).toHaveValue("DEMO-STORE-01");
  await page.getByRole("tab", { name: /Logical pools/ }).click();
  await expect(page.getByText("tank", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open pool tank", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Edit pool tank", exact: true }),
  ).toBeVisible();

  await page.evaluate(() => localStorage.setItem("rackpad-theme", "dark"));
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto("/devices/d_srv_nas?tab=storage");
  await expect(page.getByRole("tab", { name: /Storage/ })).toHaveAttribute(
    "data-state",
    "active",
  );
  await expect(page.getByText("Bay 24", { exact: true })).toBeVisible();
  await expect(page.getByText("tank", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("DEMO-STORE-06", { exact: false })).toBeVisible();
  await expect(
    page.getByText("Missing", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByTestId("device-storage-attention")).toContainText("2");

  const crossDeviceMember = page
    .locator("[data-pool-member-row]")
    .filter({ hasText: "DEMO-STORE-05" })
    .first();
  await crossDeviceMember.hover();
  await expect(
    page.locator('[data-pool-member-row][data-pool-highlighted="true"]'),
  ).toHaveCount(6);
  await expect(
    page.locator('button[data-pool-highlighted="true"]'),
  ).toHaveCount(4);
  await expect(
    page.getByRole("button", { name: "Open pool tank", exact: true }),
  ).toBeVisible();
  await crossDeviceMember.getByRole("checkbox").focus();
  await expect(
    page.locator('[data-pool-member-row][data-pool-highlighted="true"]'),
  ).toHaveCount(6);
  await expect(
    page.locator('button[data-pool-highlighted="true"]'),
  ).toHaveCount(4);

  await page.getByRole("button", { name: "New pool", exact: true }).click();
  const assignedElsewhereMember = page
    .locator("[data-pool-member-row]")
    .filter({ hasText: "DEMO-STORE-01" })
    .first();
  await expect(assignedElsewhereMember.getByRole("checkbox")).toBeDisabled();
  await assignedElsewhereMember.focus();
  await expect(assignedElsewhereMember).toBeFocused();
  await expect(
    page.locator('[data-pool-member-row][data-pool-highlighted="true"]'),
  ).toHaveCount(6);
  await expect(
    page.locator('button[data-pool-highlighted="true"]'),
  ).toHaveCount(4);
});

test("storage header actions, keyboard rows, duplication, and replacement work end to end", async ({
  page,
  request,
}) => {
  await authenticate(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  const hostname = `storage-workflow-${suffix}`;
  const serial = `STORAGE-OLD-${suffix}`;
  const replacementSerial = `STORAGE-NEW-${suffix}`;
  const poolName = `storage-pool-${suffix}`;
  let deviceId = "";
  let poolId = "";
  let oldDriveId = "";
  let duplicateDriveId = "";
  let replacementDriveId = "";

  try {
    const deviceResponse = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname,
        deviceType: "storage",
        placement: "room",
        status: "online",
        driveBayTemplateId: "storage-4x3-5",
      },
    });
    expect(deviceResponse.status(), await deviceResponse.text()).toBe(201);
    deviceId = ((await deviceResponse.json()) as { id: string }).id;
    const slotsResponse = await request.get(
      `/api/storage/drive-slots?deviceId=${deviceId}`,
      { headers },
    );
    expect(slotsResponse.ok()).toBeTruthy();
    const slots = (await slotsResponse.json()) as Array<{ id: string }>;
    const driveResponse = await request.post("/api/storage/drives", {
      headers,
      data: {
        labId: "lab_home",
        manufacturer: "Seagate",
        model: "Exos E2E",
        serial,
        capacityGb: 6000,
        interface: "sas",
        formFactor: "3.5",
        notes: "Replacement workflow fixture",
        slotId: slots[0].id,
      },
    });
    expect(driveResponse.status(), await driveResponse.text()).toBe(201);
    oldDriveId = ((await driveResponse.json()) as { id: string }).id;
    const poolResponse = await request.post("/api/storage/pools", {
      headers,
      data: {
        deviceId,
        name: poolName,
        poolType: "mirror",
        usableCapacityGb: 6000,
        status: "healthy",
        driveIds: [oldDriveId],
      },
    });
    expect(poolResponse.status(), await poolResponse.text()).toBe(201);
    poolId = ((await poolResponse.json()) as { id: string }).id;

    await page.goto("/storage");
    await page.getByRole("button", { name: "Add drive", exact: true }).click();
    await expect(page).toHaveURL(/tab=drives/);
    await expect(
      page.getByRole("heading", { name: "New drive", exact: true }),
    ).toBeVisible();
    await page.getByLabel("Close", { exact: true }).click();

    const driveRow = page.getByRole("row").filter({ hasText: serial });
    await driveRow.focus();
    await driveRow.press("Enter");
    await expect(
      page.getByRole("textbox", { name: "Serial", exact: true }),
    ).toHaveValue(serial);
    const duplicateResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/api/storage/drives/${oldDriveId}/duplicate`),
    );
    await page.getByRole("button", { name: "Duplicate", exact: true }).click();
    const duplicateResponse = await duplicateResponsePromise;
    expect(duplicateResponse.status()).toBe(201);
    duplicateDriveId = ((await duplicateResponse.json()) as { id: string }).id;
    await expect(
      page.getByRole("textbox", { name: "Serial", exact: true }),
    ).toHaveValue("");
    await expect(
      page.getByRole("textbox", { name: "Manufacturer", exact: true }),
    ).toHaveValue("Seagate");

    await page.goto("/storage");
    await page.getByRole("button", { name: "Add pool", exact: true }).click();
    await expect(page).toHaveURL(/tab=pools/);
    await expect(
      page.getByRole("heading", { name: "New pool", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page
      .getByRole("button", { name: `Open pool ${poolName}`, exact: true })
      .click();
    await page
      .getByRole("button", { name: "Replace drive", exact: true })
      .click();
    const replacement = page.getByRole("group", {
      name: "Replace drive",
      exact: true,
    });
    await expect(
      replacement.getByRole("textbox", { name: "Manufacturer", exact: true }),
    ).toHaveValue("Seagate");
    await expect(
      replacement.getByRole("checkbox", {
        name: "Delete retired drive",
        exact: true,
      }),
    ).not.toBeChecked();
    await replacement
      .getByRole("textbox", { name: "Serial", exact: true })
      .fill(replacementSerial);
    const replacementResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/api/storage/pools/${poolId}/replace-drive`),
    );
    await replacement
      .getByRole("button", { name: "Replace drive", exact: true })
      .click();
    const replacementResponse = await replacementResponsePromise;
    expect(replacementResponse.status()).toBe(201);
    replacementDriveId = (
      (await replacementResponse.json()) as { replacement: { id: string } }
    ).replacement.id;
    await expect(
      page.getByText(replacementSerial, { exact: true }),
    ).toBeVisible();

    const drivesResponse = await request.get(
      "/api/storage/drives?labId=lab_home",
      { headers },
    );
    const drives = (await drivesResponse.json()) as Array<{
      id: string;
      slotId: string | null;
      poolId: string | null;
    }>;
    expect(drives.find((drive) => drive.id === oldDriveId)).toMatchObject({
      slotId: null,
      poolId: null,
    });
    expect(
      drives.find((drive) => drive.id === replacementDriveId),
    ).toMatchObject({ slotId: slots[0].id, poolId });
  } finally {
    if (poolId)
      await request.delete(`/api/storage/pools/${poolId}`, { headers });
    for (const driveId of [duplicateDriveId, oldDriveId, replacementDriveId]) {
      if (driveId)
        await request.delete(`/api/storage/drives/${driveId}`, { headers });
    }
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});

test("native backup admin controls expose status, create, and delete", async ({
  page,
}) => {
  await authenticate(page);
  await page.goto("/admin");
  const panel = page.getByTestId("native-backup-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Configured", { exact: true })).toBeVisible();
  const creationResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/admin/native-backups"),
  );
  await panel.getByRole("button", { name: "Create", exact: true }).click();
  const creationResponse = await creationResponsePromise;
  expect(creationResponse.status()).toBe(201);
  const created = (await creationResponse.json()) as { name: string };
  await expect(panel.getByText(created.name, { exact: true })).toBeVisible();
  await expect(panel.getByText(/MB|KB| B/).first()).toBeVisible();

  const backupRow = panel
    .getByText(created.name, { exact: true })
    .locator("xpath=ancestor::div[contains(@class, 'border-t')][1]");
  const sqliteDownload = backupRow.getByRole("button", {
    name: "Download SQLite backup",
    exact: true,
  });
  await expect(sqliteDownload).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await sqliteDownload.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(created.name);

  page.once("dialog", (dialog) => void dialog.accept());
  const deletionResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      response
        .url()
        .includes(
          `/api/admin/native-backups/${encodeURIComponent(created.name)}`,
        ),
  );
  await backupRow.getByRole("button", { name: "Delete", exact: true }).click();
  const deletionResponse = await deletionResponsePromise;
  expect(deletionResponse.status()).toBe(204);
  await expect(panel.getByText(created.name, { exact: true })).toHaveCount(0);
});

test("template count editing preserves custom slot metadata", async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const templateName = `Lossless template ${suffix}`;
  const headers = { Authorization: `Bearer ${token}` };
  const originalSlots = [
    { name: "Boot A", position: 10, slotType: "m2" },
    { name: "Archive left", position: 20, slotType: "3.5" },
  ];
  let templateId = "";
  try {
    const createResponse = await request.post(
      "/api/storage/drive-bay-templates",
      {
        headers,
        data: {
          name: templateName,
          description: "Mixed custom slots",
          deviceTypes: ["storage"],
          sections: [
            {
              name: "Mixed archive",
              face: "rear",
              layout: "list",
              columns: null,
              slots: originalSlots,
            },
          ],
        },
      },
    );
    const created = (await createResponse.json()) as {
      id?: string;
      error?: string;
    };
    expect(createResponse.status(), created.error).toBe(201);
    templateId = created.id ?? "";
    expect(templateId).not.toBe("");

    await authenticate(page);
    await page.goto("/storage?tab=templates");
    await page.getByRole("button").filter({ hasText: templateName }).click();
    const count = page.getByRole("spinbutton", {
      name: "Slot count",
      exact: true,
    });
    await expect(count).toHaveValue("2");
    await count.fill("");
    await count.pressSequentially("2");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    const listResponse = await request.get("/api/storage/drive-bay-templates", {
      headers,
    });
    expect(listResponse.ok()).toBeTruthy();
    const saved = (
      (await listResponse.json()) as Array<{
        id: string;
        sections: Array<{ slots: typeof originalSlots }>;
      }>
    ).find((entry) => entry.id === templateId);
    expect(saved?.sections[0]?.slots).toEqual(originalSlots);
  } finally {
    if (templateId) {
      const response = await request.delete(
        `/api/storage/drive-bay-templates/${templateId}`,
        { headers },
      );
      expect(response.status(), await response.text()).toBe(204);
    }
  }
});

test("storage labels localize built-ins while retaining technical values", async ({
  page,
  request,
}) => {
  const hostname = `storage-enclosure-locale-${Date.now().toString(36)}`;
  const headers = { Authorization: `Bearer ${token}` };
  let deviceId = "";
  try {
    const response = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname,
        deviceType: "storage_enclosure",
        placement: "room",
        status: "online",
      },
    });
    expect(response.status()).toBe(201);
    deviceId = ((await response.json()) as { id: string }).id;

    await authenticate(page, "fr");
    await page.goto("/devices");
    await expect(
      page.getByText("Boîtier de stockage", { exact: true }).first(),
    ).toBeVisible();

    await page.goto(`/devices/${deviceId}`);
    await expect(
      page.getByText("Boîtier de stockage", { exact: true }).first(),
    ).toBeVisible();

    await page.keyboard.press("Control+k");
    const commandSearch = page.getByPlaceholder("Rechercher des commandes");
    await commandSearch.fill(hostname);
    await expect(
      page.getByText("Boîtier de stockage", { exact: true }).first(),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto("/visualizer");
    await page
      .getByRole("textbox", { name: "Visualiseur de recherche", exact: true })
      .fill(hostname);
    await expect(
      page.getByText("Boîtier de stockage", { exact: true }).first(),
    ).toBeVisible();

    await page.goto("/storage?tab=drives");
    await page
      .getByRole("button", { name: "Ajouter un disque", exact: true })
      .click();
    const driveInterface = page.getByRole("combobox", {
      name: "Interface",
      exact: true,
    });
    const driveFormFactor = page.getByRole("combobox", {
      name: "Facteur de forme",
      exact: true,
    });
    await driveInterface.selectOption("other");
    await driveFormFactor.selectOption("other");
    await expect(driveInterface.locator("option:checked")).toHaveText("Autre");
    await expect(driveFormFactor.locator("option:checked")).toHaveText("Autre");
    await page.getByRole("button", { name: "Fermer", exact: true }).click();

    await page.keyboard.press("Control+k");
    await page.getByPlaceholder("Rechercher des commandes").fill("DEMO-STORE");
    await expect(
      page.getByText("Disques", { exact: true }).first(),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await page.goto("/storage?tab=pools");
    await expect(page.getByText("Dégradé", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Pool de stockage", { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: "Ouvrir le pool de stockage tank",
        exact: true,
      }),
    ).toBeVisible();

    await page.getByRole("tab", { name: /Modèles de baie/ }).click();
    await expect(
      page
        .getByText("12 × baies de disques de 3,5 pouces", { exact: true })
        .first(),
    ).toBeVisible();
    await expect(
      page.getByRole("textbox", { name: "Descriptif", exact: true }),
    ).toHaveValue(
      "Douze baies frontales pour disques de 3,5 pouces sur trois rangées.",
    );
    await expect(
      page.getByText("Boîtier de stockage", { exact: true }),
    ).toBeVisible();

    await page.evaluate(() => localStorage.setItem("rackpad.language", "af"));
    await page.goto("/storage");
    await expect(
      page.getByRole("tab", { name: /Logiese bergingspoele/ }),
    ).toBeVisible();
    await expect(
      page.getByText("Ontoegekende skywe", { exact: false }).first(),
    ).toBeVisible();
  } finally {
    if (deviceId) {
      const response = await request.delete(`/api/devices/${deviceId}`, {
        headers,
      });
      expect(response.status(), await response.text()).toBe(204);
    }
  }
});

test("custom template drives a cross-device pool through the editor UI", async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const suffix = Date.now().toString(36);
  const templateName = `E2E storage ${suffix}`;
  const labName = `E2E Storage Lab ${suffix}`;
  const hostName = `storage-host-with-a-deliberately-long-name-${suffix}`;
  const enclosureName = `storage-enclosure-with-a-deliberately-long-name-${suffix}`;
  const sectionName = `Long front storage bay section ${suffix}`;
  const slotPrefix = `Long physical drive slot ${suffix} `;
  const secondSlotName = `${slotPrefix}2`;
  const poolName = `cross-device-storage-pool-with-a-long-name-${suffix}`;
  const hostSerial = `E2E-HOST-${suffix}`;
  const enclosureSerial = `E2E-JBOD-${suffix}`;
  const editorUsername = `storage-editor-${suffix}`;
  const editorPassword = "storage-editor-password";
  const headers = { Authorization: `Bearer ${token}` };
  let templateId = "";
  let labId = "";
  let editorId = "";
  let editorContext: Awaited<ReturnType<typeof browser.newContext>> | null =
    null;

  try {
    page.setDefaultTimeout(10_000);
    await authenticate(page);
    await page.goto("/storage?tab=templates");
    await page
      .getByRole("button", { name: "Custom template", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .first()
      .fill(templateName);
    await page
      .getByRole("textbox", { name: "Description", exact: true })
      .fill("Two-bay E2E storage template");
    await page
      .getByRole("spinbutton", { name: "Slot count", exact: true })
      .fill("2");
    await page
      .getByRole("textbox", { name: "Name", exact: true })
      .last()
      .fill(sectionName);
    await page
      .getByRole("textbox", { name: "Slot prefix", exact: true })
      .fill(slotPrefix);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(
      page.getByText(templateName, { exact: true }).first(),
    ).toBeVisible();

    const templatesResponse = await request.get(
      "/api/storage/drive-bay-templates",
      { headers },
    );
    expect(templatesResponse.ok()).toBeTruthy();
    const templates = (await templatesResponse.json()) as Array<{
      id: string;
      name: string;
    }>;
    templateId =
      templates.find((entry) => entry.name === templateName)?.id ?? "";
    expect(templateId).not.toBe("");

    const labResponse = await request.post("/api/labs", {
      headers,
      data: { name: labName, description: "Temporary storage E2E lab" },
    });
    expect(labResponse.status()).toBe(201);
    labId = ((await labResponse.json()) as { id: string }).id;

    const createDevice = async (hostname: string, deviceType: string) => {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId,
          hostname,
          deviceType,
          placement: "room",
          status: "online",
          driveBayTemplateId: templateId,
        },
      });
      const result = (await response.json()) as { id?: string; error?: string };
      expect(response.status(), result.error).toBe(201);
      return { id: result.id! };
    };
    const host = await createDevice(hostName, "server");
    const enclosure = await createDevice(enclosureName, "storage_enclosure");

    const editorResponse = await request.post("/api/users", {
      headers,
      data: {
        username: editorUsername,
        displayName: "Storage E2E Editor",
        password: editorPassword,
        role: "editor",
        labAccess: [{ labId, role: "editor" }],
      },
    });
    expect(editorResponse.status()).toBe(201);
    editorId = ((await editorResponse.json()) as { id: string }).id;
    const loginResponse = await request.post("/api/auth/login", {
      data: { username: editorUsername, password: editorPassword },
    });
    expect(loginResponse.ok()).toBeTruthy();
    const editorToken = ((await loginResponse.json()) as { token: string })
      .token;

    editorContext = await browser.newContext();
    const editorPage = await editorContext.newPage();
    const storagePageErrors: string[] = [];
    editorPage.on("pageerror", (error) =>
      storagePageErrors.push(error.message),
    );
    editorPage.setDefaultTimeout(10_000);
    await editorPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
      localStorage.setItem("rackpad.language", "en");
    }, editorToken);

    const createDrive = async (
      deviceId: string,
      manufacturer: string,
      serial: string,
      capacity: string,
    ) => {
      await editorPage.goto(
        `http://127.0.0.1:5173/devices/${deviceId}?tab=storage`,
      );
      await expect(
        editorPage.getByText(secondSlotName, { exact: true }),
      ).toBeVisible();
      await editorPage
        .getByTitle("Empty slot", { exact: true })
        .first()
        .click();
      await editorPage
        .getByRole("textbox", { name: "Manufacturer", exact: true })
        .fill(manufacturer);
      await editorPage
        .getByRole("textbox", { name: "Model", exact: true })
        .fill("FlowDrive");
      await editorPage
        .getByRole("textbox", { name: "Serial", exact: true })
        .fill(serial);
      await editorPage
        .getByRole("spinbutton", { name: "Capacity", exact: true })
        .fill(capacity);
      await editorPage
        .getByRole("combobox", { name: "Capacity unit", exact: true })
        .selectOption("gb");
      await editorPage
        .getByRole("button", { name: "Create drive", exact: true })
        .click();
      await expect(
        editorPage.getByRole("textbox", { name: "Serial", exact: true }),
      ).toHaveValue(serial);
    };

    await createDrive(host.id, "HostDisk", hostSerial, "4000");

    await editorPage.goto(
      `http://127.0.0.1:5173/devices/${enclosure.id}?tab=storage`,
    );
    await expect(
      editorPage.getByText(secondSlotName, { exact: true }),
    ).toBeVisible();
    await expect(
      editorPage.getByTestId("device-storage-raw-capacity"),
    ).toContainText("0 GB");
    await expect(
      editorPage.getByTitle("Empty slot", { exact: true }),
    ).toHaveCount(2);
    await editorPage.getByTitle("Empty slot", { exact: true }).first().click();
    await editorPage
      .getByRole("textbox", { name: "Manufacturer", exact: true })
      .fill("ShelfDisk");
    await editorPage
      .getByRole("textbox", { name: "Model", exact: true })
      .fill("FlowDrive");
    await editorPage
      .getByRole("textbox", { name: "Serial", exact: true })
      .fill(hostSerial);
    await editorPage
      .getByRole("spinbutton", { name: "Capacity", exact: true })
      .fill("6000");
    await editorPage
      .getByRole("combobox", { name: "Capacity unit", exact: true })
      .selectOption("gb");
    await editorPage
      .getByRole("button", { name: "Create drive", exact: true })
      .click();
    await expect(
      editorPage.getByText("That record conflicts with an existing value."),
    ).toBeVisible();
    await expect(
      editorPage.getByTestId("device-storage-raw-capacity"),
    ).toContainText("0 GB");
    await expect(
      editorPage.getByTitle("Empty slot", { exact: true }),
    ).toHaveCount(2);
    await editorPage
      .getByRole("textbox", { name: "Serial", exact: true })
      .fill(enclosureSerial);
    await editorPage
      .getByRole("button", { name: "Create drive", exact: true })
      .click();
    await expect(
      editorPage.getByRole("textbox", { name: "Serial", exact: true }),
    ).toHaveValue(enclosureSerial);
    await expect(
      editorPage.getByTestId("device-storage-raw-capacity"),
    ).toContainText("6 TB");
    expect(storagePageErrors).toEqual([]);

    await editorPage.goto(
      `http://127.0.0.1:5173/devices/${host.id}?tab=storage`,
    );
    await editorPage.getByRole("button", { name: "New pool" }).click();
    await editorPage
      .getByRole("textbox", { name: "Pool name", exact: true })
      .fill(poolName);
    await editorPage
      .getByRole("spinbutton", { name: "Usable capacity", exact: true })
      .fill("7000");
    await editorPage
      .getByRole("combobox", { name: "Capacity unit", exact: true })
      .last()
      .selectOption("gb");
    await editorPage
      .locator("[data-pool-member-row]")
      .filter({ hasText: hostSerial })
      .getByRole("checkbox")
      .check();
    await editorPage
      .locator("[data-pool-member-row]")
      .filter({ hasText: enclosureSerial })
      .getByRole("checkbox")
      .check();
    await editorPage
      .getByRole("button", { name: "Create pool", exact: true })
      .click();

    await expect(
      editorPage.getByText(poolName, { exact: true }).first(),
    ).toBeVisible();
    await expect(
      editorPage.getByRole("button", {
        name: `Open pool ${poolName}`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      editorPage.getByTestId("device-storage-raw-capacity"),
    ).toContainText("4 TB");
    await expect(
      editorPage.getByTestId("device-storage-usable-capacity"),
    ).toContainText("7 TB");
    await expect(
      editorPage.getByTestId("device-storage-attention"),
    ).toContainText("0");
    await editorPage.setViewportSize({ width: 720, height: 900 });
    await expect(
      editorPage.getByText(sectionName, { exact: true }),
    ).toBeVisible();
    expect(
      await editorPage.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth + 1,
      ),
    ).toBeTruthy();

    const remoteMember = editorPage
      .locator("[data-pool-member-row]")
      .filter({ hasText: enclosureSerial })
      .first();
    await remoteMember.hover();
    await expect(
      editorPage.locator(
        '[data-pool-member-row][data-pool-highlighted="true"]',
      ),
    ).toHaveCount(2);
    await expect(
      editorPage.locator('button[data-pool-highlighted="true"]'),
    ).toHaveCount(1);
    await remoteMember.getByRole("checkbox").focus();
    await expect(
      editorPage.locator(
        '[data-pool-member-row][data-pool-highlighted="true"]',
      ),
    ).toHaveCount(2);

    await editorPage.goto(
      `http://127.0.0.1:5173/devices/${enclosure.id}?tab=storage`,
    );
    await editorPage.locator('button[title*="ShelfDisk FlowDrive"]').click();
    await editorPage
      .getByRole("button", { name: "Pull drive", exact: true })
      .click();
    await editorPage.goto(
      `http://127.0.0.1:5173/devices/${host.id}?tab=storage`,
    );
    await expect(
      editorPage.getByTestId("device-storage-attention"),
    ).toContainText("1");
    await expect(
      editorPage.getByText("Missing", { exact: true }).first(),
    ).toBeVisible();
  } finally {
    await editorContext?.close();
    if (editorId) {
      const response = await request.delete(`/api/users/${editorId}`, {
        headers,
      });
      expect(response.status(), await response.text()).toBe(204);
    }
    if (labId) {
      const response = await request.delete(`/api/labs/${labId}`, { headers });
      expect(response.status(), await response.text()).toBe(204);
    }
    if (templateId) {
      const response = await request.delete(
        `/api/storage/drive-bay-templates/${templateId}`,
        { headers },
      );
      expect(response.status(), await response.text()).toBe(204);
    }
  }
});

test("storage inventory is read-only for viewers", async ({
  browser,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const username = `storage-viewer-${suffix}`;
  const headers = { Authorization: `Bearer ${token}` };
  let viewerId = "";
  let viewerContext: Awaited<ReturnType<typeof browser.newContext>> | null =
    null;

  try {
    const viewerResponse = await request.post("/api/users", {
      headers,
      data: {
        username,
        displayName: "Storage Viewer",
        password: "storage-viewer-password",
        role: "viewer",
      },
    });
    expect(viewerResponse.status()).toBe(201);
    viewerId = ((await viewerResponse.json()) as { id: string }).id;

    const loginResponse = await request.post("/api/auth/login", {
      data: { username, password: "storage-viewer-password" },
    });
    expect(loginResponse.ok()).toBeTruthy();
    const viewerToken = ((await loginResponse.json()) as { token: string })
      .token;

    viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
    }, viewerToken);

    await viewerPage.goto("http://127.0.0.1:5173/storage?tab=drives");
    await expect(
      viewerPage.getByRole("heading", { name: "Storage", exact: true }),
    ).toBeVisible();
    await expect(viewerPage.getByText("DEMO-STORE-01")).toBeVisible();
    await expect(
      viewerPage.getByRole("button", { name: "New drive", exact: true }),
    ).toHaveCount(0);

    await viewerPage.goto(
      "http://127.0.0.1:5173/storage?tab=drives&driveId=drv_demo_1",
    );
    for (const fieldName of ["Manufacturer", "Model", "Serial", "Notes"]) {
      await expect(
        viewerPage.getByRole("textbox", { name: fieldName, exact: true }),
      ).toBeDisabled();
    }
    await expect(
      viewerPage.getByRole("spinbutton", { name: "Capacity", exact: true }),
    ).toBeDisabled();
    for (const fieldName of [
      "Capacity unit",
      "Interface",
      "Form factor",
      "Select a slot",
    ]) {
      await expect(
        viewerPage.getByRole("combobox", { name: fieldName, exact: true }),
      ).toBeDisabled();
    }
    await expect(
      viewerPage.getByRole("button", { name: "Save drive", exact: true }),
    ).toHaveCount(0);
    await expect(
      viewerPage.getByRole("button", { name: "Delete drive", exact: true }),
    ).toHaveCount(0);
    await expect(
      viewerPage.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();

    await viewerPage.goto("http://127.0.0.1:5173/storage?tab=pools");
    await viewerPage
      .getByRole("button", { name: "Open pool tank", exact: true })
      .click();
    await expect(
      viewerPage.getByRole("textbox", { name: "Pool name", exact: true }),
    ).toBeDisabled();
    await expect(
      viewerPage.getByRole("textbox", { name: "Notes", exact: true }),
    ).toHaveValue(
      "Cross-device demo pool with one disk-shelf member and one pulled member.",
    );
    await expect(viewerPage.getByText("DEMO-STORE-01")).toBeVisible();
    await expect(viewerPage.getByText("DEMO-STORE-06")).toBeVisible();
    const memberCheckboxes = viewerPage.getByRole("checkbox");
    await expect(memberCheckboxes).toHaveCount(6);
    for (let index = 0; index < 6; index += 1) {
      await expect(memberCheckboxes.nth(index)).toBeDisabled();
    }
    await expect(
      viewerPage.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();
    for (const controlName of ["New pool", "Save pool", "Delete pool"]) {
      await expect(
        viewerPage.getByRole("button", { name: controlName, exact: true }),
      ).toHaveCount(0);
    }

    await viewerPage.goto(
      "http://127.0.0.1:5173/devices/d_srv_nas?tab=storage",
    );
    await expect(viewerPage.getByText("Bay 24", { exact: true })).toBeVisible();
    for (const controlName of [
      "Add slot",
      "Save slot",
      "Save drive",
      "New pool",
    ]) {
      await expect(
        viewerPage.getByRole("button", { name: controlName, exact: true }),
      ).toHaveCount(0);
    }

    await viewerPage.goto("http://127.0.0.1:5173/storage?tab=templates");
    await expect(
      viewerPage.getByRole("button", {
        name: "Custom template",
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      viewerPage.getByRole("spinbutton", {
        name: "Slot count",
        exact: true,
      }),
    ).toBeDisabled();
  } finally {
    await viewerContext?.close();
    if (viewerId) await request.delete(`/api/users/${viewerId}`, { headers });
  }
});

test("storage interactive views remain accessible and responsive", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await authenticate(page);
  await page.goto("/");
  const routes = [
    "/storage?tab=drives&driveId=drv_demo_1",
    "/storage?tab=pools",
    "/storage?tab=templates",
    "/devices/d_srv_nas?tab=storage",
  ];

  for (const theme of ["light", "dark"]) {
    await page.evaluate((selectedTheme) => {
      localStorage.setItem("rackpad-theme", selectedTheme);
    }, theme);
    for (const viewport of [
      { width: 720, height: 900 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      for (const route of routes) {
        await page.goto(route);
        await expect(page.locator("h1").first()).toBeVisible();
        if (route === "/storage?tab=pools") {
          await page
            .getByRole("button", { name: "Open pool tank", exact: true })
            .click();
        }
        if (route.includes("driveId=") || route.endsWith("tab=pools")) {
          await expect(
            page.getByRole("button", { name: "Close", exact: true }),
          ).toBeVisible();
        }
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth + 1,
          ),
          `${route} overflowed in ${theme} at ${viewport.width}px`,
        ).toBeTruthy();
        const results = await new AxeBuilder({ page }).analyze();
        expect(
          results.violations.filter(
            (violation) =>
              violation.impact === "critical" || violation.impact === "serious",
          ),
          `${route} has serious accessibility violations in ${theme} at ${viewport.width}px`,
        ).toEqual([]);
      }
    }
  }
});

test.beforeAll(async ({ request }) => {
  const status = await request.get("/api/auth/status");
  const auth = (await status.json()) as { needsBootstrap: boolean };
  if (auth.needsBootstrap) {
    const bootstrap = await request.post("/api/auth/bootstrap", {
      data: {
        username: "e2e-admin",
        displayName: "E2E Administrator",
        password: "e2e-administrator-password",
        loadDemoData: true,
      },
    });
    expect(bootstrap.status()).toBe(201);
    token = ((await bootstrap.json()) as { token: string }).token;
  } else {
    token = await login(request);
  }
});

async function login(request: APIRequestContext) {
  const response = await request.post("/api/auth/login", {
    data: { username: "e2e-admin", password: "e2e-administrator-password" },
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { token: string }).token;
}

async function authenticate(page: Page, language = "en") {
  await page.addInitScript(
    ({ authToken, selectedLanguage }) => {
      localStorage.setItem("rackpad.auth.token", authToken);
      if (!localStorage.getItem("rackpad.language")) {
        localStorage.setItem("rackpad.language", selectedLanguage);
      }
    },
    { authToken: token, selectedLanguage: language },
  );
}

test("no lab access stops inventory requests and can be checked again after a grant", async ({
  page,
  request,
}) => {
  const headers = { authorization: `Bearer ${token}` };
  const password = "fixture-viewer-password";
  const response = await request.post("/api/users", {
    headers,
    data: { username: "limited-viewer", password, displayName: "Limited viewer", role: "viewer", labAccess: [] },
  });
  expect(response.status()).toBe(201);
  const { id } = await response.json() as { id: string };
  try {
    const requests: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith("/api/") && !pathname.startsWith("/api/auth/")) requests.push(pathname);
    });
    await page.goto("/");
    await page.getByLabel("Username").fill("limited-viewer");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const denied = page.getByRole("heading", { name: "No lab access" });
    await expect(denied).toBeVisible();
    expect(requests).toEqual(["/api/labs"]);
    await expect(page.waitForRequest((request) => new URL(request.url()).pathname === "/api/labs", {
      timeout: 300,
    })).rejects.toThrow(/Timeout/);
    await page.reload();
    await expect(denied).toBeVisible();
    expect(requests).toEqual(["/api/labs", "/api/labs"]);

    const grant = await request.patch(`/api/users/${id}`, {
      headers, data: { labAccess: [{ labId: "lab_home", role: "viewer" }] },
    });
    expect(grant.ok()).toBeTruthy();
    await page.getByRole("button", { name: "Check access" }).click();
    await expect(denied).toBeHidden();
    await expect(page.getByRole("link", { name: "Devices", exact: true })).toBeVisible();
    expect(requests.filter((pathname) => pathname === "/api/labs")).toHaveLength(3);
    expect(requests).toContain("/api/devices");
  } finally {
    await request.delete(`/api/users/${id}`, { headers });
  }
});

test("initial inventory load failure waits for an explicit retry", async ({ page }) => {
  await authenticate(page);
  let attempts = 0;
  await page.route("**/api/labs", (route) => {
    attempts += 1;
    return attempts === 1
      ? route.fulfill({ status: 503, json: { error: "Fixture inventory unavailable" } })
      : route.continue();
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Couldn't load data" })).toBeVisible();
  await expect(page.waitForRequest((request) => new URL(request.url()).pathname === "/api/labs", {
    timeout: 300,
  })).rejects.toThrow(/Timeout/);
  expect(attempts).toBe(1);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Couldn't load data" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Devices", exact: true })).toBeVisible();
  expect(attempts).toBe(2);
});

test("device edits save CPU changes with an existing management IP conflict", async ({
  page,
  request,
}) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const post = async (url: string, data: Record<string, unknown>) => {
    const response = await request.post(url, { headers, data });
    expect(response.status()).toBe(201);
    return await response.json() as { id: string };
  };
  const subnet = await post("/api/subnets", {
    labId: "lab_home", name: "Management edit fixture", cidr: "198.18.214.0/24",
  });
  const managementIp = "198.18.214.7";
  const device = await post("/api/devices", {
    labId: "lab_home", deviceType: "server", hostname: "imported-host", managementIp,
  });
  const reservation = await post("/api/ip-assignments", {
    subnetId: subnet.id, ipAddress: managementIp, assignmentType: "reserved", hostname: "Reserved address",
  });
  try {
    await page.goto(`/devices/${device.id}`);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("spinbutton", { name: "CPU cores", exact: true }).fill("8");
    const patch = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/devices/${device.id}`);
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    const saved = await patch;
    expect(saved.ok()).toBeTruthy();
    expect(saved.request().postDataJSON()).not.toHaveProperty("managementIp");
    expect(saved.request().postDataJSON()).not.toHaveProperty("syncManagementAssignment");
    expect(await saved.json()).toMatchObject({ managementIp, cpuCores: 8 });
    const unchanged = await request.get(`/api/ip-assignments/${reservation.id}`, { headers });
    expect(await unchanged.json()).toMatchObject({ ipAddress: managementIp, assignmentType: "reserved" });
  } finally {
    await request.delete(`/api/devices/${device.id}`, { headers });
    await request.delete(`/api/subnets/${subnet.id}`, { headers });
  }
});

async function setRackCablingRooms(page: Page, roomIds: string[], exitWithEscape = true) {
  const picker = page.getByTestId("rack-cabling-room-picker");
  await picker.click();
  const checkboxes = page.locator('input[type="checkbox"][data-room-id]');
  for (const checkbox of await checkboxes.all()) {
    const roomId = await checkbox.getAttribute("data-room-id");
    await checkbox.setChecked(Boolean(roomId && roomIds.includes(roomId)));
  }
  if (exitWithEscape) await page.keyboard.press("Escape");
  else await picker.click();
  await expect(picker).toBeFocused();
}

test("rack cabling visualizer persists controls and stays read-only for every role", async ({
  browser,
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  const createdUserIds: string[] = [];
  const roleContexts: Array<Awaited<ReturnType<typeof browser.newContext>>> =
    [];

  try {
    await authenticate(page);
    await page.addInitScript(() => {
      localStorage.setItem("rackpad-theme", "dark");
      localStorage.setItem("rackpad.visualizer.layout-mode", "rack");
      localStorage.setItem("rackpad.visualizer.rack-cabling-room", "room_lab");
    });
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/visualizer");

    await expect(
      page.getByRole("combobox", { name: "Visualizer layout" }),
    ).toHaveValue("rack");
    await expect(page.getByTestId("rack-cabling-rack")).toHaveCount(2);
    await expect(page.getByTestId("rack-cabling-cable").first()).toBeVisible();
    await setRackCablingRooms(page, ["room_lab"]);
    expect(
      await page
        .getByTestId("rack-cabling-cable")
        .evaluateAll(
          (elements) =>
            elements.filter((element) =>
              element
                .getAttribute("data-handoff-reasons")
                ?.split(",")
                .includes("cross-room"),
            ).length,
        ),
    ).toBeGreaterThan(0);

    const roomPicker = page.getByTestId("rack-cabling-room-picker");
    await roomPicker.focus();
    await roomPicker.press("Enter");
    await expect(
      page.getByRole("checkbox", { name: "Select all" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(roomPicker).toBeFocused();

    await setRackCablingRooms(page, ["room_lab", "room_office"]);
    await expect(page.getByTestId("rack-cabling-room-section")).toHaveCount(2);
    const roomLayout = page.getByTestId("rack-cabling-room-layout");
    await roomLayout.selectOption("hub");
    await expect(page.getByTestId("rack-cabling-hub-room")).toBeVisible();
    await page.getByTestId("rack-cabling-hub-room").selectOption("room_office");
    await roomLayout.selectOption("manual");
    const roomHandle = page
      .getByTestId("rack-cabling-room-drag-handle")
      .first();
    await roomHandle.focus();
    await roomHandle.press("ArrowRight");
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem(
            "rackpad.visualizer.rack-cabling-room-layouts.v1",
          ),
        ),
      )
      .toContain('"mode":"manual"');
    const roomPositionBeforeLock = await page
      .getByTestId("rack-cabling-room-section")
      .first()
      .getAttribute("style");
    await page.getByTestId("rack-cabling-layout-lock").click();
    await expect(roomHandle).toBeDisabled();
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem(
            "rackpad.visualizer.rack-cabling-room-layouts.v1",
          ),
        ),
      )
      .toContain('"locked":true');
    await roomHandle.dispatchEvent("keydown", { key: "ArrowRight" });
    await expect(
      page.getByTestId("rack-cabling-room-section").first(),
    ).toHaveAttribute("style", roomPositionBeforeLock!);
    await page.getByTestId("rack-cabling-layout-lock").click();
    await expect(roomHandle).toBeEnabled();
    const completeInterRoomRoutes = await page
      .getByTestId("rack-cabling-cable")
      .evaluateAll(
        (elements) =>
          elements.filter(
            (element) =>
              element.getAttribute("data-from-room") !==
                element.getAttribute("data-to-room") &&
              !element
                .getAttribute("data-handoff-reasons")
                ?.split(",")
                .includes("cross-room"),
          ).length,
      );
    expect(completeInterRoomRoutes).toBeGreaterThan(0);

    const looseTrayToggle = page.getByRole("button", { name: /Loose gear/ });
    await looseTrayToggle.click();
    const directInterRoomRoutes = await page
      .getByTestId("rack-cabling-cable")
      .evaluateAll(
        (elements) =>
          elements.filter(
            (element) =>
              element.getAttribute("data-from-room") !==
                element.getAttribute("data-to-room") &&
              element.getAttribute("data-handoff-count") === "0",
          ).length,
      );
    expect(directInterRoomRoutes).toBeGreaterThan(0);
    await looseTrayToggle.click();

    await roomPicker.click();
    const roomCount = await page
      .locator('input[type="checkbox"][data-room-id]')
      .count();
    await page.getByRole("checkbox", { name: "Select all" }).check();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("rack-cabling-room-section")).toHaveCount(
      roomCount,
    );

    await roomPicker.click();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("No room selected", { exact: true }),
    ).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          localStorage.getItem("rackpad.visualizer.rack-cabling-rooms"),
        ),
      )
      .toBe("[]");
    await setRackCablingRooms(page, ["room_lab"]);

    await page
      .getByRole("combobox", { name: "Cable routing" })
      .selectOption("orthogonal");
    await page.getByRole("checkbox", { name: "Labels" }).check();
    await page.getByRole("combobox", { name: "Face" }).selectOption("both");
    await expect(
      page
        .getByTestId("rack-cabling-canvas")
        .getByText("Rear", { exact: true }),
    ).toHaveCount(2);
    const selectionControls = await page
      .locator("[data-cabling-selection-id]")
      .evaluateAll((elements) =>
        elements.map((element) => ({
          id: element.getAttribute("data-cabling-selection-id"),
          focusable:
            element.getAttribute("tabindex") === "0" ||
            element.tagName === "BUTTON",
        })),
      );
    expect(selectionControls.every((entry) => entry.focusable)).toBeTruthy();
    expect(new Set(selectionControls.map((entry) => entry.id)).size).toBe(
      selectionControls.length,
    );

    const cableFilter = page.getByRole("combobox", {
      name: "Filter visualized cables by type",
    });
    const cableCount = await page.getByTestId("rack-cabling-cable").count();
    const filteredCableType = await cableFilter
      .locator("option")
      .nth(1)
      .getAttribute("value");
    expect(filteredCableType).toBeTruthy();
    await cableFilter.selectOption(filteredCableType!);
    expect(await page.getByTestId("rack-cabling-cable").count()).toBeLessThan(
      cableCount,
    );
    await cableFilter.selectOption("all");

    await page.getByRole("textbox", { name: "Search" }).fill("pve-01");
    await expect(page.locator('[data-search-match="false"]')).toHaveCount(1);
    await page.getByRole("textbox", { name: "Search" }).fill("");
    await page.getByRole("button", { name: "Health" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => localStorage.getItem("rackpad.visualizer.health")),
      )
      .toBe("true");

    await page.getByTestId("rack-cabling-cable").first().dispatchEvent("click");
    await expect(
      page.getByText("Selected cable", { exact: true }).first(),
    ).toBeVisible();

    const sceneTransformBefore = await page
      .getByTestId("rack-cabling-scene")
      .getAttribute("style");
    const rackCanvas = page.getByTestId("rack-cabling-canvas");
    const rackCanvasBounds = await rackCanvas.boundingBox();
    expect(rackCanvasBounds).toBeTruthy();
    await page.mouse.move(
      rackCanvasBounds!.x + rackCanvasBounds!.width - 30,
      rackCanvasBounds!.y + rackCanvasBounds!.height - 30,
    );
    await page.mouse.down();
    await page.mouse.move(
      rackCanvasBounds!.x + rackCanvasBounds!.width - 70,
      rackCanvasBounds!.y + rackCanvasBounds!.height - 60,
    );
    await page.mouse.up();
    await expect
      .poll(() => page.getByTestId("rack-cabling-scene").getAttribute("style"))
      .not.toBe(sceneTransformBefore);
    await expect(
      page.getByText("Selected cable", { exact: true }).first(),
    ).toBeVisible();
    await page.mouse.wheel(0, -120);
    await expect(
      page.getByText("Selected cable", { exact: true }).first(),
    ).toBeVisible();
    expect(
      await page
        .locator('[data-rack-cabling-equipment][data-highlighted="true"]')
        .count(),
    ).toBeGreaterThanOrEqual(2);
    await page.getByTestId("rack-cabling-rack").first().dispatchEvent("click");
    await expect(page.getByTestId("rack-cabling-rack").first()).toHaveAttribute(
      "data-selected",
      "true",
    );

    await page.getByRole("button", { name: "Zoom in" }).click();
    await page.getByRole("button", { name: "Zoom out" }).click();
    await expect(page.getByTestId("rack-cabling-rack").first()).toHaveAttribute(
      "data-selected",
      "true",
    );
    await page.mouse.click(
      rackCanvasBounds!.x + rackCanvasBounds!.width - 30,
      rackCanvasBounds!.y + rackCanvasBounds!.height - 30,
    );
    await expect(page.getByTestId("rack-cabling-rack").first()).toHaveAttribute(
      "data-selected",
      "false",
    );
    await page.getByTestId("rack-cabling-rack").first().dispatchEvent("click");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("rack-cabling-rack").first()).toHaveAttribute(
      "data-selected",
      "false",
    );
    await page.getByRole("button", { name: "Fit" }).click();
    await page.getByRole("button", { name: "Reset" }).click();

    await page.getByRole("button", { name: "Trace mode" }).click();
    await page
      .getByRole("button", { name: /eno1 · rj45/, exact: true })
      .first()
      .click();
    await expect(
      page.getByText(/path traced|No onward path found/, { exact: false }),
    ).toBeVisible();

    await setRackCablingRooms(page, ["room_lounge"]);
    await expect(
      page.getByText("No racks assigned", { exact: true }),
    ).toBeVisible();
    await setRackCablingRooms(page, ["room_office"]);
    await page.getByRole("button", { name: /Loose gear/ }).click();
    await expect(
      page.getByText("build-mini-01", { exact: true }),
    ).toBeVisible();
    await setRackCablingRooms(page, ["room_lab"]);

    await expect
      .poll(() =>
        page.evaluate(() => ({
          layout: localStorage.getItem("rackpad.visualizer.layout-mode"),
          rooms: localStorage.getItem("rackpad.visualizer.rack-cabling-rooms"),
          route: localStorage.getItem("rackpad.visualizer.rack-cabling-route"),
          labels: localStorage.getItem(
            "rackpad.visualizer.rack-cabling-labels",
          ),
          looseByRoom: JSON.parse(
            localStorage.getItem(
              "rackpad.visualizer.rack-cabling-loose-expanded-by-room",
            ) ?? "{}",
          ),
        })),
      )
      .toEqual({
        layout: "rack",
        rooms: '["room_lab"]',
        route: "orthogonal",
        labels: "true",
        looseByRoom: { room_office: true },
      });

    await page.reload();
    await expect(page.getByTestId("rack-cabling-rack")).toHaveCount(2);
    await setRackCablingRooms(page, ["room_lab"]);
    await expect(
      page.getByRole("combobox", { name: "Cable routing" }),
    ).toHaveValue("orthogonal");
    await expect(page.getByRole("checkbox", { name: "Labels" })).toBeChecked();

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((nextTheme) => {
        localStorage.setItem("rackpad-theme", nextTheme);
      }, theme);
      await page.setViewportSize({ width: 720, height: 900 });
      await page.reload();
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth + 1,
        ),
        `rack cabling overflowed in ${theme} at 720px`,
      ).toBeTruthy();
      const results = await new AxeBuilder({ page }).analyze();
      expect(
        results.violations.filter(
          (violation) =>
            violation.impact === "critical" || violation.impact === "serious",
        ),
        `rack cabling has serious accessibility violations in ${theme}`,
      ).toEqual([]);
    }

    const restoreFocus = async (target: Locator) => {
      await target.focus();
      await target.press("Enter");
      await page.getByRole("button", { name: "Close" }).click();
      await expect(target).toBeFocused();
    };
    await setRackCablingRooms(page, ["room_lab"]);
    await restoreFocus(page.getByRole("button", { name: /Rack: CMP-01/ }));
    await restoreFocus(
      page.getByRole("button", { name: /eno1 · rj45/, exact: true }).first(),
    );
    await restoreFocus(page.getByTestId("rack-cabling-cable").first());
    await setRackCablingRooms(page, ["room_office"]);
    const looseDevice = page.getByRole("group", {
      name: "build-mini-01",
      exact: true,
    });
    await expect(looseDevice).toBeVisible();
    await restoreFocus(looseDevice);

    const adminCanvas = page.getByTestId("rack-cabling-canvas");
    for (const action of ["Delete", "Edit", "Save", "Undo", "Redo"]) {
      await expect(
        adminCanvas.getByRole("button", { name: action, exact: true }),
      ).toHaveCount(0);
    }

    for (const role of ["editor", "viewer"] as const) {
      const username = `rack-cabling-${role}-${suffix}`;
      const password = `rack-cabling-${role}-password`;
      const response = await request.post("/api/users", {
        headers,
        data: {
          username,
          displayName: `Rack Cabling ${role}`,
          password,
          role,
        },
      });
      expect(response.status()).toBe(201);
      createdUserIds.push(((await response.json()) as { id: string }).id);
      const loginResponse = await request.post("/api/auth/login", {
        data: { username, password },
      });
      expect(loginResponse.ok()).toBeTruthy();
      const roleToken = ((await loginResponse.json()) as { token: string })
        .token;
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      roleContexts.push(context);
      const rolePage = await context.newPage();
      await rolePage.addInitScript((authToken) => {
        localStorage.setItem("rackpad.auth.token", authToken);
        localStorage.setItem("rackpad.language", "en");
        localStorage.setItem("rackpad.visualizer.layout-mode", "rack");
        localStorage.setItem(
          "rackpad.visualizer.rack-cabling-room",
          "room_lab",
        );
      }, roleToken);
      await rolePage.goto("http://127.0.0.1:5173/visualizer");
      const roleCanvas = rolePage.getByTestId("rack-cabling-canvas");
      await expect(roleCanvas).toBeVisible();
      for (const action of ["Delete", "Edit", "Save", "Undo", "Redo"]) {
        await expect(
          roleCanvas.getByRole("button", { name: action, exact: true }),
        ).toHaveCount(0);
      }
    }
  } finally {
    await Promise.all(roleContexts.map((context) => context.close()));
    for (const userId of createdUserIds) {
      await request.delete(`/api/users/${userId}`, { headers });
    }
  }
});

test("rack cabling scopes inspection and supports keyboard search and selection", async ({
  page,
}) => {
  await authenticate(page);
  await page.addInitScript(() => {
    localStorage.setItem("rackpad.visualizer.layout-mode", "rack");
    localStorage.setItem("rackpad.visualizer.rack-cabling-room", "room_lab");
    localStorage.setItem("rackpad.visualizer.rack-cabling-labels", "false");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/visualizer");

  const scene = page.getByTestId("rack-cabling-scene");
  const transformBeforeResize = await scene.getAttribute("style");
  await page.setViewportSize({ width: 1180, height: 820 });
  await expect
    .poll(() => scene.getAttribute("style"))
    .not.toBe(transformBeforeResize);
  await page.setViewportSize({ width: 1800, height: 900 });

  await page.keyboard.press("r");
  await expect(scene).toHaveAttribute("style", /scale\(1\)/);
  const resetTransform = await scene.getAttribute("style");
  await page.keyboard.press("f");
  await expect.poll(() => scene.getAttribute("style")).not.toBe(resetTransform);
  await page.keyboard.press("1");
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("rackpad.visualizer.health")),
    )
    .toBe("true");
  await page.keyboard.press("2");
  await expect(
    page.getByText("Click first port...", { exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("rack-cabling-cable-label")).toHaveCount(0);
  await expect(page.getByTestId("rack-cabling-handoff-label")).toHaveCount(0);
  await setRackCablingRooms(page, ["room_office"]);
  const looseSummary = page
    .getByTestId("loose-device-summary")
    .filter({ hasText: /Cables: [1-9]/ })
    .first();
  await looseSummary.focus();
  await expect(page.getByTestId("loose-device-details")).toBeVisible();
  await expect(page.getByTestId("loose-device-details")).toContainText(
    /Front|Rear/,
  );
  await setRackCablingRooms(page, ["room_lab"]);

  await page.getByRole("checkbox", { name: "Labels", exact: true }).check();
  await page.getByRole("checkbox", { name: "Labels", exact: true }).blur();
  expect(
    await page.getByTestId("rack-cabling-handoff-label").count(),
  ).toBeGreaterThan(0);
  const handoffBoxes = await page
    .getByTestId("rack-cabling-handoff-label")
    .locator("rect")
    .evaluateAll((labels) =>
      labels.map((label) => {
        const bounds = label.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          bottom: bounds.bottom,
        };
      }),
    );
  for (let leftIndex = 0; leftIndex < handoffBoxes.length; leftIndex += 1) {
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < handoffBoxes.length;
      rightIndex += 1
    ) {
      const left = handoffBoxes[leftIndex]!;
      const right = handoffBoxes[rightIndex]!;
      const overlapsHorizontally =
        left.left < right.right && left.right > right.left;
      const overlapsVertically =
        left.top < right.bottom && left.bottom > right.top;
      expect(
        overlapsHorizontally && overlapsVertically,
        `handoff labels ${leftIndex} and ${rightIndex} overlap`,
      ).toBeFalsy();
    }
  }
  const annotationAndLooseBoxes = await page.evaluate(() => ({
    annotations: Array.from(
      document.querySelectorAll<SVGRectElement>(
        '[data-testid="rack-cabling-cable-label"] > rect, [data-testid="rack-cabling-handoff-label"] > rect',
      ),
      (element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          bottom: bounds.bottom,
        };
      },
    ),
    loose: Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="loose-device-summary"]',
      ),
      (element) => {
        const bounds = element.getBoundingClientRect();
        return {
          left: bounds.left,
          right: bounds.right,
          top: bounds.top,
          bottom: bounds.bottom,
        };
      },
    ),
  }));
  for (const [index, left] of annotationAndLooseBoxes.annotations.entries()) {
    for (const right of annotationAndLooseBoxes.annotations.slice(index + 1)) {
      expect(
        left.left < right.right &&
          left.right > right.left &&
          left.top < right.bottom &&
          left.bottom > right.top,
      ).toBeFalsy();
    }
    for (const loose of annotationAndLooseBoxes.loose) {
      expect(
        left.left < loose.right &&
          left.right > loose.left &&
          left.top < loose.bottom &&
          left.bottom > loose.top,
      ).toBeFalsy();
    }
  }

  await page.getByRole("checkbox", { name: "Labels", exact: true }).uncheck();
  await page.getByRole("checkbox", { name: "Labels", exact: true }).blur();
  await page.keyboard.press("/");
  const search = page.getByRole("textbox", { name: "Search" });
  await expect(search).toBeFocused();
  await search.fill("pve");
  const searchOptions = page.getByRole("option");
  expect(await searchOptions.count()).toBeGreaterThan(1);
  const selectedSearchOption = page.locator(
    '[role="option"][aria-selected="true"]',
  );
  const firstSelected = await selectedSearchOption.textContent();
  await search.press("ArrowDown");
  const nextSelected = await selectedSearchOption.textContent();
  expect(nextSelected).not.toBe(firstSelected);
  await search.press("ArrowUp");
  await expect(selectedSearchOption).toContainText(firstSelected ?? "");
  await search.fill("10.0.10.11");
  await expect(
    page.getByRole("option", { name: /pve-01/ }).first(),
  ).toBeVisible();
  await search.press("Enter");
  await expect(
    page.getByRole("link", { name: "Open device" }).first(),
  ).toBeVisible();
  const directConnectionPorts = page.getByTestId("direct-connection-ports");
  expect(await directConnectionPorts.count()).toBeGreaterThan(0);
  for (const line of await directConnectionPorts.all()) await expect(line).toHaveText(/\S+ to \S+/);
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");

  const firstCable = page.getByTestId("rack-cabling-cable").first();
  await firstCable.focus();
  await expect(page.getByTestId("rack-cabling-cable-label")).toHaveCount(1);
  await firstCable.press("Enter");
  await expect(
    page.getByText("Selected cable", { exact: true }).first(),
  ).toBeVisible();

  const visibleLinkPanel = page
    .locator("section,div")
    .filter({
      has: page.getByText("Visible links", { exact: true }),
    })
    .last();
  await expect(visibleLinkPanel).toContainText(
    `${await page.getByTestId("rack-cabling-cable").count()} cables`,
  );
  const visibleLinkPorts = page.getByTestId("visible-link-ports");
  expect(await visibleLinkPorts.count()).toBeGreaterThan(0);
  for (const line of await visibleLinkPorts.all()) await expect(line).toHaveText(/\S+ to \S+/);

  await page
    .getByRole("combobox", { name: "Filter visualized cables by type" })
    .selectOption("IEC C19");
  await page
    .getByRole("button", { name: /eno1 · rj45/, exact: true })
    .first()
    .press("Enter");
  await expect(page.getByText("eno1", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Selected cable", { exact: true })).toHaveCount(
    0,
  );

  await page
    .getByRole("combobox", { name: "Filter visualized cables by type" })
    .selectOption("all");
  const rackButton = page.getByRole("button", { name: /Rack: CMP-01/ });
  await rackButton.focus();
  await rackButton.press("Enter");
  await expect(page.getByTestId("rack-cabling-rack").first()).toHaveAttribute(
    "data-selected",
    "true",
  );

  await setRackCablingRooms(page, ["room_lounge"]);
  await expect(
    page.getByText("No item selected", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("0 cables", { exact: true })).toBeVisible();
});

test("grouped visualizer separates fractional devices sharing a rack unit", async ({
  page,
  request,
}) => {
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  const createdDeviceIds: string[] = [];
  let roomId = "";
  let rackId = "";
  try {
    const roomResponse = await request.post("/api/rooms", {
      headers,
      data: { labId: "lab_home", name: `Fractional room ${suffix}` },
    });
    expect(roomResponse.status(), await roomResponse.text()).toBe(201);
    roomId = ((await roomResponse.json()) as { id: string }).id;
    const rackResponse = await request.post("/api/racks", {
      headers,
      data: {
        labId: "lab_home",
        roomId,
        name: `Fractional rack ${suffix}`,
        totalU: 12,
      },
    });
    expect(rackResponse.status(), await rackResponse.text()).toBe(201);
    rackId = ((await rackResponse.json()) as { id: string }).id;

    for (const [hostname, rackSlot] of [
      [`fractional-left-${suffix}`, "left"],
      [`fractional-quarter-${suffix}`, "right"],
    ] as const) {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          roomId,
          rackId,
          hostname,
          deviceType: "server",
          status: "online",
          placement: "rack",
          startU: 6,
          heightU: 1,
          face: "front",
          rackSlot,
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      createdDeviceIds.push(((await response.json()) as { id: string }).id);
    }

    const directState = {
      mountKind: "direct",
      roomId,
      rackId,
      parentDeviceId: null,
      startU: 6,
      heightU: 1,
      face: "front",
      column: 6,
      columnSpan: 6,
      shelfX: null,
      shelfY: null,
      shelfWidth: null,
      shelfHeight: null,
      orientation: null,
      side: null,
    };
    const resizeResponse = await request.post("/api/rack-studio/actions", {
      headers,
      data: {
        kind: "device.place",
        targetId: createdDeviceIds[1],
        expected: directState,
        next: { ...directState, columnSpan: 3 },
      },
    });
    expect(resizeResponse.status(), await resizeResponse.text()).toBe(200);

    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/visualizer");
    const left = page.locator(
      `[data-visualizer-device-id="${createdDeviceIds[0]}"]`,
    );
    const quarter = page.locator(
      `[data-visualizer-device-id="${createdDeviceIds[1]}"]`,
    );
    await expect(left).toBeVisible();
    await expect(quarter).toBeVisible();
    const leftBox = await left.boundingBox();
    const quarterBox = await quarter.boundingBox();
    expect(leftBox).not.toBeNull();
    expect(quarterBox).not.toBeNull();
    expect(leftBox!.x + leftBox!.width).toBeLessThan(quarterBox!.x);
    expect(quarterBox!.width).toBeLessThan(leftBox!.width);
  } finally {
    for (const id of createdDeviceIds.reverse()) {
      await request.delete(`/api/devices/${id}`, { headers });
    }
    if (rackId) await request.delete(`/api/racks/${rackId}`, { headers });
    if (roomId) await request.delete(`/api/rooms/${roomId}`, { headers });
  }
});

test("Rack Studio patches exact ports, saves routes, exports, and traces", async ({
  page,
  request,
}) => {
  const headers = { Authorization: `Bearer ${token}` };
  const fromPortId = "p_d_srv_backup_4";
  const toPortId = "p_d_srv_pve1_4";
  let linkId = "";

  try {
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/racks");
    await page
      .getByRole("button", { name: "Studio Beta", exact: true })
      .click();
    await expect(
      page.getByRole("combobox", { name: "Cable routing" }),
    ).toHaveValue("smooth");
    await expect(
      page.getByRole("checkbox", { name: "Labels" }),
    ).not.toBeChecked();
    await page
      .getByRole("combobox", { name: "Cable routing" })
      .selectOption("orthogonal");
    await page.getByRole("checkbox", { name: "Labels" }).check();
    await expect
      .poll(() =>
        page.evaluate(() => ({
          route: localStorage.getItem("rackpad.rack-studio.route-style"),
          labels: localStorage.getItem("rackpad.rack-studio.show-all-labels"),
        })),
      )
      .toEqual({ route: "orthogonal", labels: "true" });
    await page.reload();
    await expect(
      page.getByRole("combobox", { name: "Cable routing" }),
    ).toHaveValue("orthogonal");
    await expect(page.getByRole("checkbox", { name: "Labels" })).toBeChecked();
    await page.getByRole("button", { name: "Cables", exact: true }).click();

    const backupDevice = page.getByTestId("rack-studio-device").and(
      page.getByRole("group", { name: "backup-01", exact: true }),
    );
    const pveDevice = page.getByTestId("rack-studio-device").and(
      page.getByRole("group", { name: "pve-01", exact: true }),
    );
    await backupDevice
      .getByRole("button", { name: "eno4 · rj45", exact: true })
      .click();
    await pveDevice
      .getByRole("button", { name: "eno4 · rj45", exact: true })
      .click();

    const inspector = page.getByTestId("rack-studio-cable-inspector");
    await expect(inspector).toContainText("From port: backup-01:eno4");
    await expect(inspector).toContainText("To port: pve-01:eno4");

    const linksResponse = await request.get("/api/port-links", { headers });
    expect(linksResponse.status(), await linksResponse.text()).toBe(200);
    const links = (await linksResponse.json()) as Array<{
      id: string;
      fromPortId: string;
      toPortId: string;
    }>;
    linkId =
      links.find(
        (link) => link.fromPortId === fromPortId && link.toPortId === toPortId,
      )?.id ?? "";
    expect(linkId).not.toBe("");

    await backupDevice
      .getByRole("button", { name: "eno3 · rj45", exact: true })
      .click();
    await page
      .getByRole("group", { name: /^pdu-cmp-/ })
      .getByRole("button", { name: "Outlet 1 · power", exact: true })
      .click();
    await expect(page.getByText("rj45 → power", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    await backupDevice
      .getByRole("button", { name: "eno4 · rj45", exact: true })
      .click();
    await inspector
      .getByRole("textbox", { name: "Label", exact: true })
      .fill("Phase 5 QA cable");
    await inspector.getByRole("combobox", { name: "Routing mode", exact: true }).selectOption("manual");
    await inspector.getByRole("button", { name: "Add", exact: true }).click();
    await inspector
      .getByRole("spinbutton", { name: "Position: X", exact: true })
      .fill("420");
    await inspector
      .getByRole("spinbutton", { name: "Position: Y", exact: true })
      .fill("280");
    await inspector.getByRole("button", { name: "Save", exact: true }).click();

    await expect
      .poll(async () => {
        const response = await request.get(`/api/port-links/${linkId}`, {
          headers,
        });
        if (!response.ok()) return null;
        const link = (await response.json()) as {
          label?: string;
          routeWaypoints?: Array<{ x: number; y: number }>;
        };
        return {
          label: link.label,
          routeWaypoints: link.routeWaypoints,
        };
      })
      .toEqual({
        label: "Phase 5 QA cable",
        routeWaypoints: [expect.objectContaining({ x: 420, y: 280 })],
      });

    await page.getByRole("checkbox", { name: "Labels" }).uncheck();
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((nextTheme) => {
        localStorage.setItem("rackpad-theme", nextTheme);
      }, theme);
      await page.reload();

      const cableInteractions = page.locator(
        '[data-testid="rack-studio-cable"]:visible',
      );
      await expect
        .poll(() => cableInteractions.count(), {
          message: `expected a dense Rack Studio cable fixture in ${theme} theme`,
        })
        .toBeGreaterThan(13);
      const targetInteraction = page.locator(
        `[data-testid="rack-studio-cable"][data-link-id="${linkId}"]:visible`,
      );
      const targetLabel = page.locator(
        `[data-testid="rack-studio-cable-label"][data-link-id="${linkId}"]:visible`,
      );
      await expect.poll(() => targetInteraction.count()).toBeGreaterThan(0);
      await expect(targetLabel).toHaveCount(0);
      await targetInteraction.first().dispatchEvent("pointerover");
      await expect.poll(() => targetLabel.count()).toBeGreaterThan(0);
      const unrelatedStroke = page
        .locator(
          `[data-testid="rack-studio-cable-stroke"]:not([data-link-id="${linkId}"]):visible`,
        )
        .first();
      await expect(unrelatedStroke).toHaveAttribute("opacity", "0.16");
      await targetInteraction.first().dispatchEvent("pointerout");
      await expect(targetLabel).toHaveCount(0);
    }

    await page.getByRole("checkbox", { name: "Labels" }).check();
    await page
      .locator(
        `[data-testid="rack-studio-cable"][data-link-id="${linkId}"]:visible`,
      )
      .first()
      .dispatchEvent("click");
    await expect(inspector).toBeVisible();

    const downloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Download SVG", exact: true })
      .click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(
      "lab-server-room-rack-studio.svg",
    );
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    expect(await readFile(downloadPath!, "utf8")).toContain("Phase 5 QA cable");

    await inspector.getByRole("link", { name: "Trace", exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/visualizer\\?tracePortId=${fromPortId}$`),
    );
    await expect(
      page.getByText("backup-01 / eno4", { exact: true }),
    ).toBeVisible();
  } finally {
    if (linkId) {
      await request.delete(`/api/port-links/${linkId}`, { headers });
    }
  }
});

test("24 short patch cords remain curved, selectable, and exportable across rack views", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(180_000);
  const fixture = rackCableFixture(`cords-${Date.now().toString(36)}`);
  const headers = { Authorization: `Bearer ${token}` };
  const deviceIds: string[] = [];
  const linkIds: string[] = [];
  let roomId = "";
  let rackId = "";
  const post = async <T>(url: string, data: unknown): Promise<T> => {
    const response = await request.post(url, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return (await response.json()) as T;
  };
  try {
    roomId = (
      await post<{ id: string }>("/api/rooms", {
        labId: "lab_home",
        name: fixture.room.name,
      })
    ).id;
    rackId = (
      await post<{ id: string }>("/api/racks", {
        labId: "lab_home",
        roomId,
        name: fixture.rack.name,
        totalU: 12,
      })
    ).id;
    await post("/api/ports/templates", {
      id: fixture.template.id,
      name: fixture.template.name,
      description: "Synthetic 24-cord fixture",
      deviceTypes: fixture.template.deviceTypes,
      ports: fixture.ports.filter(
        (port) => port.deviceId === fixture.devices[0]!.id,
      ),
    });
    await post("/api/hardware-templates", fixture.template);
    const devicePorts: Port[][] = [];
    for (const device of fixture.devices) {
      const created = await post<{ id: string }>("/api/devices", {
        ...device,
        roomId,
        rackId,
        portTemplateId: fixture.template.id,
      });
      deviceIds.push(created.id);
      const preview = await post(
        `/api/physical-layouts/${created.id}/preview`,
        { templateId: fixture.template.id },
      );
      await post(`/api/physical-layouts/${created.id}/apply`, preview);
      const response = await request.get(`/api/ports?deviceId=${created.id}`, {
        headers,
      });
      expect(response.ok()).toBeTruthy();
      devicePorts.push((await response.json()) as Port[]);
    }
    for (let index = 1; index <= 24; index += 1) {
      const find = (ports: Port[]) =>
        ports.find(
          (port) => port.face === "front" && port.name === String(index),
        )!.id;
      linkIds.push(
        (
          await post<{ id: string }>("/api/port-links", {
            fromPortId: find(devicePorts[0]!),
            toPortId: find(devicePorts[1]!),
            cableType: "Cat6A",
            color: "#22c55e",
          })
        ).id,
      );
    }
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/racks");
    await page
      .getByRole("button", { name: "Studio Beta", exact: true })
      .click();
    await page
      .getByRole("button", { name: new RegExp(`${fixture.room.name} 1R`) })
      .click();
    await page
      .getByRole("combobox", { name: "Cable routing", exact: true })
      .selectOption("smooth");
    const strokes = page.getByTestId("rack-studio-cable-stroke");
    // Room overview and focused rack each render all 24 connections.
    await expect(strokes).toHaveCount(48);
    for (const stroke of await strokes.all())
      await expect(stroke).toHaveAttribute("d", / C /);
    const hit = page.locator(
      `[data-testid="rack-studio-cable"][data-link-id="${linkIds[0]}"]`,
    );
    const stroke = page.locator(
      `[data-testid="rack-studio-cable-stroke"][data-link-id="${linkIds[0]}"]`,
    );
    expect(await hit.first().getAttribute("d")).toBe(
      await stroke.first().getAttribute("d"),
    );
    await hit.first().dispatchEvent("pointerover");
    await expect(
      page
        .locator(
          `[data-testid="rack-studio-cable-label"][data-link-id="${linkIds[0]}"]`,
        )
        .first(),
    ).toBeVisible();
    const downloadPromise = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Download SVG", exact: true })
      .click();
    const svg = await readFile((await (await downloadPromise).path())!, "utf8");
    expect(svg.match(/<path d="M [^"]+ C /g)).toHaveLength(24);
    await page.goto("/visualizer");
    await page
      .getByRole("combobox", { name: "Visualizer layout", exact: true })
      .selectOption("rack");
    await setRackCablingRooms(page, [roomId]);
    await page
      .getByRole("combobox", { name: "Cable routing", exact: true })
      .selectOption("smooth");
    const cords = page.getByTestId("rack-cabling-cable");
    await expect(cords).toHaveCount(24);
    for (const cord of await cords.all())
      await expect(cord).toHaveAttribute("d", / C /);
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    const pathBefore = await cords.first().getAttribute("d");
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
    expect(await cords.first().getAttribute("d")).toBe(pathBefore);
    await cords.first().focus();
    await cords.first().press("Enter");
    await expect(
      page.getByText("Selected cable", { exact: true }).first(),
    ).toBeVisible();
    const curveLabel = page.getByTestId("rack-cabling-cable-label");
    await expect(curveLabel).toHaveCount(1);
    await expect(curveLabel).toHaveAttribute("data-label-rail", "false");
    await expect(curveLabel.locator("rect")).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("short-patch-cords.png"),
    });
    await page
      .getByRole("combobox", { name: "Cable routing", exact: true })
      .selectOption("orthogonal");
    for (const cord of await cords.all())
      await expect(cord).not.toHaveAttribute("d", / C /);

    // Exercise actual rear ports as well as both directions of a mixed-face cable.
    for (const [fromFace, toFace] of [
      ["rear", "rear"],
      ["front", "rear"],
      ["rear", "front"],
    ] as const) {
      for (const id of linkIds.splice(0)) {
        const removed = await request.delete(`/api/port-links/${id}`, {
          headers,
        });
        expect(removed.ok()).toBeTruthy();
      }
      for (let index = 1; index <= 24; index += 1) {
        const endpoint = (deviceIndex: number, face: string) =>
          devicePorts[deviceIndex]!.find(
            (port) => port.face === face && port.name === String(index),
          )!.id;
        linkIds.push(
          (
            await post<{ id: string }>("/api/port-links", {
              fromPortId: endpoint(0, fromFace),
              toPortId: endpoint(1, toFace),
              cableType: "Cat6A",
              color: "#22c55e",
            })
          ).id,
        );
      }
      await page.goto("/visualizer");
      await page.reload();
      await page
        .getByRole("combobox", { name: "Visualizer layout", exact: true })
        .selectOption("rack");
      await setRackCablingRooms(page, [roomId]);
      await page
        .getByRole("combobox", { name: "Cable routing", exact: true })
        .selectOption("smooth");
      await page
        .getByRole("combobox", { name: "Face", exact: true })
        .selectOption("both");
      await expect(cords).toHaveCount(24);
      if (fromFace === toFace) {
        for (const cord of await cords.all())
          await expect(cord).toHaveAttribute("d", / C /);
        await expect(page.getByTestId("cable-continuation")).toHaveCount(0);
        continue;
      }
      await expect(page.getByTestId("cable-continuation")).toHaveCount(48);
      for (const path of await cords.all())
        expect(
          ((await path.getAttribute("d"))!.match(/M /g) ?? []).length,
        ).toBe(2);
      await cords.first().focus();
      await cords.first().press("Enter");
      await expect(
        page.getByText("Selected cable", { exact: true }).first(),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`continuations-${fromFace}-${toFace}.png`),
      });
      for (const face of ["front", "rear"]) {
        await page
          .getByRole("combobox", { name: "Face", exact: true })
          .selectOption(face);
        await expect(cords).toHaveCount(24);
        const markers = page.getByTestId("cable-continuation");
        await expect(markers).toHaveCount(24);
        for (const marker of await markers.all())
          await expect(marker).toHaveAttribute(
            "data-destination-face",
            face === "front" ? "rear" : "front",
          );
      }
      await page.goto("/racks");
      await page
        .getByRole("button", { name: new RegExp(`${fixture.room.name} 1R`) })
        .click();
      const studioToggle = page.getByRole("button", {
        name: "Studio Beta",
        exact: true,
      });
      await expect(studioToggle).toBeVisible();
      if ((await studioToggle.getAttribute("aria-pressed")) === "false")
        await studioToggle.click();
      await page.getByRole("button", { name: "Both", exact: true }).click();
      await expect(page.getByTestId("cable-continuation")).toHaveCount(96);
      const mixedDownload = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download SVG", exact: true })
        .click();
      const mixedSvg = await readFile(
        (await (await mixedDownload).path())!,
        "utf8",
      );
      expect(mixedSvg.match(/data-continuation-port=/g)).toHaveLength(48);
      expect(mixedSvg).toContain("24 Cables · both");
      expect(mixedSvg).toContain("↔ Front");
      expect(mixedSvg).toContain("↔ Rear");
      const pngDownload = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download PNG", exact: true })
        .click();
      const png = await pngDownload;
      await png.saveAs(
        testInfo.outputPath(`continuations-${fromFace}-${toFace}-export.png`),
      );
      expect((await readFile((await png.path())!)).subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    }
  } finally {
    for (const id of deviceIds)
      await request.delete(`/api/devices/${id}`, { headers });
    if (rackId) await request.delete(`/api/racks/${rackId}`, { headers });
    if (roomId) await request.delete(`/api/rooms/${roomId}`, { headers });
    await request.delete(`/api/hardware-templates/${fixture.template.id}`, {
      headers,
    });
    await request.delete(`/api/ports/templates/${fixture.template.id}`, {
      headers,
    });
  }
});

test("Rack Studio keeps room-canvas rack selection after applying an initial rack", async ({ page, request }) => {
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  let roomId = "";
  const rackIds: string[] = [];
  try {
    const roomResponse = await request.post("/api/rooms", { headers, data: { labId: "lab_home", name: `Focus room ${suffix}` } });
    expect(roomResponse.status(), await roomResponse.text()).toBe(201);
    roomId = ((await roomResponse.json()) as { id: string }).id;
    for (const name of [`Focus A ${suffix}`, `Focus B ${suffix}`]) {
      const response = await request.post("/api/racks", { headers, data: { labId: "lab_home", roomId, name, totalU: 12 } });
      expect(response.status(), await response.text()).toBe(201);
      rackIds.push(((await response.json()) as { id: string }).id);
    }
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/racks");
    await page.getByRole("button", { name: new RegExp(`Focus B ${suffix}`) }).first().click();
    await page.getByRole("button", { name: "Studio Beta", exact: true }).click();
    const workspace = page.getByTestId("rack-studio-workspace");
    await expect(workspace.locator(`[data-rack-elevation-id="${rackIds[1]}"]`)).toBeVisible();
    await workspace.getByRole("button", { name: new RegExp(`Focus A ${suffix}`) }).first().click();
    await expect(workspace.locator(`[data-rack-elevation-id="${rackIds[0]}"]`)).toBeVisible();
    await workspace.getByRole("button", { name: new RegExp(`Focus B ${suffix}`) }).first().click();
    await expect(workspace.locator(`[data-rack-elevation-id="${rackIds[1]}"]`)).toBeVisible();
  } finally {
    for (const id of rackIds.reverse()) await request.delete(`/api/racks/${id}`, { headers });
    if (roomId) await request.delete(`/api/rooms/${roomId}`, { headers });
  }
});

test("Rack Studio rejects an occupied drag without hiding or moving either device", async ({ page, request }) => {
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  let roomId = "", rackId = "";
  const deviceIds: string[] = [];
  try {
    const roomResponse = await request.post("/api/rooms", { headers, data: { labId: "lab_home", name: `Conflict room ${suffix}` } });
    roomId = ((await roomResponse.json()) as { id: string }).id;
    const rackResponse = await request.post("/api/racks", { headers, data: { labId: "lab_home", roomId, name: `Conflict rack ${suffix}`, totalU: 3 } });
    rackId = ((await rackResponse.json()) as { id: string }).id;
    for (const [hostname, rackSlot] of [[`conflict-left-${suffix}`, "left"], [`conflict-right-${suffix}`, "right"]] as const) {
      const response = await request.post("/api/devices", { headers, data: { labId: "lab_home", roomId, rackId, hostname,
        deviceType: "server", status: "online", placement: "rack", startU: 3, heightU: 1, face: "front", rackSlot } });
      expect(response.status(), await response.text()).toBe(201);
      deviceIds.push(((await response.json()) as { id: string }).id);
    }
    for (const [hostname, startU] of [[`conflict-lower-${suffix}`, 1], [`conflict-upper-${suffix}`, 2]] as const) {
      const response = await request.post("/api/devices", { headers, data: { labId: "lab_home", roomId, rackId, hostname,
        deviceType: "server", status: "online", placement: "rack", startU, heightU: 1, face: "front", rackSlot: "full" } });
      expect(response.status(), await response.text()).toBe(201);
      deviceIds.push(((await response.json()) as { id: string }).id);
    }
    await authenticate(page); await page.setViewportSize({ width: 1600, height: 1000 }); await page.goto("/racks");
    await page.getByRole("button", { name: new RegExp(`Conflict rack ${suffix}`) }).first().click();
    await page.getByRole("button", { name: "Studio Beta", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const elevation = page.locator(`[data-rack-elevation-id="${rackId}"]`);
    const left = elevation.locator(`[data-testid="rack-studio-device"][data-hostname="conflict-left-${suffix}"]`);
    const right = elevation.locator(`[data-testid="rack-studio-device"][data-hostname="conflict-right-${suffix}"]`);
    await expect(left).toBeVisible(); await expect(right).toBeVisible();
    const box = await left.boundingBox();
    const rackWidth = await left.evaluate(element => element.parentElement!.getBoundingClientRect().width);
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width / 2 + rackWidth / 2, box!.y + box!.height / 2);
    await expect(left).toHaveClass(/opacity-60/); await expect(right).toHaveClass(/border-red-400/);
    await expect(elevation.getByRole("status")).toContainText(
      `overlaps with conflict-right-${suffix}`,
    );
    await page.mouse.up();
    await expect(page.getByText(new RegExp(`overlaps with conflict-right-${suffix}`, "i"))).toBeVisible();
    for (const [index, expectedColumn] of [[0, 0], [1, 6]] as const) {
      await expect.poll(async () => {
        const response = await request.get(`/api/devices/${deviceIds[index]}`, { headers });
        return ((await response.json()) as { rackColumn?: number }).rackColumn;
      }).toBe(expectedColumn);
    }
    const lower = elevation.locator(`[data-testid="rack-studio-device"][data-hostname="conflict-lower-${suffix}"]`);
    const upper = elevation.locator(`[data-testid="rack-studio-device"][data-hostname="conflict-upper-${suffix}"]`);
    const positionHandle = lower.getByRole("button", { name: `Position: conflict-lower-${suffix}` });
    await positionHandle.hover();
    const dragStartBox = await positionHandle.boundingBox();
    const upperBox = await upper.boundingBox();
    await page.mouse.down();
    await page.mouse.move(dragStartBox!.x + dragStartBox!.width / 2, upperBox!.y + upperBox!.height / 2, { steps: 8 });
    await expect(lower).toHaveClass(/opacity-60/);
    await expect(upper).toHaveClass(/border-red-400/);
    await page.mouse.up();
    for (const [index, expectedU] of [[2, 1], [3, 2]] as const) {
      const response = await request.get(`/api/devices/${deviceIds[index]}`, { headers });
      expect(((await response.json()) as { startU?: number }).startU).toBe(expectedU);
    }
    await lower.click();
    await page.getByText("Start U", { exact: true }).locator("..").locator("input").fill("2");
    await page.getByTestId("rack-studio-workspace").getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(new RegExp(`overlaps with conflict-upper-${suffix}`, "i"))).toBeVisible();
    const unchanged = await request.get(`/api/devices/${deviceIds[2]}`, { headers });
    expect(((await unchanged.json()) as { startU?: number }).startU).toBe(1);
    await page.reload();
    await expect(left).toBeVisible(); await expect(right).toBeVisible();
    await expect(lower).toBeVisible(); await expect(upper).toBeVisible();
  } finally {
    for (const id of deviceIds.reverse()) await request.delete(`/api/devices/${id}`, { headers });
    if (rackId) await request.delete(`/api/racks/${rackId}`, { headers });
    if (roomId) await request.delete(`/api/rooms/${roomId}`, { headers });
  }
});

test("Rack Studio reveals both devices in an existing legacy overlap", async ({ page, request }) => {
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  const ids: string[] = [];
  let roomId = "", rackId = "";
  try {
    const room = await request.post("/api/rooms", { headers, data: { labId: "lab_home", name: `Legacy room ${suffix}` } });
    expect(room.status()).toBe(201);
    roomId = ((await room.json()) as { id: string }).id;
    const rack = await request.post("/api/racks", { headers, data: { labId: "lab_home", roomId, name: `Legacy rack ${suffix}`, totalU: 5 } });
    expect(rack.status()).toBe(201);
    rackId = ((await rack.json()) as { id: string }).id;
    for (const [hostname, startU] of [[`legacy-first-${suffix}`, 2], [`legacy-hidden-${suffix}`, 3]] as const) {
      const created = await request.post("/api/devices", { headers, data: {
        labId: "lab_home", roomId, rackId, hostname, deviceType: "server", status: "online",
        placement: "rack", startU, heightU: 1, face: "front", rackSlot: "left",
      } });
      expect(created.status(), await created.text()).toBe(201);
      ids.push(((await created.json()) as { id: string }).id);
    }
    await page.route("**/api/devices", async (route) => {
      const response = await route.fetch();
      const devices = (await response.json()) as Array<Record<string, unknown>>;
      await route.fulfill({ response, json: devices.map((device) => device.id === ids[1]
        ? { ...device, startU: 2, rackMountKind: "loose" } : device) });
    });
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/racks");
    await page.getByRole("button", { name: new RegExp(`Legacy rack ${suffix}`) }).first().click();
    await page.getByRole("button", { name: "Studio Beta", exact: true }).click();
    const overlap = page.getByRole("alert").filter({ hasText: `legacy-hidden-${suffix}` });
    await expect(overlap).toContainText(`legacy-first-${suffix}`);
    await overlap.getByRole("button", { name: `legacy-hidden-${suffix}` }).click();
    await expect(page.locator("aside").filter({ hasText: "Inspector" })).toContainText(`legacy-hidden-${suffix}`);
    for (const [index, startU] of [[0, 2], [1, 3]] as const) {
      const response = await request.get(`/api/devices/${ids[index]}`, { headers });
      expect(response.status()).toBe(200);
      expect(((await response.json()) as { startU: number }).startU).toBe(startU);
    }
  } finally {
    for (const id of ids.reverse()) await request.delete(`/api/devices/${id}`, { headers });
    if (rackId) await request.delete(`/api/racks/${rackId}`, { headers });
    if (roomId) await request.delete(`/api/rooms/${roomId}`, { headers });
  }
});

test("Rack Studio places rack-top equipment and supports keyboard undo and redo", async ({
  page,
  request,
}) => {
  const headers = { Authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(36);
  const hostname = `rack-top-switch-${suffix}`;
  let deviceId = "";

  try {
    const createResponse = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        roomId: "room_lab",
        hostname,
        deviceType: "switch",
        status: "online",
        placement: "room",
        heightU: 1,
      },
    });
    expect(createResponse.status(), await createResponse.text()).toBe(201);
    deviceId = ((await createResponse.json()) as { id: string }).id;

    const looseState = {
      mountKind: "loose",
      roomId: "room_lab",
      rackId: null,
      parentDeviceId: null,
      startU: null,
      heightU: null,
      face: null,
      column: null,
      columnSpan: null,
      shelfX: null,
      shelfY: null,
      shelfWidth: null,
      shelfHeight: null,
      orientation: null,
      side: null,
    };
    const rackTopState = {
      ...looseState,
      mountKind: "rack-top",
      rackId: "rack_cmp",
      heightU: 1,
      face: "front",
      column: 0,
      columnSpan: 6,
    };
    const placementResponse = await request.post("/api/rack-studio/actions", {
      headers,
      data: {
        kind: "device.place",
        targetId: deviceId,
        expected: looseState,
        next: rackTopState,
      },
    });
    expect(placementResponse.status(), await placementResponse.text()).toBe(
      200,
    );

    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/racks");
    await page
      .getByRole("button", { name: "Studio Beta", exact: true })
      .click();
    await page
      .getByRole("button", { name: /CMP-01/ })
      .first()
      .click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const rackTopDevice = page.locator(
      `[data-testid="rack-studio-rack-top-device"][data-hostname="${hostname}"]`,
    );
    await expect(rackTopDevice).toBeVisible();
    await expect(rackTopDevice).toHaveAccessibleName(new RegExp(hostname));
    await rackTopDevice.focus();
    await rackTopDevice.press("ArrowRight");
    await expect
      .poll(async () => {
        const response = await request.get(`/api/devices/${deviceId}`, {
          headers,
        });
        if (!response.ok()) return null;
        const device = (await response.json()) as {
          rackColumn?: number;
          rackMountKind?: string;
          startU?: number;
        };
        return {
          column: device.rackColumn,
          mountKind: device.rackMountKind,
          startU: device.startU ?? null,
        };
      })
      .toEqual({ column: 1, mountKind: "rack-top", startU: null });

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect
      .poll(async () => {
        const response = await request.get(`/api/devices/${deviceId}`, {
          headers,
        });
        return response.ok()
          ? ((await response.json()) as { rackColumn?: number }).rackColumn
          : null;
      })
      .toBe(0);
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    await expect
      .poll(async () => {
        const response = await request.get(`/api/devices/${deviceId}`, {
          headers,
        });
        return response.ok()
          ? ((await response.json()) as { rackColumn?: number }).rackColumn
          : null;
      })
      .toBe(1);
    await rackTopDevice.click();
    await expect(page.getByRole("link", { name: "Open device" })).toHaveAttribute(
      "href",
      `/devices/${deviceId}`,
    );

    const rackTopBox = await rackTopDevice.boundingBox();
    expect(rackTopBox).not.toBeNull();
    await page.mouse.move(
      rackTopBox!.x + rackTopBox!.width / 2,
      rackTopBox!.y + rackTopBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      rackTopBox!.x + rackTopBox!.width / 2 + rackTopBox!.width / 6,
      rackTopBox!.y + rackTopBox!.height / 2 + 24,
    );
    await page.mouse.up();
    await expect
      .poll(async () => {
        const response = await request.get(`/api/devices/${deviceId}`, {
          headers,
        });
        if (!response.ok()) return null;
        const device = (await response.json()) as {
          rackColumn?: number;
          startU?: number;
        };
        return { column: device.rackColumn, startU: device.startU ?? null };
      })
      .toEqual({ column: 2, startU: null });
    await page.evaluate(() => {
      localStorage.setItem("rackpad.visualizer.layout-mode", "rack");
      localStorage.setItem("rackpad.visualizer.rack-cabling-rooms", JSON.stringify(["room_lab"]));
    });
    await page.goto("/visualizer");
    const topEquipment = page.locator(`[data-testid="rack-cabling-equipment"][data-hostname="${hostname}"]`).first();
    await expect(topEquipment).toBeVisible();
    const geometry = await topEquipment.evaluate(element => {
      const box = element.getBoundingClientRect();
      const shell = element.parentElement!.getBoundingClientRect();
      return { equipmentBottom: box.bottom, railTop: shell.top + Number.parseFloat(getComputedStyle(element.parentElement!).borderTopWidth) * shell.width / element.parentElement!.offsetWidth };
    });
    expect(geometry.equipmentBottom).toBeLessThanOrEqual(geometry.railTop);
    await page.reload();
    await expect(topEquipment).toBeVisible();

    await page.goto(`/devices/${deviceId}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.locator("form").getByText("Rack top", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Studio Beta" })).toHaveAttribute(
      "href",
      "/racks?rackId=rack_cmp",
    );
    await page.getByRole("textbox", { name: "Manufacturer", exact: true }).fill("E2E vendor");
    const saveResponse = page.waitForResponse((response) =>
      response.request().method() === "PATCH" &&
      response.url().endsWith(`/api/devices/${deviceId}`),
    );
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    const savedEditResponse = await saveResponse;
    expect(savedEditResponse.status(), await savedEditResponse.text()).toBe(200);
    await page.reload();
    const saved = await request.get(`/api/devices/${deviceId}`, { headers });
    expect(saved.status()).toBe(200);
    expect(await saved.json()).toMatchObject({
      manufacturer: "E2E vendor",
      rackId: "rack_cmp",
      roomId: "room_lab",
      rackMountKind: "rack-top",
      rackColumn: 2,
      startU: null,
    });
    await page.goto("/visualizer"); await topEquipment.click();
    const openDevice = page.getByRole("link", {name:"Open device",exact:true});
    await openDevice.focus(); await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Tab");
    await expect(openDevice).toBeFocused(); await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/devices/${deviceId}$`));

  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});

test("Visualizer Inspector labels editable manufacturer and discovered vendor separately", async ({ page }) => {
  await page.route("**/api/devices", async (route) => {
    const response = await route.fetch();
    const devices = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: devices.map((device) =>
        device.id === "d_unifi" ? { ...device, manufacturer: "Manual manufacturer" } : device,
      ),
    });
  });
  await page.route("**/api/discovery", async (route) => {
    const response = await route.fetch();
    const discovered = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: [
        ...discovered,
        {
          id: "e2e-discovery-vendor",
          labId: "lab_home",
          ipAddress: "192.0.2.250",
          vendor: "Detected vendor",
          source: "snmp",
          status: "imported",
          importedDeviceId: "d_unifi",
          lastScannedAt: "2026-09-29T00:00:00.000Z",
        },
      ],
    });
  });
  await authenticate(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/visualizer");
  await page.locator('[data-visualizer-device-id="d_unifi"]').click();
  await expect(page.getByText("Manufacturer", { exact: true }).locator("..")).toContainText(
    "Manual manufacturer",
  );
  await expect(page.getByText("Vendor", { exact: true }).locator("..")).toContainText(
    "Detected vendor",
  );
});

async function expectTracePngDownload(
  page: Page,
  expectedFilename: string,
  trigger: Locator = page.getByTestId("trace-download-image"),
) {
  const downloadPromise = page.waitForEvent("download");
  await trigger.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(expectedFilename);

  const downloadPath = await download.path();
  expect(downloadPath).not.toBeNull();
  const png = await readFile(downloadPath!);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.readUInt32BE(16)).toBeGreaterThan(0);
  expect(png.readUInt32BE(20)).toBeGreaterThan(0);
}

async function expectTraceSvgDownload(
  page: Page,
  expectedFilename: string,
  trigger: Locator = page.getByTestId("trace-download-svg"),
) {
  const downloadPromise = page.waitForEvent("download");
  await trigger.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(expectedFilename);
  const svg = await readFile((await download.path())!, "utf8");
  expect(svg).toMatch(/^<svg[^>]+>/);
  expect(svg).toContain("</svg>");
}

test("responsive and serious accessibility matrix passes for supported modes", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(1_800_000);
  const errors: string[] = [];
  for (const mode of [
    {
      name: "light",
      language: "en",
      lang: "en",
      direction: "ltr",
      theme: "light",
    },
    {
      name: "dark",
      language: "en",
      lang: "en",
      direction: "ltr",
      theme: "dark",
    },
    {
      name: "French",
      language: "fr",
      lang: "fr-FR",
      direction: "ltr",
      theme: "light",
    },
    {
      name: "French dark",
      language: "fr",
      lang: "fr-FR",
      direction: "ltr",
      theme: "dark",
    },
    {
      name: "Arabic RTL light",
      language: "ar",
      lang: "ar",
      direction: "rtl",
      theme: "light",
    },
    {
      name: "Arabic RTL",
      language: "ar",
      lang: "ar",
      direction: "rtl",
      theme: "dark",
    },
  ]) {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(`${mode.name}: ${message.text()}`);
      }
    });
    try {
      await authenticate(page);
      await page.goto("/");
      await page.evaluate(({ language, theme }) => {
        localStorage.setItem("rackpad.language", language);
        localStorage.setItem("rackpad-theme", theme);
      }, mode);
      for (const viewport of [
        { width: 1024, height: 768 },
        { width: 1280, height: 720 },
        { width: 1440, height: 900 },
        { width: 1920, height: 1200 },
      ]) {
        await page.setViewportSize(viewport);
        for (const route of primaryRoutes) {
          await page.goto(route);
          await expect(
            page.locator("h1").first(),
            `${route} did not finish loading in ${mode.name} at ${viewport.width}px`,
          ).toBeVisible({ timeout: 15_000 });
          await expect
            .poll(() => page.evaluate(() => document.documentElement.lang))
            .toBe(mode.lang);
          await expect
            .poll(() => page.evaluate(() => document.documentElement.dir))
            .toBe(mode.direction);
          if (route === "/discovery") {
            const inbox = page.getByTestId("discovery-inbox");
            const inspector = page.getByTestId("discovery-inspector");
            await inbox.scrollIntoViewIfNeeded();
            await expect(inbox).toBeVisible();
            await expect(inspector).toBeVisible();
            const [box, inspectorBox] = await Promise.all([
              inbox.boundingBox(),
              inspector.boundingBox(),
            ]);
            expect(
              box?.height ?? 0,
              `Discovery inbox collapsed in ${mode.name} at ${viewport.width}px`,
            ).toBeGreaterThanOrEqual(352);
            if (viewport.width < 1280) {
              expect(
                await inbox.evaluate(
                  (element) => getComputedStyle(element).overflowY,
                ),
                `Discovery inbox cannot scroll in ${mode.name} at ${viewport.width}px`,
              ).toBe("auto");
              expect(
                inspectorBox?.y ?? 0,
                `Discovery inspector overlaps the inbox in ${mode.name} at ${viewport.width}px`,
              ).toBeGreaterThanOrEqual((box?.y ?? 0) + (box?.height ?? 0) + 10);
            } else {
              expect(
                inspectorBox?.height ?? 0,
                `Discovery inspector stayed too short in ${mode.name} at ${viewport.width}px`,
              ).toBeGreaterThanOrEqual(600);
            }
          }
          const overflows = await page.evaluate(
            () =>
              document.documentElement.scrollWidth >
              document.documentElement.clientWidth + 1,
          );
          expect(
            overflows,
            `${route} overflowed in ${mode.name} at ${viewport.width}px`,
          ).toBeFalsy();
          const results = await new AxeBuilder({ page }).analyze();
          const blocking = results.violations.filter(
            (violation) =>
              violation.impact === "critical" || violation.impact === "serious",
          );
          expect(
            blocking,
            `${route} has serious accessibility violations in ${mode.name} at ${viewport.width}px`,
          ).toEqual([]);
        }
      }
    } finally {
      await context.close();
    }
  }
  expect(errors).toEqual([]);
});

test("all primary routes load without document overflow in both demo labs", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await authenticate(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  for (const labName of ["Home Lab", "Studio / Office"]) {
    // An immediate count during startup can miss the current lab, whose
    // menu entry is intentionally disabled.
    await expect(page.getByRole("button", { name: /^Lab (Home Lab|Studio \/ Office)$/ })).toBeVisible();
    const labButton = page.getByRole("button", {
      name: new RegExp(`Lab ${labName}`),
    });
    if (!(await labButton.count())) {
      await page.getByRole("button", { name: /^Lab / }).click();
      await page
        .getByRole("button", { name: new RegExp(`^${labName}`) })
        .click();
      await expect(
        page.getByRole("button", { name: new RegExp(`Lab ${labName}`) }),
      ).toBeVisible();
    }

    for (const route of primaryRoutes) {
      await page.goto(route);
      await expect(page.locator("h1").first()).toBeVisible({ timeout: 15_000 });
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth + 1,
        ),
        `${route} overflowed for ${labName}`,
      ).toBeTruthy();
    }
  }
});

test("Compute host eligibility distinguishes storage from storage enclosures", async ({
  page,
  request,
}) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(16).slice(-7);
  const serverTypeId = `e2e_compute_server_${suffix}`;
  const endpointTypeId = `e2e_compute_endpoint_${suffix}`;
  const storageTypeId = `e2e_compute_storage_${suffix}`;
  const enclosureTypeId = `e2e_compute_enclosure_${suffix}`;
  const serverHostname = `compute-host-${suffix}`;
  const endpointHostname = `compute-endpoint-${suffix}`;
  const storageHostname = `compute-storage-${suffix}`;
  const enclosureHostname = `compute-enclosure-${suffix}`;
  const customStorageHostname = `compute-custom-storage-${suffix}`;
  const customEnclosureHostname = `compute-custom-enclosure-${suffix}`;
  const guestHostname = `compute-guest-${suffix}`;
  const containerHostname = `compute-container-${suffix}`;
  const switchName = `compute-switch-${suffix}`;
  const deviceIds: string[] = [];
  const deviceTypeIds: string[] = [];
  let virtualSwitchId = "";
  let viewerId = "";
  let viewerContext: Awaited<ReturnType<typeof page.context>> | null = null;

  try {
    for (const definition of [
      {
        id: serverTypeId,
        label: `E2E compute server ${suffix}`,
        parentType: "server",
      },
      {
        id: endpointTypeId,
        label: `E2E compute endpoint ${suffix}`,
        parentType: "endpoint",
      },
      {
        id: storageTypeId,
        label: `E2E compute storage ${suffix}`,
        parentType: "storage",
      },
      {
        id: enclosureTypeId,
        label: `E2E compute enclosure ${suffix}`,
        parentType: "storage_enclosure",
      },
    ]) {
      const response = await request.post("/api/device-types", {
        headers,
        data: definition,
      });
      expect(response.status()).toBe(201);
      const created = (await response.json()) as {
        id: string;
        parentType: string;
      };
      expect(created.parentType).toBe(definition.parentType);
      deviceTypeIds.push(created.id);
    }

    for (const device of [
      {
        hostname: serverHostname,
        deviceType: serverTypeId,
      },
      {
        hostname: endpointHostname,
        deviceType: endpointTypeId,
      },
      {
        hostname: storageHostname,
        deviceType: "storage",
      },
      {
        hostname: enclosureHostname,
        deviceType: "storage_enclosure",
      },
      {
        hostname: customStorageHostname,
        deviceType: storageTypeId,
      },
      {
        hostname: customEnclosureHostname,
        deviceType: enclosureTypeId,
      },
    ]) {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          ...device,
          placement: "room",
          status: "unknown",
        },
      });
      expect(response.status()).toBe(201);
      deviceIds.push(((await response.json()) as { id: string }).id);
    }

    const hostDeviceId = deviceIds[0];
    await page.goto(`/devices/${hostDeviceId}`);
    await expect(page.getByRole("tab", { name: /Compute/ })).toBeVisible();
    await page.goto(`/devices/${deviceIds[3]}`);
    await expect(page.getByRole("tab", { name: /Compute/ })).toHaveCount(0);

    await page.goto("/compute");
    await expect(page.locator("h1").first()).toBeVisible();
    await expect(
      page.getByRole("link", { name: serverHostname, exact: true }),
    ).toBeVisible();
    for (const hostname of [storageHostname, customStorageHostname]) {
      const hostCard = page
        .getByRole("link", { name: hostname, exact: true })
        .locator(
          "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' rk-panel-inset ')][1]",
        );
      await expect(hostCard).toBeVisible();
      await expect(
        hostCard.getByRole("button", { name: "Add bridge", exact: true }),
      ).toBeVisible();
    }
    for (const hostname of [
      endpointHostname,
      enclosureHostname,
      customEnclosureHostname,
    ]) {
      await expect(page.getByText(hostname, { exact: true })).toHaveCount(0);
    }

    for (const workload of [
      {
        hostname: guestHostname,
        deviceType: "vm",
        cpuCores: 4,
        memoryGb: 8,
        storageGb: 120,
      },
      {
        hostname: containerHostname,
        deviceType: "container",
        cpuCores: 2,
        memoryGb: 4,
        storageGb: 40,
      },
    ]) {
      const workloadResponse = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          ...workload,
          placement: "virtual",
          parentDeviceId: hostDeviceId,
          status: "online",
        },
      });
      expect(workloadResponse.status()).toBe(201);
      deviceIds.unshift(((await workloadResponse.json()) as { id: string }).id);
    }
    const switchResponse = await request.post("/api/virtual-switches", {
      headers,
      data: {
        hostDeviceId,
        name: switchName,
        kind: "internal",
        notes: "Read-only device Compute card",
      },
    });
    expect(switchResponse.status()).toBe(201);
    virtualSwitchId = ((await switchResponse.json()) as { id: string }).id;

    await page.goto("/compute");
    const activeHostCard = page
      .getByRole("heading", { name: serverHostname, exact: true })
      .locator(
        "xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' rk-panel ')][1]",
      );
    await expect(activeHostCard).toBeVisible();
    await expect(activeHostCard).toContainText(guestHostname);
    await expect(activeHostCard).toContainText(containerHostname);
    await expect(
      activeHostCard.getByRole("button", { name: "Add VM on host" }),
    ).toBeVisible();

    await page.goto(`/devices/${hostDeviceId}?tab=compute`);
    const deviceCompute = page.getByTestId("device-compute-panel");
    await expect(deviceCompute).toBeVisible();
    await expect(deviceCompute).toContainText(guestHostname);
    await expect(deviceCompute).toContainText(containerHostname);
    await expect(deviceCompute).toContainText(switchName);
    await expect(deviceCompute).toContainText("Memory GB");
    await expect(deviceCompute.getByRole("button")).toHaveCount(0);

    const username = `compute-viewer-${suffix}`;
    const viewerResponse = await request.post("/api/users", {
      headers,
      data: {
        username,
        displayName: "Compute Viewer",
        password: "compute-viewer-password",
        role: "viewer",
      },
    });
    expect(viewerResponse.status()).toBe(201);
    viewerId = ((await viewerResponse.json()) as { id: string }).id;
    const viewerLogin = await request.post("/api/auth/login", {
      data: { username, password: "compute-viewer-password" },
    });
    expect(viewerLogin.ok()).toBeTruthy();
    const viewerToken = ((await viewerLogin.json()) as { token: string }).token;
    viewerContext = await page.context().browser()!.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
    }, viewerToken);
    await viewerPage.goto(
      `http://127.0.0.1:5173/devices/${hostDeviceId}?tab=compute`,
    );
    const viewerPanel = viewerPage.getByTestId("device-compute-panel");
    await expect(viewerPanel).toContainText(guestHostname);
    await expect(viewerPanel).toContainText(containerHostname);
    await expect(viewerPanel.getByRole("button")).toHaveCount(0);
  } finally {
    await viewerContext?.close();
    if (viewerId) await request.delete(`/api/users/${viewerId}`, { headers });
    if (virtualSwitchId) {
      await request.delete(`/api/virtual-switches/${virtualSwitchId}`, {
        headers,
      });
    }
    for (const deviceId of deviceIds) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
    for (const deviceTypeId of deviceTypeIds.reverse()) {
      await request.delete(`/api/device-types/${deviceTypeId}`, { headers });
    }
  }
});

test("visualizer trace downloads standalone PNGs under the production CSP", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("rackpad-theme", "dark");
    const originalCreateObjectUrl = URL.createObjectURL.bind(URL);
    const originalRevokeObjectUrl = URL.revokeObjectURL.bind(URL);
    const traceObjectUrls = {
      created: [] as string[],
      revoked: [] as string[],
      svgByUrl: {} as Record<string, string>,
    };
    Object.assign(window, { __traceObjectUrls: traceObjectUrls });
    URL.createObjectURL = (object) => {
      const url = originalCreateObjectUrl(object);
      traceObjectUrls.created.push(url);
      if (object instanceof Blob && object.type.startsWith("image/svg+xml")) {
        void object.text().then((svg) => {
          traceObjectUrls.svgByUrl[url] = svg;
        });
      }
      return url;
    };
    URL.revokeObjectURL = (url) => {
      traceObjectUrls.revoked.push(url);
      originalRevokeObjectUrl(url);
    };
  });
  await page.route("**/api/ports", async (route) => {
    const response = await route.fetch();
    const ports = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: [
        ...ports.filter(
          (port) =>
            !(
              port.deviceId === "d_pp24" &&
              port.name === "1" &&
              port.face === "rear"
            ),
        ),
        {
          id: "p_e2e_pp24_1_rear",
          deviceId: "d_pp24",
          name: "1",
          position: 1,
          kind: "rj45",
          speed: "1G",
          linkState: "up",
          mode: "access",
          vlanId: null,
          allowedVlanIds: null,
          description: null,
          face: "rear",
          virtualSwitchId: null,
          snmpIfIndex: null,
          macAddress: null,
          portRole: "physical",
          aggregatePortId: null,
        },
      ],
    });
  });
  await page.route("**/api/port-links", async (route) => {
    const response = await route.fetch();
    const links = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: [
        ...links
          .filter(
            (link) =>
              link.fromPortId !== "p_d_fw_3" && link.toPortId !== "p_d_fw_3",
          )
          .map((link) =>
            link.id === "l_1" ? { ...link, cableLength: "29ft" } : link,
          ),
        {
          id: "l_e2e_patch_trace",
          fromPortId: "p_d_fw_3",
          toPortId: "p_e2e_pp24_1_rear",
          cableType: "Cat6",
          cableLength: "6ft",
          color: "orange",
          notes: null,
        },
      ],
    });
  });

  await authenticate(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  const visualizerResponse = await page.goto("/visualizer");
  expect(visualizerResponse?.headers()["content-security-policy"]).toContain(
    "img-src 'self' data: blob:",
  );
  await expect(page.locator("h1").first()).toBeVisible();

  await page.getByTestId("visualizer-trace-toggle").click();
  await page
    .getByTestId("trace-device-select")
    .selectOption({ label: "unifi-01" });
  await page.getByTestId("trace-port-select").selectOption("p_d_unifi_1");
  await page.getByTestId("trace-submit").click();
  await expect(page.getByTestId("trace-download-image")).toBeVisible();
  await expectTraceSvgDownload(
    page,
    "rackpad-trace-unifi-01-eth0-to-sw-tor-01-24.svg",
  );
  await page.getByTestId("trace-preview-image").click();
  const directDialog = page.getByTestId("trace-image-dialog");
  const directPreview = page.getByTestId("trace-preview-svg");
  await expect(directDialog).toBeVisible();
  await expect(directPreview).toHaveAttribute("width", "640");
  const directDimensions = await directPreview.evaluate((image) => ({
    height: Number(image.getAttribute("height")),
    naturalHeight: (image as HTMLImageElement).naturalHeight,
    naturalWidth: (image as HTMLImageElement).naturalWidth,
    url: (image as HTMLImageElement).src,
  }));
  expect(directDimensions.height).toBeGreaterThan(0);
  expect(directDimensions.naturalWidth).toBe(640);
  expect(directDimensions.naturalHeight).toBe(directDimensions.height);
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          (
            window as typeof window & {
              __traceObjectUrls: { svgByUrl: Record<string, string> };
            }
          ).__traceObjectUrls.svgByUrl[url] ?? "",
        directDimensions.url,
      ),
    )
    .toContain('data-theme="dark"');
  await page.getByTestId("trace-preview-close").click();
  await expect(directDialog).toHaveCount(0);
  await expect(page.getByTestId("trace-preview-image")).toBeFocused();
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          (
            window as typeof window & {
              __traceObjectUrls: { revoked: string[] };
            }
          ).__traceObjectUrls.revoked.includes(url),
        directDimensions.url,
      ),
    )
    .toBeTruthy();
  await expectTracePngDownload(
    page,
    "rackpad-trace-unifi-01-eth0-to-sw-tor-01-24.png",
  );

  await page.goto("/visualizer");
  await expect(page.locator("h1").first()).toBeVisible();
  await page.getByTestId("visualizer-trace-toggle").click();
  await page
    .getByTestId("trace-device-select")
    .selectOption({ label: "fw-01" });
  await page.getByTestId("trace-port-select").selectOption("p_d_fw_3");
  await page.getByTestId("trace-submit").click();
  await expect(page.getByText("Trace hops").locator("..")).toContainText(
    "3 hops",
  );
  await expect(page.getByText("Trace hops").locator("..")).toContainText(
    "35ft",
  );
  await page.getByTestId("trace-preview-image").click();
  const multiHopDialog = page.getByTestId("trace-image-dialog");
  const multiHopPreview = page.getByTestId("trace-preview-svg");
  await expect(multiHopDialog).toBeVisible();
  const multiHopPreviewState = await multiHopPreview.evaluate((image) => ({
    height: Number(image.getAttribute("height")),
    url: (image as HTMLImageElement).src,
  }));
  expect(multiHopPreviewState.height).toBeGreaterThan(directDimensions.height);
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          (
            window as typeof window & {
              __traceObjectUrls: { svgByUrl: Record<string, string> };
            }
          ).__traceObjectUrls.svgByUrl[url] ?? "",
        multiHopPreviewState.url,
      ),
    )
    .toContain("Internal pass-through");
  const multiHopSvg = await page.evaluate(
    (url) =>
      (
        window as typeof window & {
          __traceObjectUrls: { svgByUrl: Record<string, string> };
        }
      ).__traceObjectUrls.svgByUrl[url],
    multiHopPreviewState.url,
  );
  expect(multiHopSvg).toContain("fw-01");
  expect(multiHopSvg).toContain("sw-tor-01");
  expect(multiHopSvg).toContain('data-device-icon="shield"');
  expect(multiHopSvg).toContain('data-device-icon="network"');
  expect(multiHopSvg).toContain('data-theme="dark"');
  expect(multiHopSvg).toContain('fill="#070a0f"');
  expect(multiHopSvg).toContain("3 hops · Length: 35ft");
  await page.keyboard.press("Escape");
  await expect(multiHopDialog).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          (
            window as typeof window & {
              __traceObjectUrls: { revoked: string[] };
            }
          ).__traceObjectUrls.revoked.includes(url),
        multiHopPreviewState.url,
      ),
    )
    .toBeTruthy();

  await page.getByTestId("trace-preview-image").click();
  await expectTracePngDownload(
    page,
    "rackpad-trace-fw-01-igb2-to-sw-tor-01-1.png",
    page.getByTestId("trace-preview-download-image"),
  );
  await page.getByTestId("trace-preview-close").click();

  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => document.documentElement.classList.contains("light")),
    )
    .toBeTruthy();
  await page.getByTestId("trace-preview-image").click();
  const lightPreview = page.getByTestId("trace-preview-svg");
  const lightPreviewUrl = await lightPreview.evaluate(
    (image) => (image as HTMLImageElement).src,
  );
  await expect
    .poll(() =>
      page.evaluate(
        (url) =>
          (
            window as typeof window & {
              __traceObjectUrls: { svgByUrl: Record<string, string> };
            }
          ).__traceObjectUrls.svgByUrl[url] ?? "",
        lightPreviewUrl,
      ),
    )
    .not.toBe("");
  const lightSvg = await page.evaluate(
    (url) =>
      (
        window as typeof window & {
          __traceObjectUrls: { svgByUrl: Record<string, string> };
        }
      ).__traceObjectUrls.svgByUrl[url],
    lightPreviewUrl,
  );
  expect(lightSvg).toContain('data-theme="light"');
  expect(lightSvg).toContain('fill="#f8fafc"');
  expect(lightSvg).toContain("3 hops · Length: 35ft");
  expect(lightSvg).not.toBe(multiHopSvg);
  await expectTracePngDownload(
    page,
    "rackpad-trace-fw-01-igb2-to-sw-tor-01-1.png",
    page.getByTestId("trace-preview-download-image"),
  );
  await page.getByTestId("trace-preview-close").click();

  await page.evaluate(() => {
    localStorage.setItem("rackpad.visualizer.layout-mode", "rack");
    localStorage.setItem("rackpad.visualizer.rack-cabling-room", "room_lab");
  });
  await page.setViewportSize({ width: 1920, height: 1000 });
  await page.reload();
  await setRackCablingRooms(page, ["room_lab"]);
  await page.getByRole("button", { name: "Trace mode" }).click();
  await page.getByRole("button", { name: /eth0 · rj45/, exact: true }).first().click();
  await expect(page.getByTestId("trace-preview-image").first()).toBeVisible();
  await page.getByTestId("trace-preview-image").first().click();
  await expect(page.getByTestId("trace-preview-svg")).toBeVisible();
  await expectTracePngDownload(
    page,
    "rackpad-trace-unifi-01-eth0-to-sw-tor-01-24.png",
    page.getByTestId("trace-preview-download-image"),
  );
  await expectTraceSvgDownload(
    page,
    "rackpad-trace-unifi-01-eth0-to-sw-tor-01-24.svg",
    page.getByTestId("trace-preview-download-svg"),
  );
  await page.getByTestId("trace-preview-close").click();
});

test("cables support atomic bulk metadata editing for physical and aggregate links", async ({
  browser,
  page,
  request,
}) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(16).slice(-7);
  const deviceIds: string[] = [];
  let viewerId = "";

  async function createDevice(hostname: string) {
    const response = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname,
        deviceType: "switch",
        status: "online",
      },
    });
    expect(response.status()).toBe(201);
    const device = (await response.json()) as { id: string };
    deviceIds.push(device.id);
    return device;
  }

  async function createPort(deviceId: string, name: string) {
    const response = await request.post("/api/ports", {
      headers,
      data: {
        deviceId,
        name,
        kind: "rj45",
        linkState: "down",
        speed: "1G",
      },
    });
    expect(response.status()).toBe(201);
    return (await response.json()) as { id: string };
  }

  try {
    const leftHostname = `bulk-cable-left-${suffix}`;
    const rightHostname = `bulk-cable-right-${suffix}`;
    const leftDevice = await createDevice(leftHostname);
    const rightDevice = await createDevice(rightHostname);
    const leftMembers = [
      await createPort(leftDevice.id, "Gi0/1"),
      await createPort(leftDevice.id, "Gi0/2"),
    ];
    const rightMembers = [
      await createPort(rightDevice.id, "Gi0/1"),
      await createPort(rightDevice.id, "Gi0/2"),
    ];
    const leftPhysical = await createPort(leftDevice.id, "Gi0/3");
    const rightPhysical = await createPort(rightDevice.id, "Gi0/3");

    const [leftAggregateResponse, rightAggregateResponse] = await Promise.all([
      request.post("/api/port-aggregates", {
        headers,
        data: {
          deviceId: leftDevice.id,
          name: "Port-channel1",
          memberPortIds: leftMembers.map((port) => port.id),
        },
      }),
      request.post("/api/port-aggregates", {
        headers,
        data: {
          deviceId: rightDevice.id,
          name: "Port-channel1",
          memberPortIds: rightMembers.map((port) => port.id),
        },
      }),
    ]);
    expect(leftAggregateResponse.status()).toBe(201);
    expect(rightAggregateResponse.status()).toBe(201);
    const leftAggregate = (await leftAggregateResponse.json()) as {
      aggregate: { id: string };
    };
    const rightAggregate = (await rightAggregateResponse.json()) as {
      aggregate: { id: string };
    };

    const [physicalResponse, logicalResponse] = await Promise.all([
      request.post("/api/port-links", {
        headers,
        data: {
          fromPortId: leftPhysical.id,
          toPortId: rightPhysical.id,
          cableType: "Cat5e",
          cableLength: "1m",
          color: "gray",
        },
      }),
      request.post("/api/port-links", {
        headers,
        data: {
          fromPortId: leftAggregate.aggregate.id,
          toPortId: rightAggregate.aggregate.id,
          cableType: "lacp",
          cableLength: "logical",
          color: "gray",
        },
      }),
    ]);
    expect(physicalResponse.status()).toBe(201);
    expect(logicalResponse.status()).toBe(201);
    const physicalLink = (await physicalResponse.json()) as { id: string };
    const logicalLink = (await logicalResponse.json()) as { id: string };

    await page.goto("/cables");
    const physicalCheckbox = page.getByTestId(
      `cable-select-${physicalLink.id}`,
    );
    const logicalCheckbox = page.getByTestId(`cable-select-${logicalLink.id}`);
    await expect(physicalCheckbox).toBeVisible();
    await expect(logicalCheckbox).toBeVisible();
    await expect(
      logicalCheckbox.locator("xpath=ancestor::tr").getByText("Aggregate port"),
    ).toBeVisible();

    await physicalCheckbox
      .locator("xpath=ancestor::tr")
      .getByText(leftHostname)
      .click();
    await expect(
      page.getByText("Selected cable", { exact: true }),
    ).toBeVisible();

    await physicalCheckbox.check();
    await logicalCheckbox.check();
    const bulkEditor = page.getByTestId("cable-bulk-editor");
    await expect(bulkEditor).toContainText("2 selected");
    await page.getByTestId("bulk-cable-type-enabled").check();
    await page.getByTestId("bulk-cable-length-enabled").check();
    await page.getByTestId("bulk-cable-color-enabled").check();
    await page.getByTestId("bulk-cable-type").fill("Cat6a");
    await page.getByTestId("bulk-cable-length").fill("3m");
    await page.getByTestId("bulk-cable-color").locator("input").fill("purple");
    await page.getByTestId("bulk-cable-apply").click();
    await expect(bulkEditor).toHaveCount(0);

    for (const linkId of [physicalLink.id, logicalLink.id]) {
      const response = await request.get(`/api/port-links/${linkId}`, {
        headers,
      });
      expect(response.ok()).toBeTruthy();
      const link = (await response.json()) as {
        cableType: string;
        cableLength: string;
        color: string;
      };
      expect(link).toMatchObject({
        cableType: "Cat6a",
        cableLength: "3m",
        color: "purple",
      });
    }

    const search = page.getByPlaceholder(
      "Search by device, port, type, color...",
    );
    await search.fill(suffix);
    await page.getByTestId("cable-select-all").check();
    await expect(page.getByTestId("cable-bulk-editor")).toContainText(
      "2 selected",
    );
    await page.getByTestId("bulk-cable-length-enabled").check();
    await page.getByTestId("bulk-cable-apply").click();
    await expect(page.getByTestId("cable-bulk-editor")).toHaveCount(0);

    for (const linkId of [physicalLink.id, logicalLink.id]) {
      const response = await request.get(`/api/port-links/${linkId}`, {
        headers,
      });
      expect(
        ((await response.json()) as { cableLength: string | null }).cableLength,
      ).toBeNull();
    }

    const viewerResponse = await request.post("/api/users", {
      headers,
      data: {
        username: `cable-viewer-${suffix}`,
        displayName: "Cable Viewer",
        password: "cable-viewer-password",
        role: "viewer",
      },
    });
    expect(viewerResponse.status()).toBe(201);
    viewerId = ((await viewerResponse.json()) as { id: string }).id;
    const viewerLogin = await request.post("/api/auth/login", {
      data: {
        username: `cable-viewer-${suffix}`,
        password: "cable-viewer-password",
      },
    });
    expect(viewerLogin.ok()).toBeTruthy();
    const viewerToken = ((await viewerLogin.json()) as { token: string }).token;
    const viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
    }, viewerToken);
    await viewerPage.goto("http://127.0.0.1:5173/cables");
    await expect(viewerPage.getByTestId("cable-select-all")).toHaveCount(0);
    await expect(viewerPage.getByTestId("cable-bulk-editor")).toHaveCount(0);
    await viewerContext.close();
  } finally {
    if (viewerId) {
      await request.delete(`/api/users/${viewerId}`, { headers });
    }
    for (const deviceId of deviceIds) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
  }
});

test("UI regression surfaces remain reachable and unclipped", async ({
  page,
  request,
}) => {
  test.setTimeout(180_000);
  await authenticate(page);
  await page.setViewportSize({ width: 1024, height: 768 });

  await page.route("**/api/discovery/scan", async (route) => {
    const timestamp = new Date().toISOString();
    const result = {
      chunkCount: 1,
      scannedHostCount: 254,
      discoveredCount: 2,
      macAddressCount: 2,
      vendorCount: 2,
      technicalCount: 1,
      diagnostics: [
        {
          code: "e2e-safe-scan",
          severity: "warning",
          message: "Intercepted browser regression scan.",
          detail: "No network traffic was generated.",
        },
      ],
      rows: [],
    };
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        job: {
          id: "e2e-discovery-job",
          labId: "lab_home",
          cidr: "10.0.10.0/24",
          status: "completed",
          createdAt: timestamp,
          updatedAt: timestamp,
          startedAt: timestamp,
          finishedAt: timestamp,
          result,
          error: null,
          queuePosition: null,
        },
      }),
    });
  });
  await page.goto("/discovery");
  await expect(
    page.getByRole("button", { name: "Add schedule" }),
  ).toBeVisible();
  const scheduleRow = page
    .getByRole("row")
    .filter({ hasText: "Sample management scan" });
  const scheduleTimestamp = scheduleRow.locator("span[title]");
  await expect(scheduleTimestamp).toBeVisible();
  await expect(scheduleTimestamp).not.toContainText("T02:");
  await expect(scheduleTimestamp).toHaveAttribute("title", /\d/);
  await page.getByRole("button", { name: "Actions" }).click();
  await page
    .locator('select[aria-label="Discovery scan target"]:visible')
    .selectOption("s_default");
  await page
    .getByRole("button", { name: "Scan subnet" })
    .filter({ visible: true })
    .click();
  const scanSummary = page.getByTestId("discovery-scan-summary");
  await expect(scanSummary).toBeVisible();
  await expect(scanSummary).toContainText("254 hosts");
  const scanSummaryState = await scanSummary.evaluate((element) => ({
    flexShrink: getComputedStyle(element).flexShrink,
    clipped: element.scrollHeight > element.clientHeight + 1,
  }));
  expect(scanSummaryState.flexShrink).toBe("0");
  expect(scanSummaryState.clipped).toBeFalsy();

  await page.goto("/documentation");
  const editor = page.getByTestId("documentation-editor");
  const preview = page.getByTestId("documentation-preview");
  await expect(editor).toBeVisible();
  await expect(preview).toBeVisible();
  const [editorBox, previewBox] = await Promise.all([
    editor.boundingBox(),
    preview.boundingBox(),
  ]);
  expect(previewBox?.y ?? 0).toBeGreaterThan(
    (editorBox?.y ?? 0) + (editorBox?.height ?? 0),
  );
  await preview.scrollIntoViewIfNeeded();
  await expect(preview).toBeInViewport();

  for (const route of ["/networks", "/audit-log"]) {
    await page.goto(route);
    const shell = page.locator(".rk-table-shell").first();
    await expect(shell).toBeVisible();
    expect(
      await shell.evaluate((element) => getComputedStyle(element).overflowX),
    ).toBe("auto");
    const scrollState = await shell.evaluate((element) => {
      // Data volume and font metrics can let a table fit exactly on some
      // runners. Add a test-only probe so this verifies both scroll axes
      // without requiring production content to overflow when it already fits.
      const probe = document.createElement("div");
      probe.setAttribute("aria-hidden", "true");
      probe.style.width = `${element.clientWidth + 64}px`;
      probe.style.height = `${element.clientHeight + 64}px`;
      element.append(probe);
      return {
        horizontal: element.scrollWidth > element.clientWidth + 1,
        vertical: element.scrollHeight > element.clientHeight + 1,
      };
    });
    expect(scrollState.horizontal, `${route} had no horizontal overflow`).toBe(
      true,
    );
    expect(scrollState.vertical, `${route} had no vertical overflow`).toBe(
      true,
    );
    await shell.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      element.scrollTop = element.scrollHeight;
    });
    expect(
      await shell.evaluate((element) => element.scrollLeft),
    ).toBeGreaterThan(0);
    expect(
      await shell.evaluate((element) => element.scrollTop),
    ).toBeGreaterThan(0);
  }

  await page.goto("/racks");
  const tiles = page.locator(
    '[data-testid="rack-device-tile"][data-height-u="1"]',
  );
  await expect(tiles.first()).toBeVisible();
  const oneUTileState = await tiles.evaluateAll((elements) =>
    elements.map((element) => ({
      clipped: element.scrollHeight > element.clientHeight + 1,
      height: element.clientHeight,
      scrollHeight: element.scrollHeight,
      hostname: element.getAttribute("data-hostname"),
      text: element.textContent?.trim(),
    })),
  );
  expect(
    oneUTileState.every((tile) => !tile.clipped),
    JSON.stringify(oneUTileState.filter((tile) => tile.clipped)),
  ).toBeTruthy();
  expect(
    oneUTileState.every((tile) => tile.hostname === tile.text),
  ).toBeTruthy();

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  const version = page.getByTestId("sidebar-version");
  await expect(version).toBeVisible();
  await expect(version).toHaveAttribute(
    "href",
    "https://github.com/Kobii-git/rackpad",
  );
  await expect(version).toHaveAttribute("target", "_blank");
  await expect(version).toHaveAttribute("rel", "noopener noreferrer");
  expect(
    await version.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBeTruthy();

  await page.goto("/ports");
  await expect(page.getByRole("link", { name: "sw-tor-01" })).toBeVisible();
  const inspector = page.getByTestId("ports-inspector");
  await inspector.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.getByText("SFP+1", { exact: true }).first().click();
  await expect
    .poll(() => inspector.evaluate((element) => element.scrollTop))
    .toBe(0);
  await page.getByRole("button", { name: "4x2.5G + 2x10G Firewall" }).click();
  const templateDialog = page.getByTestId("port-template-dialog");
  await expect(templateDialog).toBeVisible();
  const dialogBox = await templateDialog.boundingBox();
  expect(dialogBox?.height ?? 0).toBeLessThanOrEqual(720);
  const templateScroll = page.getByTestId("port-template-scroll-region");
  expect(
    await templateScroll.evaluate(
      (element) => element.scrollHeight > element.clientHeight + 1,
    ),
  ).toBeTruthy();
  await templateScroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    templateDialog.getByRole("button", { name: "Save template" }),
  ).toBeInViewport();
  await templateDialog.getByRole("button", { name: "Close" }).click();

  await page.goto("/devices/d_fw");
  await page.getByRole("tab", { name: "Network" }).click();
  await page.getByLabel("Subnet").selectOption("s_default");
  await expect(page.getByTestId("network-address-input")).toHaveAttribute(
    "placeholder",
    "10.0.10.1",
  );
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth + 1,
    ),
  ).toBeTruthy();

  await page.getByRole("tab", { name: "Monitoring" }).click();
  const disabledTarget = page.locator(
    '[data-testid="device-monitor-target"][data-monitor-id="mon_fw_https"]',
  );
  await expect(disabledTarget).toContainText("Disabled");
  await disabledTarget.click();
  const monitorEditor = page.getByTestId("device-monitor-editor");
  await expect(
    monitorEditor.getByText("Disabled", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Run now" })).toBeDisabled();
  await expect(monitorEditor).toContainText("Firewall UI");
  await expect(monitorEditor).toContainText("History");
  await expect(monitorEditor).toContainText("Last result");
  await expect(monitorEditor).toContainText("online");
  await expect(monitorEditor).toContainText(
    "Historical example.invalid sample: HTTPS returned 200 with its certificate exception.",
  );
  const monitorUpdateRequest = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      request.url().endsWith("/api/device-monitors/mon_fw_https"),
  );
  await page.getByRole("button", { name: "Save target" }).click();
  expect((await monitorUpdateRequest).postDataJSON()).toMatchObject({
    enabled: false,
    type: "https",
    target: "firewall.example.invalid",
    port: 443,
    path: "/",
  });

  await page.goto("/devices/d_ups");
  await page.getByRole("tab", { name: "Monitoring" }).click();
  const v3Target = page.locator(
    '[data-testid="device-monitor-target"][data-monitor-id="mon_ups_snmp_v3"]',
  );
  await expect(v3Target).toContainText("Disabled");
  await v3Target.click();
  const v3Editor = page.getByTestId("device-monitor-editor");
  await expect(v3Editor.getByLabel("SNMP version")).toHaveValue("3");
  await expect(
    v3Editor.getByRole("textbox", { name: "Community" }),
  ).toHaveValue("");
  const v3UpdateRequest = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      request.url().endsWith("/api/device-monitors/mon_ups_snmp_v3"),
  );
  await page.getByRole("button", { name: "Save target" }).click();
  const v3Update = (await v3UpdateRequest).postDataJSON();
  expect(v3Update).not.toHaveProperty("snmpCommunity");
  expect(v3Update).toMatchObject({
    enabled: false,
    type: "snmp",
    snmpVersion: "3",
    snmpOid: "1.3.6.1.2.1.33.1.2.4.0",
    snmpMatchMode: "any",
  });
  const savedUpsMonitors = (await (
    await request.get("/api/device-monitors?deviceId=d_ups", {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as Array<{
    id: string;
    enabled: boolean;
    snmpVersion?: string | null;
    snmpCommunity?: string | null;
  }>;
  expect(
    savedUpsMonitors.find((monitor) => monitor.id === "mon_ups_snmp_v3"),
  ).toMatchObject({
    enabled: false,
    snmpVersion: "3",
    snmpCommunity: null,
  });

  await page.goto("/monitoring");
  const targetStat = page
    .locator(".rk-panel-inset")
    .filter({ has: page.getByText("Targets", { exact: true }) })
    .first();
  await expect(targetStat).toContainText("0 / 11");
  await expect(targetStat).toContainText("Enabled / Configured");
  const firewallMonitoring = page.locator(
    '[data-testid="device-monitor-card"][data-device-id="d_fw"]',
  );
  await expect(firewallMonitoring).toBeVisible();
  await expect(firewallMonitoring.getByText("Disabled")).toHaveCount(2);
  await expect(
    firewallMonitoring.getByRole("button", { name: "Check now" }),
  ).toBeDisabled();
  await expect(firewallMonitoring).not.toContainText("Last checked");
  await page.getByRole("button", { name: "Compact: Show compact monitor rows", exact: true }).click();
  const firewallMonitorRow = page.locator(
    '[data-testid="device-monitor-row"][data-device-id="d_fw"]',
  );
  await expect(firewallMonitorRow).toContainText("Management ICMP:Disabled");
  await expect(firewallMonitorRow).toContainText("Firewall UI:Disabled");
  await expect(
    firewallMonitorRow.getByText("2 Disabled", { exact: true }),
  ).toBeVisible();
  await expect(
    firewallMonitorRow.getByRole("button", { name: "Check" }),
  ).toBeDisabled();
  await expect(firewallMonitorRow).not.toContainText("online");
  await page.getByRole("button", { name: "Actions" }).click();
  await expect(
    page
      .getByRole("button", { name: "Run all checks" })
      .filter({ visible: true }),
  ).toBeDisabled();

  await page.goto("/ports?deviceId=d_pdu_net&portId=p_d_pdu_net_mgmt");
  await expect(
    page.getByText("Management", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByText("sw-tor-01", { exact: true }).first(),
  ).toBeVisible();
  await page.goto("/ports?deviceId=d_pdu_net&portId=p_d_pdu_net_input");
  await expect(
    page.getByText("Power input", { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText("ups-01", { exact: true }).first()).toBeVisible();

  await page.goto("/networks");
  const colorInput = page.getByTestId("color-input").first();
  await expect(colorInput).toBeVisible();
  expect(
    await colorInput.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBeTruthy();

  await page.evaluate(() => localStorage.setItem("rackpad.language", "fr"));
  await page.goto("/discovery");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang))
    .toBe("fr-FR");
  const frenchScheduleRow = page
    .getByRole("row")
    .filter({ hasText: "Sample management scan" });
  await expect(frenchScheduleRow.locator("span[title]")).not.toContainText(
    "ago",
  );

  await page.evaluate(() => localStorage.setItem("rackpad.language", "en"));

  const devicesBefore = (await (
    await request.get("/api/devices?labId=lab_home", {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as unknown[];
  await page.goto("/imports");
  await page.getByRole("button", { name: "Load sample Proxmox" }).click();
  await expect(
    page.getByText("sample-pve-04", { exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Load sample Hyper-V" }).click();
  await expect(
    page.getByText("sample-hv-01", { exact: true }).first(),
  ).toBeVisible();
  const devicesAfter = (await (
    await request.get("/api/devices?labId=lab_home", {
      headers: { authorization: `Bearer ${token}` },
    })
  ).json()) as unknown[];
  expect(devicesAfter).toHaveLength(devicesBefore.length);

  await page.evaluate(() => localStorage.setItem("rackpad.language", "es"));
  await page.goto("/imports");
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang))
    .toBe("es");
  await expect(
    page.getByRole("button", { name: "Cargar ejemplo de Proxmox" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cargar ejemplo de Hyper-V" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Los ejemplos solo completan esta revisión. No se escribe nada hasta seleccionar «Importar seleccionado».",
      { exact: true },
    ),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth + 1,
    ),
  ).toBeTruthy();
});

test("duplicate device MACs can be grouped and filtered without blocking inventory", async ({
  page,
  request,
}) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(16).slice(-6);
  const duplicateMac = `02:aa:bb:${suffix.slice(0, 2)}:${suffix.slice(2, 4)}:${suffix.slice(4, 6)}`;
  const deviceNames = [
    `duplicate-mac-a-${suffix}`,
    `duplicate-mac-b-${suffix}`,
    `unique-mac-${suffix}`,
  ];
  const createdDeviceIds: string[] = [];

  try {
    for (const [index, hostname] of deviceNames.entries()) {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          hostname,
          deviceType: "endpoint",
          managementIp: `10.254.10.${index + 10}`,
          macAddress:
            index < 2
              ? index === 0
                ? duplicateMac
                : duplicateMac.replaceAll(":", "-").toUpperCase()
              : `02:ff:ee:${suffix.slice(0, 2)}:${suffix.slice(2, 4)}:${suffix.slice(4, 6)}`,
          status: "unknown",
        },
      });
      expect(response.status()).toBe(201);
      createdDeviceIds.push(((await response.json()) as { id: string }).id);
    }

    await page.goto("/devices");
    const filterCount = page.getByTestId("device-filter-count");
    await expect(filterCount).toHaveText(/\d+ of \d+ devices/);
    const totalMatch = (await filterCount.textContent())?.match(
      /(\d+) of (\d+) devices/,
    );
    expect(totalMatch).toBeTruthy();
    const initialTotal = Number(totalMatch?.[2]);
    const search = page.getByPlaceholder(
      "Search hostname, model, IP, MAC, tag...",
    );
    await search.fill(deviceNames[2]);
    await expect(filterCount).toHaveText(`1 of ${initialTotal} devices`);
    await search.clear();
    await expect(filterCount).toHaveText(
      `${initialTotal} of ${initialTotal} devices`,
    );

    await page.getByRole("button", { name: /Duplicate MACs/ }).click();
    await expect(page).toHaveURL(/mac=duplicates/);

    const summary = page.getByTestId("duplicate-mac-summary");
    const table = page.locator("table");
    await expect(summary).toBeVisible();
    await expect(
      table.getByRole("link", { name: deviceNames[0], exact: true }),
    ).toBeVisible();
    await expect(
      table.getByRole("link", { name: deviceNames[1], exact: true }),
    ).toBeVisible();
    await expect(
      table.getByRole("link", { name: deviceNames[2], exact: true }),
    ).toHaveCount(0);

    await expect(filterCount).toHaveText(/\d+ of \d+ devices/);
    const duplicateCountMatch = (await filterCount.textContent())?.match(
      /(\d+) of (\d+) devices/,
    );
    expect(duplicateCountMatch).toBeTruthy();
    expect(Number(duplicateCountMatch?.[2])).toBe(initialTotal);
    const baseDuplicateCount = Number(duplicateCountMatch?.[1]) - 2;
    expect(baseDuplicateCount).toBeGreaterThanOrEqual(2);

    let group = summary
      .getByTestId("duplicate-mac-group")
      .filter({ hasText: duplicateMac });
    await expect(group).toContainText(deviceNames[0]);
    await expect(group).toContainText(deviceNames[1]);
    await expect(group).toContainText("10.254.10.10");
    await expect(group).toContainText("10.254.10.11");

    await expect(
      table.locator('tr[data-duplicate-mac="true"]').filter({
        hasText: deviceNames[0],
      }),
    ).toContainText("Duplicate");

    await group.getByRole("button", { name: "Ignore duplicate" }).click();
    await expect(
      summary
        .getByTestId("duplicate-mac-group")
        .filter({ hasText: duplicateMac }),
    ).toHaveCount(0);
    await expect(filterCount).toHaveText(
      `${baseDuplicateCount} of ${initialTotal} devices`,
    );

    const thirdDuplicateName = `duplicate-mac-c-${suffix}`;
    const thirdDuplicateRes = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname: thirdDuplicateName,
        deviceType: "endpoint",
        managementIp: "10.254.10.13",
        macAddress: duplicateMac,
        status: "unknown",
      },
    });
    expect(thirdDuplicateRes.status()).toBe(201);
    createdDeviceIds.push(
      ((await thirdDuplicateRes.json()) as { id: string }).id,
    );

    await page.reload();
    const expandedTotal = initialTotal + 1;
    await expect(filterCount).toHaveText(
      `${baseDuplicateCount + 3} of ${expandedTotal} devices`,
    );
    group = summary
      .getByTestId("duplicate-mac-group")
      .filter({ hasText: duplicateMac });
    await expect(group).toContainText(thirdDuplicateName);

    await group.getByRole("button", { name: "Ignore duplicate" }).click();
    await expect(group).toHaveCount(0);
    await expect(filterCount).toHaveText(
      `${baseDuplicateCount} of ${expandedTotal} devices`,
    );

    await summary.getByRole("checkbox", { name: /Show ignored/ }).check();
    group = summary
      .getByTestId("duplicate-mac-group")
      .filter({ hasText: duplicateMac });
    await expect(group).toHaveAttribute("data-ignored", "true");
    await expect(group).toContainText("Ignored duplicate");
    const allDuplicateCountMatch = (await filterCount.textContent())?.match(
      /(\d+) of (\d+) devices/,
    );
    expect(Number(allDuplicateCountMatch?.[1])).toBeGreaterThanOrEqual(
      baseDuplicateCount + 3,
    );
    const allDuplicateCount = Number(allDuplicateCountMatch?.[1]);
    await expect(filterCount).toHaveText(
      `${allDuplicateCount} of ${expandedTotal} devices`,
    );
    await expect(
      table.locator('tr[data-ignored-duplicate-mac="true"]').filter({
        hasText: thirdDuplicateName,
      }),
    ).toContainText("Ignored duplicate");

    await group
      .getByRole("button", { name: "Restore duplicate warning" })
      .click();
    await expect(group).not.toHaveAttribute("data-ignored", "true");
    await expect(
      group.getByRole("button", { name: "Ignore duplicate" }),
    ).toBeVisible();
    await expect(filterCount).toHaveText(
      `${allDuplicateCount} of ${expandedTotal} devices`,
    );
  } finally {
    for (const deviceId of createdDeviceIds.reverse()) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
  }
});

test("assigned IPs are searchable and management mismatches link to Network review", async ({
  page,
  request,
}) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(16).slice(-6);
  const subnetOctet = (Number.parseInt(suffix.slice(-2), 16) % 200) + 20;
  const cidr = `198.18.${subnetOctet}.0/24`;
  const managementIp = `198.18.${subnetOctet}.80`;
  const assignedIp = `198.18.${subnetOctet}.96`;
  const unownedIp = `198.18.${subnetOctet}.98`;
  const hostname = `ip-mismatch-${suffix}`;
  let subnetId = "";
  let deviceId = "";
  const assignmentIds: string[] = [];

  try {
    const subnetResponse = await request.post("/api/subnets", {
      headers,
      data: {
        labId: "lab_home",
        cidr,
        name: `IP mismatch E2E ${suffix}`,
      },
    });
    expect(subnetResponse.status()).toBe(201);
    subnetId = ((await subnetResponse.json()) as { id: string }).id;

    const deviceResponse = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname,
        deviceType: "endpoint",
        managementIp,
        status: "unknown",
      },
    });
    expect(deviceResponse.status()).toBe(201);
    deviceId = ((await deviceResponse.json()) as { id: string }).id;

    for (const assignment of [
      {
        ipAddress: assignedIp,
        assignmentType: "device",
        deviceId,
        hostname,
        description: "Recorded device-level assignment",
      },
      {
        ipAddress: unownedIp,
        assignmentType: "reserved",
        hostname: `unowned-${suffix}`,
        description: "Unowned assignment fallback",
      },
    ]) {
      const assignmentResponse = await request.post("/api/ip-assignments", {
        headers,
        data: { subnetId, ...assignment },
      });
      expect(assignmentResponse.status()).toBe(201);
      assignmentIds.push(
        ((await assignmentResponse.json()) as { id: string }).id,
      );
    }

    await page.goto("/devices");
    const search = page.getByPlaceholder(
      "Search hostname, model, IP, MAC, tag...",
    );
    await search.fill(assignedIp);
    const assignedAddressIndicator = page.getByTestId("matched-assigned-ip");
    await expect(assignedAddressIndicator).toContainText(assignedIp);
    const matchingDeviceRow = page.locator("tbody tr").filter({
      hasText: hostname,
    });
    await expect(matchingDeviceRow).toContainText(managementIp);
    await expect(matchingDeviceRow).toContainText(assignedIp);

    await search.clear();
    await page.getByRole("button", { name: /IP mismatches/ }).click();
    await expect(page).toHaveURL(/ip=mismatch/);
    const mismatch = page
      .getByTestId("ip-mismatch-device")
      .filter({ hasText: hostname });
    await expect(mismatch).toContainText(managementIp);
    await expect(mismatch).toContainText(assignedIp);
    await mismatch.getByRole("link", { name: "Review" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/devices/${deviceId}\\?tab=network`),
    );
    await expect(page.getByRole("tab", { name: /Network/ })).toHaveAttribute(
      "data-state",
      "active",
    );
    await expect(page.getByText(assignedIp, { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Search..." }).click();
    const globalSearch = page.getByPlaceholder("Search commands");
    await globalSearch.fill(assignedIp);
    const ownedIpResult = page
      .locator("button")
      .filter({ hasText: assignedIp })
      .filter({ hasText: hostname });
    await expect(ownedIpResult).toBeVisible();
    await ownedIpResult.click();
    await expect(page).toHaveURL(
      new RegExp(`/devices/${deviceId}\\?tab=network`),
    );

    await page.getByRole("button", { name: "Search..." }).click();
    await page.getByPlaceholder("Search commands").fill(unownedIp);
    const unownedIpResult = page
      .locator("button")
      .filter({ hasText: unownedIp })
      .filter({ hasText: `unowned-${suffix}` });
    await expect(unownedIpResult).toBeVisible();
    await unownedIpResult.click();
    await expect(page).toHaveURL(
      new RegExp(`/networks\\?subnetId=${subnetId}`),
    );
  } finally {
    for (const assignmentId of assignmentIds.reverse()) {
      await request.delete(`/api/ip-assignments/${assignmentId}`, { headers });
    }
    if (deviceId) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
    if (subnetId) {
      await request.delete(`/api/subnets/${subnetId}`, { headers });
    }
  }
});

test("HTTPS certificate bypass is explicit in individual and bulk monitor setup", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const suffix = Date.now().toString(16).slice(-6);
  let deviceId = "";

  try {
    const deviceRes = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname: `tls-monitor-${suffix}`,
        deviceType: "server",
        managementIp: "10.254.20.20",
        status: "unknown",
      },
    });
    expect(deviceRes.status()).toBe(201);
    deviceId = ((await deviceRes.json()) as { id: string }).id;

    const monitorRes = await request.post("/api/device-monitors", {
      headers,
      data: {
        deviceId,
        name: "Self-signed UI",
        type: "https",
        target: "10.254.20.20",
        port: 8443,
        path: "/health",
        enabled: false,
      },
    });
    expect(monitorRes.status()).toBe(200);
    const monitor = (await monitorRes.json()) as { id: string };

    await page.goto(`/devices/${deviceId}`);
    await page.getByRole("tab", { name: "Monitoring" }).click();
    await page
      .locator(
        `[data-testid="device-monitor-target"][data-monitor-id="${monitor.id}"]`,
      )
      .click();
    const editor = page.getByTestId("device-monitor-editor");
    const tlsToggle = editor.getByRole("checkbox", {
      name: /Ignore TLS certificate errors/,
    });
    await expect(tlsToggle).toBeVisible();
    await expect(tlsToggle).not.toBeChecked();
    await tlsToggle.check();

    const updateRequest = page.waitForRequest(
      (candidate) =>
        candidate.method() === "PATCH" &&
        candidate.url().endsWith(`/api/device-monitors/${monitor.id}`),
    );
    await page.getByRole("button", { name: "Save target" }).click();
    expect((await updateRequest).postDataJSON()).toMatchObject({
      type: "https",
      ignoreTlsErrors: true,
    });
    await expect(
      page
        .locator(
          `[data-testid="device-monitor-target"][data-monitor-id="${monitor.id}"]`,
        )
        .getByText("TLS verification off"),
    ).toBeVisible();

    await page.goto("/monitoring");
    const deviceCard = page.locator(
      `[data-testid="device-monitor-card"][data-device-id="${deviceId}"]`,
    );
    await expect(deviceCard.getByText("TLS verification off")).toBeVisible();
    await deviceCard
      .getByRole("checkbox", { name: `Select tls-monitor-${suffix}` })
      .check();

    const bulkPanel = page.getByTestId("bulk-monitoring-panel");
    await bulkPanel.getByRole("button").first().click();
    await bulkPanel.getByLabel("Type").selectOption("https");
    await bulkPanel.getByLabel("Port").fill("9443");
    await bulkPanel.getByLabel("Path").fill("/bulk-health");
    await bulkPanel
      .getByRole("checkbox", { name: /Ignore TLS certificate errors/ })
      .check();

    const createRequest = page.waitForRequest(
      (candidate) =>
        candidate.method() === "POST" &&
        candidate.url().endsWith("/api/device-monitors"),
    );
    await bulkPanel
      .getByRole("button", { name: "Add / enable target" })
      .click();
    expect((await createRequest).postDataJSON()).toMatchObject({
      deviceId,
      type: "https",
      port: 9443,
      path: "/bulk-health",
      ignoreTlsErrors: true,
    });
  } finally {
    if (deviceId) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
  }
});

test("legacy enabled none monitors stay effectively disabled", async ({
  page,
}) => {
  await authenticate(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.route("**/api/device-monitors", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const monitors = (await response.json()) as Array<Record<string, unknown>>;
    await route.fulfill({
      response,
      json: [
        ...monitors,
        {
          id: "legacy_none_enabled",
          deviceId: "d_ups",
          name: "Legacy documentation target",
          type: "none",
          target: null,
          enabled: true,
          sortOrder: 99,
          lastCheckAt: "2026-07-20T08:00:00.000Z",
          lastResult: "offline",
          lastMessage: "Historical documentation result.",
        },
      ],
    });
  });

  await page.goto("/devices/d_ups");
  await page.getByRole("tab", { name: "Monitoring" }).click();
  const legacyTarget = page.locator(
    '[data-testid="device-monitor-target"][data-monitor-id="legacy_none_enabled"]',
  );
  await expect(legacyTarget).toContainText("Disabled");
  await expect(legacyTarget).not.toContainText("Offline");
  await legacyTarget.click();
  const editor = page.getByTestId("device-monitor-editor");
  await expect(editor.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run now" })).toBeDisabled();

  await page.goto("/monitoring");
  const upsCard = page.locator(
    '[data-testid="device-monitor-card"][data-device-id="d_ups"]',
  );
  await expect(upsCard.getByText("Disabled", { exact: true })).toHaveCount(2);
  await expect(upsCard.getByText("offline", { exact: true })).toHaveCount(0);
  await expect(
    upsCard.getByRole("button", { name: "Check now" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Compact: Show compact monitor rows", exact: true }).click();
  const upsRow = page.locator(
    '[data-testid="device-monitor-row"][data-device-id="d_ups"]',
  );
  await expect(upsRow).toContainText("Legacy documentation target:Disabled");
  await expect(upsRow).not.toContainText("offline");
  await expect(upsRow.getByRole("button", { name: "Check" })).toBeDisabled();
});

test("explicit translation never rewrites user-provided hostnames", async ({
  page,
  request,
}) => {
  const create = await request.post("/api/devices", {
    headers: { authorization: `Bearer ${token}` },
    data: {
      labId: "lab_home",
      hostname: "Unknown",
      displayName: "Unknown",
      deviceType: "server",
      placement: "room",
      status: "unknown",
    },
  });
  expect(create.status()).toBe(201);
  await authenticate(page, "fr");
  await page.goto("/devices");
  await expect(
    page.getByRole("link", { name: "Unknown", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Inconnu", exact: true }),
  ).toHaveCount(0);
});

test("localized Admin controls stay contained and alert counts pluralize", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await authenticate(page, "fr");
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/");

  let alertCount = 1;
  await page.route("**/api/audit-log?**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("entityType") !== "Alert") {
      await route.continue();
      return;
    }
    const entries = Array.from({ length: alertCount }, (_, index) => ({
      id: `e2e-alert-${index}`,
      ts: new Date(Date.now() - index * 60_000).toISOString(),
      user: "system",
      action: "alert.test",
      entityType: "Alert",
      entityId: `alert-${index}`,
      summary: `Safe intercepted alert ${index + 1}`,
    }));
    await route.fulfill({ json: entries });
  });

  const localizedModes = [
    {
      language: "fr",
      lang: "fr-FR",
      direction: "ltr",
      role: "Éditeur",
      actions: [
        "Enregistrer",
        "Restaurer la sauvegarde",
        "Télécharger la sauvegarde JSON",
        "Envoyer le test",
        "Enregistrer les notifications",
      ],
      channel: "Alertes",
    },
    {
      language: "ar",
      lang: "ar",
      direction: "rtl",
      role: "محرر",
      actions: [
        "حفظ التغييرات",
        "استعادة النسخة الاحتياطية",
        "تنزيل نسخة JSON الاحتياطية",
        "إرسال الاختبار",
        "حفظ الإخطارات",
      ],
      channel: "التنبيهات",
    },
  ];

  for (const mode of localizedModes) {
    await page.evaluate((language) => {
      localStorage.setItem("rackpad.language", language);
    }, mode.language);
    await page.goto("/admin");
    await expect
      .poll(() => page.evaluate(() => document.documentElement.lang))
      .toBe(mode.lang);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dir))
      .toBe(mode.direction);
    await expect(page.getByText(mode.channel, { exact: true }).and(page.locator("span"))).toBeVisible();

    const rolePicker = page.getByTestId("admin-role-picker");
    await expect(rolePicker).toBeVisible();
    for (const button of await rolePicker.getByRole("button").all()) {
      const geometry = await button.evaluate((element) => ({
        horizontal: element.scrollWidth <= element.clientWidth + 1,
        vertical: element.scrollHeight <= element.clientHeight + 1,
      }));
      expect(geometry.horizontal).toBeTruthy();
      expect(geometry.vertical).toBeTruthy();
    }

    await rolePicker
      .getByRole("button", { name: mode.role, exact: true })
      .click();
    const assignmentSelects = page
      .locator("select")
      .filter({
        has: page.locator('option[value="none"]'),
      })
      .filter({
        has: page.locator('option[value="viewer"]'),
      });
    await expect(assignmentSelects).toHaveCount(2);
    for (const select of await assignmentSelects.all()) {
      expect(
        await select.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBeTruthy();
    }

    for (const name of mode.actions) {
      const action = page.getByRole("button", { name, exact: true }).first();
      await expect(action).toBeAttached();
      const geometry = await action.evaluate((element) => ({
        horizontal: element.scrollWidth <= element.clientWidth + 1,
        vertical: element.scrollHeight <= element.clientHeight + 1,
        flexShrink: getComputedStyle(element).flexShrink,
      }));
      expect(
        geometry.horizontal,
        `${name} overflowed horizontally`,
      ).toBeTruthy();
      expect(geometry.vertical, `${name} overflowed vertically`).toBeTruthy();
      expect(geometry.flexShrink, `${name} was allowed to shrink`).toBe("0");
    }

    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth + 1,
      ),
    ).toBeTruthy();
  }

  alertCount = 1;
  await page.evaluate(() => localStorage.setItem("rackpad.language", "fr"));
  await page.goto("/admin");
  await expect(page.getByText("1 entrée", { exact: true })).toBeVisible();
  alertCount = 2;
  await page.reload();
  await expect(page.getByText("2 entrées", { exact: true })).toBeVisible();
});

test("the GUI displays the package version", async ({ page }) => {
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByText(`v${packageJson.version}`, { exact: true }),
  ).toBeVisible();
});

test("non-English dictionaries load only after selection", async ({ page }) => {
  const localeRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/src/i18n/locales/")) {
      localeRequests.push(request.url());
    }
  });
  await authenticate(page);
  await page.goto("/");
  await expect(page.locator("h1").first()).toBeVisible();
  expect(localeRequests).toEqual([]);

  await page.evaluate(() => localStorage.setItem("rackpad.language", "fr"));
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang))
    .toBe("fr-FR");
  expect(
    localeRequests.some((url) => url.includes("/locales/fr.ts")),
  ).toBeTruthy();
});

test("failed locale loading falls back to bundled English", async ({
  page,
}) => {
  await page.route("**/src/i18n/locales/fr.ts*", (route) => route.abort());
  await authenticate(page, "fr");
  await page.goto("/");
  await expect(page.locator("h1").first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.lang))
    .toBe("en");
  expect(
    await page.evaluate(() => localStorage.getItem("rackpad.language")),
  ).toBe("en");
  const notice = page.getByRole("status").filter({
    hasText: "Language unavailable",
  });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Dismiss language error" }).click();
  await expect(notice).toBeHidden();
});

test("beta feedback relationships and JSON snapshot action are visible", async ({
  page,
}) => {
  await authenticate(page);
  await page.goto("/admin");
  await expect(
    page.getByRole("button", { name: "Download JSON backup", exact: true }),
  ).toHaveCount(1);

  await page.goto("/devices/d_vm_gitea");
  const hostedBy = page.getByTestId("device-host-relationship");
  await expect(hostedBy).toContainText("Hosted by");
  await expect(hostedBy.getByRole("link", { name: "pve-01" })).toHaveAttribute(
    "href",
    "/devices/d_srv_pve1",
  );
  await expect(
    page.getByText("Host device", { exact: true }).locator(".."),
  ).toContainText("pve-01");

  await page.route("**/api/devices", async (route) => {
    const response = await route.fetch();
    const devices = (await response.json()) as Array<{
      id: string;
      parentDeviceId?: string | null;
    }>;
    const staleDevices = devices.map((device) =>
      device.id === "d_vm_gitea"
        ? { ...device, parentDeviceId: "d_missing_host" }
        : device,
    );
    await route.fulfill({ response, json: staleDevices });
  });
  await page.reload();
  await expect(page.getByTestId("device-host-relationship")).toContainText(
    "Host unavailable",
  );
  await page.unroute("**/api/devices");

  await page.goto("/devices/d_srv_nas?tab=storage");
  const internalMember = page
    .locator("[data-pool-member-row]")
    .filter({ hasText: "DEMO-STORE-01" })
    .first();
  await expect(internalMember).toContainText("Internal");
  const attachedMember = page
    .locator("[data-pool-member-row]")
    .filter({ hasText: "DEMO-STORE-05" })
    .first();
  await expect(attachedMember).toContainText("External / attached");
  await expect(
    attachedMember.getByRole("link", { name: "shelf-storage-01" }),
  ).toHaveAttribute("href", "/devices/d_disk_shelf?tab=storage");
  const unassignedMember = page
    .locator("[data-pool-member-row]")
    .filter({ hasText: "DEMO-STORE-06" })
    .first();
  await expect(unassignedMember).toContainText("Unassigned");
  await expect(unassignedMember).toContainText("Missing");

  await page.goto("/devices/d_disk_shelf?tab=storage");
  const attachedPools = page.getByTestId("attached-storage-pools");
  await expect(attachedPools).toContainText("External / attached");
  await expect(
    attachedPools.getByRole("link", { name: "truenas-01", exact: true }),
  ).toHaveAttribute("href", "/devices/d_srv_nas?tab=storage");

  await page.goto("/devices/d_srv_nas");
  const source = page.getByTestId("device-overview-storage-source");
  await expect(source).toHaveText("Usable topology");
  await expect(source.locator("..")).toContainText("48000 GB");
});

test("documentation tree keeps backlinks, search, metadata and a reviewed Git preview", async ({ page, request }) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const createdIds: string[] = [];
  const add = async (title: string, content: string, folder: string) => {
    const result = await request.post("/api/documentation", { headers, data: { labId: "lab_home", title, content, folder } });
    expect(result.status()).toBe(201);
    const { id } = await result.json() as { id: string };
    createdIds.push(id);
    return id;
  };
  try {
    const target = await add("Core test switch", "Link label ABC987", "Lab/Devices");
    const referring = await add("Core test map", `[Switch](/documentation?pageId=${target})`, "Lab");
    await page.goto("/documentation?pageId=" + target);
    const tree = page.getByRole("navigation", { name: "Documentation" });
    const editor = page.getByTestId("documentation-editor");
    const search = page.getByPlaceholder("Search documentation...");
    await expect(tree.getByRole("button", { name: /Core test switch/ })).toBeVisible();
    await expect(editor.getByText("Backlinks", { exact: true })).toBeVisible();
    await editor.locator("summary").filter({ hasText: "Metadata" }).click();
    await editor.getByLabel("Folder", { exact: true }).fill("Lab/Network");
    await editor.getByLabel("Tags (comma-separated)").fill("core-test, edge-test");
    await editor.getByLabel("Type", { exact: true }).fill("manual");
    await editor.getByLabel("Position", { exact: true }).fill("9");
    await editor.getByLabel("Derived page").check();
    await expect(page.getByRole("button", { name: "Git sync" })).toBeDisabled();
    const saved = page.waitForResponse(response => response.request().method() === "PATCH" &&
      response.url().endsWith("/api/documentation/" + target));
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    expect((await saved).status()).toBe(200);
    await page.reload();
    await expect(tree.getByText("Network", { exact: true })).toBeVisible();
    await expect(tree.getByText("Derived page")).toBeVisible();
    for (const query of ["ABC987", "Core test switch", "edge-test", "Lab/Network"]) {
      await search.fill(query);
      await expect(tree.getByRole("button", { name: /Core test switch/ })).toBeVisible();
      await expect(tree.getByRole("button", { name: /Core test map/ })).toHaveCount(0);
    }
    await search.clear();
    await editor.getByRole("button", { name: "Core test map" }).click();
    await expect(page).toHaveURL(new RegExp("pageId=" + referring));
    await expect(page.getByTestId("documentation-preview").getByRole("link", { name: "Switch" }))
      .toHaveAttribute("href", "/documentation?pageId=" + target);

    let reviewed = false;
    await page.route("**/api/documentation/git/preview", async route => {
      const body = route.request().postDataJSON();
      expect(body).toMatchObject({ repository: "example/manuals", branch: "main", root: "docs", labId: "lab_home" });
      reviewed = body.mapping["network/switch.md"] === target;
      await route.fulfill({ json: {
        previewId: "fixture", source: { ...body, id: "source", treeSha: "a".repeat(40) },
        entries: [{ path: "network/switch.md", title: "Core test switch", action: reviewed ? "adopt" : "conflict",
          pageId: target, proposed: { content: "Incoming text" } }],
      } });
    });
    await page.route("**/api/documentation/git/apply", async route => {
      expect(route.request().postDataJSON()).toEqual({ labId: "lab_home", previewId: "fixture" });
      await route.fulfill({ json: { changed: 1 } });
    });
    await page.getByRole("button", { name: "Git sync" }).click();
    const dialog = page.getByRole("dialog", { name: "Git sync" });
    await dialog.getByLabel("GitHub repository").fill("example/manuals");
    await dialog.getByLabel("Path", { exact: true }).fill("docs");
    await dialog.getByRole("button", { name: "Preview sync" }).click();
    await dialog.locator("summary").filter({ hasText: "Conflict" }).click();
    await expect(dialog.getByText("Incoming text")).toBeVisible();
    const reviewA11y = await new AxeBuilder({ page }).include("dialog[open]").analyze();
    expect(reviewA11y.violations.filter(item => item.impact === "critical" || item.impact === "serious")).toEqual([]);
    await dialog.getByLabel("Link", { exact: true }).fill(target);
    await expect(dialog.getByRole("button", { name: "Apply preview" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Preview sync" }).click();
    await expect(dialog.locator("summary")).toContainText("Link");
    expect(reviewed).toBe(true);
    await dialog.getByRole("button", { name: "Apply preview" }).click();
    await expect(dialog.getByRole("status")).toContainText("Success");
    await dialog.getByRole("button", { name: "Close" }).click();
  } finally {
    for (const id of createdIds) await request.delete("/api/documentation/" + id, { headers });
  }
});

test("documentation images open safely with mouse and keyboard", async ({
  page,
}) => {
  await authenticate(page);
  await page.goto("/documentation?pageId=doc_home_runbook");
  const imageControl = page.getByRole("button", {
    name: "Open image CMP-01 rack front reference in a new tab",
    exact: true,
  });
  await expect(imageControl).toBeVisible();

  await imageControl.focus();
  const keyboardPopupPromise = page.waitForEvent("popup");
  await imageControl.press("Enter");
  const keyboardPopup = await keyboardPopupPromise;
  await expect.poll(() => keyboardPopup.url()).toMatch(/^blob:/);
  await keyboardPopup.close();

  const mousePopupPromise = page.waitForEvent("popup");
  await imageControl.click();
  const mousePopup = await mousePopupPromise;
  await expect.poll(() => mousePopup.url()).toMatch(/^blob:/);
  await mousePopup.close();
});

test("IPv6 review models dual-stack addresses, imports DNS and marks exceptions", async ({ page, request }) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const labId = "lab_home";
  const hostname = "v6-browser.example";
  const ipAddress = "2001:db8:abcd::42";
  const response = await request.post("/api/devices", { headers, data: { hostname,labId,deviceType:"server" } });
  expect(response.status()).toBe(201);
  const { id } = await response.json() as { id: string };
  let prefixId = "";
  try {
    await page.goto("/networks");
    await page.getByRole("link",{ name:"IPv6 · DHCP · DNS review" }).click();
    await page.getByRole("button",{ name:"New subnet" }).click();
    await page.getByLabel("Subnet name").fill("Browser IPv6");
    await page.getByLabel("CIDR",{ exact:true }).fill("2001:db8:abcd::1/64");
    const created = page.waitForResponse(res => res.url().endsWith("/api/ipam/ipv6/prefixes"));
    await page.getByRole("button",{ name:"Save",exact:true }).click();
    prefixId = ((await (await created).json()) as { id: string }).id;
    await expect(page.getByText("2001:db8:abcd::/64",{ exact:true })).toBeVisible();
    await page.getByRole("button",{ name:"Assign IP" }).click();
    await page.getByRole("combobox",{ name:"Device",exact:true }).selectOption(id);
    await page.getByLabel("IP address",{ exact:true }).fill(ipAddress);
    await page.getByRole("button",{ name:"Save",exact:true }).click();
    await expect(page.getByText("Global",{ exact:true })).toBeVisible();
    await page.locator("summary").filter({ hasText:"Import" }).click();
    await page.getByRole("textbox",{ name:/DHCP.*JSON/ }).fill(JSON.stringify({
      source:"fixture-zone",observedAt:new Date().toISOString(),
      records:[{ kind:"dns.record", value:{ type:"AAAA",name:"unexpected.example",value:ipAddress } }],
    }));
    await page.getByRole("button",{ name:"Import",exact:true }).click();
    const row = page.getByRole("row").filter({ hasText:"unexpected.example" });
    await expect(row).toContainText("Conflict");
    await expect(row).toContainText("manual:fixture-zone");
    await row.getByRole("button",{ name:"Mark expected" }).click();
    await row.getByLabel("Notes").fill("Planned rename");
    await row.getByRole("button",{ name:"Save" }).click();
    await expect(row).toContainText("Planned rename");
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.filter(item => item.impact === "critical" || item.impact === "serious")).toEqual([]);
    await page.reload();
    await page.getByRole("combobox",{ name:"Status" }).selectOption("expected");
    await row.getByRole("button",{ name:"Remove exception" }).click();
    await expect(row).toHaveCount(0);
    await page.goto("/devices/" + id + "?tab=network");
    await expect(page.getByText(ipAddress,{ exact:true })).toBeVisible();
    await page.getByRole("link",{ name:"IPv6 addresses" }).click();
    await expect(page.getByRole("combobox",{ name:"Device",exact:true })).toHaveValue(id);
  } finally {
    await request.delete("/api/devices/" + id,{ headers });
    if (prefixId) await request.delete("/api/ipam/ipv6/prefixes/" + prefixId + "?labId=" + labId,{ headers });
  }
});

test("networks can reuse VLAN numbers across named Layer 2 segments", async ({ page, request }) => {
  test.setTimeout(60_000);
  await authenticate(page);
  const setup = page.getByRole("region", { name: "Network setup" });
  await page.goto("/networks");
  const headerActions = page.getByRole("button", { name: "Actions", exact: true });
  const manager = page.getByRole("button", { name: "Network segments", exact: true });
  const segmentIds: string[] = [];
  let bareVlan: string | undefined;
  const networks: Array<{ vlan: { id: string }; subnet: { id: string } }> = [];
  const headers = { authorization: `Bearer ${token}` };
  try {
    await headerActions.click();
    await manager.click();
    await page.keyboard.press("Escape");
    for (const name of ["Browser segment west", "Browser segment east"]) {
      const created = page.waitForResponse((response) =>
        response.url().endsWith("/api/network-segments") && response.request().method() === "POST",
      );
      await page.getByLabel("Name", { exact: true }).first().fill(name);
      await page.getByRole("button", { name: "Add segment" }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      segmentIds.push(((await response.json()) as { id: string }).id);
      await expect(page.getByRole("listitem").getByText(name, { exact: true })).toBeVisible();
    }
    await headerActions.click();
    await manager.click();
    await page.keyboard.press("Escape");

    for (const [index, name] of ["Browser segment west", "Browser segment east"].entries()) {
      await headerActions.click();
      await page.getByRole("button", { name: "Add network", exact: true }).click();
      await page.keyboard.press("Escape");
      await setup.getByLabel("VLAN ID", { exact: true }).fill("3977");
      await setup.getByLabel("Name", { exact: true }).fill("Segmented access");
      await page.getByLabel("Subnet CIDR", { exact: true }).fill(`198.18.${index + 10}.0/24`);
      await setup.getByRole("combobox", { name: "Network segment", exact: true }).selectOption({ label: name });
      const created = page.waitForResponse((response) =>
        response.url().endsWith("/api/networks") && response.request().method() === "POST",
      );
      await page.getByRole("button", { name: "Create network", exact: true }).click();
      const response = await created;
      expect(response.status()).toBe(201);
      networks.push(await response.json());
      await expect(page.getByRole("row", { name: new RegExp(`3977.*${name}`) })).toBeVisible();
    }

    await page.reload();
    const filter = page.getByRole("combobox", { name: "Network segment", exact: true }).first();
    await filter.selectOption({ label: "Browser segment east" });
    await expect(page.getByRole("row", { name: /3977.*Browser segment east/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /3977.*Browser segment west/ })).toHaveCount(0);
    await filter.selectOption({ label: "Browser segment west" });
    await expect(page.getByRole("row", { name: /3977.*Browser segment/ })).toHaveCount(2);
    await page.getByRole("searchbox", { name: "Filter · Name", exact: true }).fill("west");
    await expect(page.getByRole("row", { name: /3977.*Browser segment/ })).toHaveCount(1);
    await page.getByRole("searchbox", { name: "Filter · Subnets", exact: true }).fill("198.18.11");
    await expect(page.getByRole("row", { name: /3977.*Browser segment/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filter", exact: true }).click();
    await page.getByRole("button", { name: "Clear filter · Browser segment west" }).click();
    await page.getByRole("button", { name: /^Search/ }).click();
    await page.getByPlaceholder("Search commands").fill("Browser segment west");
    await page.getByRole("button", { name: /VLAN 3977.*Browser segment west/ }).click();
    await expect(page).toHaveURL(new RegExp(`vlanId=${networks[0].vlan.id}`));
    await expect(filter).toHaveValue("all");
    await expect(page.getByRole("heading", { name: /198\.18\.10\.0\/24/ })).toBeVisible();
    await headerActions.click();
    await page.getByRole("button", { name: "Add network", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "VLAN only", exact: true }).click();
    await expect(page.getByLabel("Subnet CIDR", { exact: true })).toHaveCount(0);
    await setup.getByLabel("VLAN ID", { exact: true }).fill("3988");
    await setup.getByLabel("Name", { exact: true }).fill("Layer two only");
    const saved = page.waitForResponse(response => response.url().endsWith("/api/vlans") && response.request().method() === "POST");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    const result = await saved;
    expect(result.status()).toBe(201);
    bareVlan = (await result.json()).id;
    await expect(page.getByRole("row", { name: /3988.*Layer two only/ })).toContainText("Needs subnet");
  } finally {
    if (bareVlan) await request.delete(`/api/vlans/${bareVlan}`, { headers });
    for (const network of networks) {
      await request.delete(`/api/subnets/${network.subnet.id}`, { headers });
      await request.delete(`/api/vlans/${network.vlan.id}`, { headers });
    }
    for (const id of segmentIds) await request.delete(`/api/network-segments/${id}`, { headers });
  }
});

test("virtualization file import uses default VLANs and preserves named-segment links on reimport", async ({ page, request }) => {
  await authenticate(page);
  const labId = "lab_home";
  const headers = { authorization: `Bearer ${token}` };
  const hostname = "segments-import-guest";
  const host = "segments-import-host";
  const created = { vlans: [] as string[], segment: "" };
  type ImportedPort = { id: string; deviceId: string; vlanId: string; mode: string; allowedVlanIds?: string[]; mtu: number };
  async function findDevice(name: string) {
    const response = await request.get("/api/devices", { headers, params: { labId } });
    return ((await response.json()) as Array<{ id: string; hostname: string }>).find((device) => device.hostname === name);
  }
  async function importInventory(mtu: number) {
    await page.goto("/imports");
    await page.getByLabel("Choose import JSON").setInputFiles({
      name: "segments-hyperv-inventory.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({
        schema: "rackpad.hyperv.inventory.v1",
        provider: "hyperv",
        host: { computerName: host },
        vms: [{
          name: hostname, state: "Running",
          networkAdapters: [{ name: "Fixture NIC", mtu, vlan: { mode: "access", accessVlanId: 3978 } }],
        }],
      })),
    });
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("button", { name: "Import selected", exact: true }).click();
    await page.keyboard.press("Escape");
  }
  try {
    const segment = await request.post("/api/network-segments", { headers, data: { labId, name: "File import segment" } });
    expect(segment.status()).toBe(201);
    created.segment = ((await segment.json()) as { id: string }).id;
    for (const segmentId of [null, created.segment]) {
      const vlan = await request.post("/api/vlans", { headers, data: { labId, vlanId: 3978, name: "Access", segmentId } });
      expect(vlan.status()).toBe(201);
      created.vlans.push(((await vlan.json()) as { id: string }).id);
    }

    const firstPort = page.waitForResponse((response) =>
      response.url().endsWith("/api/ports") && response.request().method() === "POST",
    );
    await importInventory(1500);
    const response = await firstPort;
    expect(response.status()).toBe(201);
    const port = await response.json() as ImportedPort;
    expect(port.vlanId).toBe(created.vlans[0]);
    const pin = await request.patch(`/api/ports/${port.id}`, {
      headers,
      data: { mode: "trunk", vlanId: created.vlans[1], allowedVlanIds: created.vlans },
    });
    expect(pin.status()).toBe(200);

    const updatedPort = page.waitForResponse((entry) =>
      entry.url().endsWith(`/api/ports/${port.id}`) && entry.request().method() === "PATCH",
    );
    await importInventory(9000);
    const updated = await updatedPort;
    expect(updated.status()).toBe(200);
    expect(await updated.json()).toMatchObject({
      id: port.id, mode: "trunk", vlanId: created.vlans[1], allowedVlanIds: created.vlans, mtu: 9000,
    });
  } finally {
    for (const name of [hostname, host]) {
      const device = await findDevice(name);
      if (device) await request.delete(`/api/devices/${device.id}`, { headers });
    }
    for (const id of created.vlans) await request.delete(`/api/vlans/${id}`, { headers });
    if (created.segment) await request.delete(`/api/network-segments/${created.segment}`, { headers });
  }
});

test("documentation PDF uploads and downloads from a linked device", async ({ page, request }) => {
  await authenticate(page);
  const headers = { authorization: `Bearer ${token}` };
  const title = "PDF test device manual";
  const pdfName = "Hardware manual.pdf";
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const docResponse = await request.post("/api/documentation", {
    headers, data: { labId: "lab_home", title },
  });
  expect(docResponse.status()).toBe(201);
  const { id: pageId } = (await docResponse.json()) as { id: string };
  let deviceId: string | undefined;
  try {
    const deviceResponse = await request.post("/api/devices", {
      headers, data: { labId: "lab_home", hostname: "pdf-test-device", deviceType: "server" },
    });
    expect(deviceResponse.status()).toBe(201);
    deviceId = ((await deviceResponse.json()) as { id: string }).id;
    const linked = await request.post(`/api/documentation/${pageId}/device-links`, {
      headers, data: { deviceId },
    });
    expect(linked.status()).toBe(201);
    await page.goto(`/devices/${deviceId}`);
    const linkedManual = page.getByRole("link", { name: title });
    await expect(linkedManual).toBeVisible();
    await linkedManual.click();
    const section = page.getByRole("region", { name: "PDF attachments" });
    await expect(section.getByText("No PDF attachments.")).toBeVisible();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      section.getByRole("button", { name: "Attach PDF" }).click(),
    ]);
    await chooser.setFiles({ name: pdfName, mimeType: "application/pdf", buffer: pdf });
    await expect(section.getByText(pdfName, { exact: true })).toBeVisible();

    await page.reload();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      section.getByRole("button", { name: `Download ${pdfName}` }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(pdfName);
    expect(await readFile(await download.path() as string)).toEqual(pdf);
    page.once("dialog", (dialog) => dialog.accept());
    await section.getByRole("button", { name: `Delete ${pdfName}?` }).click();
    await expect(section.getByText("No PDF attachments.")).toBeVisible();
  } finally {
    await request.delete(`/api/documentation/${pageId}`, { headers });
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});

test("device overview storage follows topology precedence without rewriting manual storage", async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const headers = { Authorization: `Bearer ${token}` };
  const deviceIds: string[] = [];
  const driveIds: string[] = [];
  let poolId = "";

  try {
    const createDevice = async (
      hostname: string,
      storageGb: number,
      withSlots: boolean,
    ) => {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          hostname,
          deviceType: "storage",
          placement: "room",
          status: "unknown",
          storageGb,
          ...(withSlots ? { driveBayTemplateId: "storage-4x3-5" } : {}),
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      const device = (await response.json()) as { id: string };
      deviceIds.push(device.id);
      return device.id;
    };
    const createInstalledDrive = async (
      deviceId: string,
      serial: string,
      capacityGb: number,
    ) => {
      const slotsResponse = await request.get(
        `/api/storage/drive-slots?deviceId=${deviceId}`,
        { headers },
      );
      expect(slotsResponse.ok()).toBeTruthy();
      const slots = (await slotsResponse.json()) as Array<{ id: string }>;
      const driveResponse = await request.post("/api/storage/drives", {
        headers,
        data: {
          labId: "lab_home",
          serial,
          capacityGb,
          interface: "sas",
          formFactor: "3.5",
          slotId: slots[0].id,
        },
      });
      expect(driveResponse.status(), await driveResponse.text()).toBe(201);
      const drive = (await driveResponse.json()) as { id: string };
      driveIds.push(drive.id);
      return drive.id;
    };

    const usableDeviceId = await createDevice(
      `overview-usable-${suffix}`,
      111,
      true,
    );
    const rawDeviceId = await createDevice(`overview-raw-${suffix}`, 222, true);
    const manualDeviceId = await createDevice(
      `overview-manual-${suffix}`,
      333,
      false,
    );
    const usableDriveId = await createInstalledDrive(
      usableDeviceId,
      `OVERVIEW-USABLE-${suffix}`,
      600,
    );
    await createInstalledDrive(rawDeviceId, `OVERVIEW-RAW-${suffix}`, 700);
    const poolResponse = await request.post("/api/storage/pools", {
      headers,
      data: {
        deviceId: usableDeviceId,
        name: `overview-pool-${suffix}`,
        poolType: "mirror",
        usableCapacityGb: 450,
        status: "healthy",
        driveIds: [usableDriveId],
      },
    });
    expect(poolResponse.status(), await poolResponse.text()).toBe(201);
    poolId = ((await poolResponse.json()) as { id: string }).id;

    await authenticate(page);
    for (const [deviceId, source, capacity] of [
      [usableDeviceId, "Usable topology", "450 GB"],
      [rawDeviceId, "Raw topology", "700 GB"],
      [manualDeviceId, "Manual / imported", "333 GB"],
    ] as const) {
      await page.goto(`/devices/${deviceId}`);
      const sourceIndicator = page.getByTestId(
        "device-overview-storage-source",
      );
      await expect(sourceIndicator).toHaveText(source);
      await expect(sourceIndicator.locator("..")).toContainText(capacity);
    }

    for (const [deviceId, storedStorageGb] of [
      [usableDeviceId, 111],
      [rawDeviceId, 222],
      [manualDeviceId, 333],
    ] as const) {
      const response = await request.get(`/api/devices/${deviceId}`, {
        headers,
      });
      expect(response.ok()).toBeTruthy();
      expect(((await response.json()) as { storageGb: number }).storageGb).toBe(
        storedStorageGb,
      );
    }
  } finally {
    if (poolId)
      await request.delete(`/api/storage/pools/${poolId}`, { headers });
    for (const driveId of driveIds) {
      await request.delete(`/api/storage/drives/${driveId}`, { headers });
    }
    for (const deviceId of deviceIds) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
  }
});

test("unmanaged status is selectable, bulk editable, filterable, and reported", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const suffix = Date.now().toString(36);
  const headers = { Authorization: `Bearer ${token}` };
  const hostnames = [`unmanaged-manual-${suffix}`, `unmanaged-bulk-${suffix}`];
  const deviceIds: string[] = [];

  try {
    for (const hostname of hostnames) {
      const response = await request.post("/api/devices", {
        headers,
        data: {
          labId: "lab_home",
          hostname,
          deviceType: "server",
          placement: "room",
          status: "online",
        },
      });
      expect(response.status(), await response.text()).toBe(201);
      deviceIds.push(((await response.json()) as { id: string }).id);
    }

    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/devices");
    await page.getByRole("button", { name: "Add device", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Unmanaged", exact: true }),
    ).toBeVisible();
    await page.getByLabel("Close", { exact: true }).click();

    await page.goto(`/devices/${deviceIds[0]}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: "Unmanaged", exact: true }).click();
    const editResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(`/api/devices/${deviceIds[0]}`),
    );
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    const editResponse = await editResponsePromise;
    expect(editResponse.status(), await editResponse.text()).toBe(200);
    expect(((await editResponse.json()) as { status: string }).status).toBe(
      "unmanaged",
    );

    await page.goto("/devices");
    for (const hostname of hostnames) {
      await page.getByRole("checkbox", { name: `Select ${hostname}` }).check();
    }
    const bulkStatusField = page
      .locator("label")
      .filter({ hasText: "Status" })
      .last();
    await bulkStatusField.getByRole("checkbox").check();
    await bulkStatusField.getByRole("combobox").selectOption("unmanaged");
    const bulkResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/devices/bulk"),
    );
    await page
      .getByRole("button", { name: "Apply changes", exact: true })
      .click();
    const bulkResponse = await bulkResponsePromise;
    expect(bulkResponse.status(), await bulkResponse.text()).toBe(200);
    expect(
      (
        (await bulkResponse.json()) as {
          devices: Array<{ status: string }>;
        }
      ).devices.every((device) => device.status === "unmanaged"),
    ).toBeTruthy();

    const statusFilter = page.getByRole("combobox", {
      name: "Status",
      exact: true,
    });
    await statusFilter.selectOption("unmanaged");
    await expect(statusFilter).toHaveValue("unmanaged");
    await statusFilter.selectOption("offline");
    await expect(page.getByRole("button", { name: /Clear filter · Unmanaged/i })).toBeVisible();
    await page.getByRole("button", { name: /Clear filter · Offline/i }).click();
    await expect(statusFilter).toHaveValue("unmanaged");
    for (const hostname of hostnames) {
      await expect(page.getByText(hostname, { exact: true })).toBeVisible();
    }

    await page.goto("/reports");
    await expect(page.getByText("Unmanaged", { exact: true })).toBeVisible();
  } finally {
    for (const deviceId of deviceIds) {
      await request.delete(`/api/devices/${deviceId}`, { headers });
    }
  }
});

test("patch-panel hardware templates author, apply, and render both faces", async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const templateId = `e2e-patch-panel-${suffix}`;
  const hostname = `patch-panel-${suffix}`;
  const headers = { Authorization: `Bearer ${token}` };
  let deviceId = "";

  try {
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/admin/device-types");
    await page
      .getByTestId("device-type-section-built-in")
      .getByRole("button")
      .filter({ hasText: "patch_panel" })
      .click();

    const builder = page.getByTestId("hardware-template-builder");
    await builder
      .getByTestId("hardware-template-starter")
      .selectOption("patch-panel");
    const frontPreview = builder.getByTestId("hardware-template-preview-front");
    const rearPreview = builder.getByTestId("hardware-template-preview-rear");
    await expect(frontPreview.locator('g[role="button"]')).toHaveCount(24);
    await expect(rearPreview.locator('g[role="button"]')).toHaveCount(24);
    const blocks = builder.getByTestId("template-port-block-editor");
    await expect(
      blocks.getByRole("button", {
        name: "Add",
        exact: true }),
    ).toBeVisible();

    for (const face of ["front", "rear", "front", "rear"]) {
      await blocks
        .getByTestId("template-port-blocks")
        .selectOption(`${face}:ports:${face}`);
      await blocks
        .getByRole("spinbutton", { name: "Ports", exact: true })
        .fill("24");
      await blocks
        .getByRole("spinbutton", { name: "Columns", exact: true })
        .fill("24");
      await blocks
        .getByRole("spinbutton", { name: "Rows", exact: true })
        .fill("1");
      await blocks.getByRole("button", { name: "Update", exact: true })
        .click();
      await expect(frontPreview.locator('g[role="button"]')).toHaveCount(24);
      await expect(rearPreview.locator('g[role="button"]')).toHaveCount(24);
    }

    await builder
      .getByRole("textbox", { name: "ID", exact: true })
      .first()
      .fill(templateId);
    await builder
      .getByRole("textbox", { name: "Template name", exact: true })
      .fill(`E2E patch panel ${suffix}`);
    const saveTemplateResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/hardware-templates"),
    );
    await builder
      .getByRole("button", { name: "Save template", exact: true })
      .click();
    expect((await saveTemplateResponse).status()).toBe(201);
    await expect(
      builder.getByRole("combobox", { name: "Templates", exact: true }),
    ).toHaveValue(templateId);

    const deviceResponse = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname,
        deviceType: "patch_panel",
        status: "online",
        placement: "room",
        portTemplateId: "patch-panel-24",
      },
    });
    expect(deviceResponse.status(), await deviceResponse.text()).toBe(201);
    deviceId = ((await deviceResponse.json()) as { id: string }).id;

    await page.goto(`/devices/${deviceId}?tab=physical`);
    const templateSelect = page.getByRole("combobox", {
      name: "Templates",
      exact: true,
    });
    await expect(templateSelect).toContainText(`E2E patch panel ${suffix}`);
    await templateSelect.selectOption(templateId);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    const frontFace = page.getByRole("img", {
      name: "Front port layout",
      exact: true,
    });
    const rearFace = page.getByRole("img", {
      name: "Rear port layout",
      exact: true,
    });
    await expect(frontFace.locator("g[aria-label]")).toHaveCount(24);
    await expect(rearFace.locator("g[aria-label]")).toHaveCount(24);
    await page.getByRole("button", { name: "Apply", exact: true }).click();

    await expect
      .poll(async () => {
        const response = await request.get(
          `/api/physical-layouts/${deviceId}`,
          { headers },
        );
        if (!response.ok()) return null;
        const layout = (await response.json()) as {
          status: string;
          sourceTemplateId: string;
          bindings: Array<{ portId: string; slotId: string }>;
          unmappedPortIds: string[];
        };
        return {
          status: layout.status,
          sourceTemplateId: layout.sourceTemplateId,
          bindings: layout.bindings.length,
          unmapped: layout.unmappedPortIds.length,
        };
      })
      .toEqual({
        status: "accurate",
        sourceTemplateId: templateId,
        bindings: 48,
        unmapped: 0,
      });
  } finally {
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
    await request.delete(`/api/hardware-templates/${templateId}`, { headers });
  }
});

test("Device Types workspace supports CRUD, usage, and admin-only access", async ({
  browser,
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const typeId = `e2e_device_type_${suffix}`;
  const username = `device-type-viewer-${suffix}`;
  const headers = { Authorization: `Bearer ${token}` };
  let viewerId = "";
  let deviceId = "";
  let hardwareTemplateId = "";
  let viewerContext: Awaited<ReturnType<typeof browser.newContext>> | null =
    null;

  try {
    await authenticate(page);
    await page.setViewportSize({ width: 720, height: 900 });
    await page.goto("/admin/device-types");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Device types",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByTestId("device-type-section-built-in"),
    ).toBeVisible();
    await expect(page.getByTestId("device-type-section-custom")).toBeVisible();
    const deviceTypeEditor = page.getByTestId("device-type-editor");
    await deviceTypeEditor
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(`E2E appliance ${suffix}`);
    await deviceTypeEditor
      .getByRole("textbox", { name: "ID", exact: true })
      .fill(typeId);
    await deviceTypeEditor
      .getByRole("combobox", { name: "Parent", exact: true })
      .selectOption("server");
    await expect(
      page.getByTestId("device-type-inheritance-summary"),
    ).toContainText(
      "Inherits parent behavior for placement, ports and templates, Compute, WiFi, Storage, and imports.",
    );
    await deviceTypeEditor
      .getByRole("button", { name: "Create", exact: true })
      .click();
    await expect(page.getByTestId("device-type-usage")).toContainText(
      "Devices",
    );
    await expect(page.getByTestId("device-type-usage")).toContainText(
      "Port templates",
    );
    await expect(
      deviceTypeEditor.getByRole("textbox", { name: "ID", exact: true }),
    ).toBeDisabled();

    const updatedLabel = `E2E managed appliance ${suffix}`;
    await deviceTypeEditor
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(updatedLabel);
    await deviceTypeEditor
      .getByRole("button", { name: "Save changes", exact: true })
      .click();
    await expect(
      page.getByText(updatedLabel, { exact: true }).first(),
    ).toBeVisible();

    const deviceResponse = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname: `device-type-usage-${suffix}`,
        deviceType: typeId,
        status: "unknown",
        placement: "room",
      },
    });
    expect(deviceResponse.status(), await deviceResponse.text()).toBe(201);
    deviceId = ((await deviceResponse.json()) as { id: string }).id;
    hardwareTemplateId = `e2e-server-template-${suffix}`;
    const face = {
      schemaVersion: 1,
      width: 1000,
      height: 300,
      elements: [
        {
          kind: "panel",
          id: "server-panel",
          x: 20,
          y: 20,
          width: 960,
          height: 260,
          tone: "mid",
        },
      ],
    };
    const templateResponse = await request.post("/api/hardware-templates", {
      headers,
      data: {
        schemaVersion: 1,
        id: hardwareTemplateId,
        name: `Inherited server template ${suffix}`,
        description: "E2E parent template for a custom server child.",
        category: "server",
        deviceTypes: ["server"],
        mountDefaults: { kind: "direct", heightU: 1, columnSpan: 12 },
        front: face,
        rear: face,
        portSlots: [],
        moduleSlots: [],
        modules: [],
        portBlueprints: [],
        driveBayBlueprints: [],
      },
    });
    expect(templateResponse.status(), await templateResponse.text()).toBe(201);

    await page.goto(`/devices/${deviceId}?tab=physical`);
    const templateSelect = page.getByRole("combobox", { name: "Templates" });
    await expect(templateSelect).toContainText(
      `Inherited server template ${suffix}`,
    );
    await templateSelect.selectOption(hardwareTemplateId);
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect
      .poll(async () => {
        const response = await request.get(
          `/api/physical-layouts/${deviceId}`,
          {
            headers,
          },
        );
        if (!response.ok()) return null;
        return ((await response.json()) as { sourceTemplateId?: string })
          .sourceTemplateId;
      })
      .toBe(hardwareTemplateId);

    await page.goto("/admin/device-types");
    await page.getByText(updatedLabel, { exact: true }).first().click();
    await expect(page.getByTestId("device-type-deletion-reason")).toContainText(
      "Devices 1",
    );
    await expect(
      deviceTypeEditor.getByRole("button", { name: "Delete", exact: true }),
    ).toBeDisabled();

    const viewerResponse = await request.post("/api/users", {
      headers,
      data: {
        username,
        displayName: "Device Type Viewer",
        password: "device-type-viewer-password",
        role: "viewer",
      },
    });
    expect(viewerResponse.status()).toBe(201);
    viewerId = ((await viewerResponse.json()) as { id: string }).id;
    const viewerLogin = await request.post("/api/auth/login", {
      data: { username, password: "device-type-viewer-password" },
    });
    expect(viewerLogin.ok()).toBeTruthy();
    const viewerToken = ((await viewerLogin.json()) as { token: string }).token;
    const generalTypes = await request.get("/api/device-types", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(generalTypes.status()).toBe(200);
    const usage = await request.get("/api/device-types/usage", {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(usage.status()).toBe(403);

    viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
    }, viewerToken);
    await viewerPage.goto("http://127.0.0.1:5173/admin/device-types");
    await expect(
      viewerPage.getByRole("heading", {
        name: "Administrator access required",
        exact: true,
      }),
    ).toBeVisible();

    await request.delete(`/api/devices/${deviceId}`, { headers });
    deviceId = "";
    await page.reload();
    await page.getByText(updatedLabel, { exact: true }).first().click();

    page.once("dialog", (dialog) => dialog.accept());
    await deviceTypeEditor
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(page.getByText(updatedLabel, { exact: true })).toHaveCount(0);
  } finally {
    await viewerContext?.close();
    if (viewerId) await request.delete(`/api/users/${viewerId}`, { headers });
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
    if (hardwareTemplateId) {
      await request.delete(`/api/hardware-templates/${hardwareTemplateId}`, {
        headers,
      });
    }
    await request.delete(`/api/device-types/${typeId}`, { headers });
  }
});

test("integration previews expose safe modes, UTC schedules, and viewer read-only state", async ({
  browser,
  baseURL,
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const headers = { Authorization: `Bearer ${token}` };
  const connectionResponse = await request.post(
    "/api/integrations/connections",
    {
      headers,
      data: {
        labId: "lab_home",
        provider: "opnsense",
        name: `E2E firewall ${suffix}`,
        baseUrl: "https://8.8.8.8",
        authKind: "key-secret",
        authId: "e2e-key",
        authSecret: "e2e-secret",
      },
    },
  );
  expect(connectionResponse.status(), await connectionResponse.text()).toBe(
    201,
  );
  const connection = (await connectionResponse.json()) as {
    id: string;
    name: string;
  } & Record<string, unknown>;
  let scheduleId = "";
  let viewerId = "";
  let deviceApplyCount = 0;
  const submittedDeviceSelections: string[][] = [];
  let viewerContext: Awaited<ReturnType<typeof browser.newContext>> | null =
    null;

  try {
    const scheduleResponse = await request.post("/api/integrations/schedules", {
      headers,
      data: {
        connectionId: connection.id,
        name: `Nightly safe sync ${suffix}`,
        enabled: true,
        mode: "skip",
        cron: "0 2 * * *",
        labIds: ["lab_home"],
      },
    });
    expect(scheduleResponse.status(), await scheduleResponse.text()).toBe(201);
    scheduleId = ((await scheduleResponse.json()) as { id: string }).id;

    await authenticate(page);
    await page.route(
      `**/api/integrations/connections/${connection.id}/inventory`,
      async (route) => {
        await route.fulfill({
          json: {
            connection,
            mode: "merge",
            networkPreviewToken: "e2e-network-preview-token",
            networkPreviewExpiresAt: new Date(
              Date.now() + 60_000,
            ).toISOString(),
            deviceSnapshotToken: "e2e-device-snapshot-token",
            deviceSnapshotExpiresAt: new Date(
              Date.now() + 60_000,
            ).toISOString(),
            preview: {
              profileId: "integration:opnsense",
              deviceId: connection.id,
              labId: "lab_home",
              target: "E2E firewall",
              collectedAt: new Date().toISOString(),
              policy: "merge",
              vlans: [
                {
                  action: "create",
                  vlanNumber: 321,
                  name: "E2E preview VLAN",
                },
              ],
              subnets: [],
              dhcp: {
                supported: true,
                message: "",
                scopes: [],
                conflicts: [],
              },
              summary: {
                vlanCreates: 1,
                vlanUpdates: 0,
                vlanDeletes: 0,
                subnetCreates: 0,
                subnetUpdates: 0,
                subnetDeletes: 0,
                dhcpCreates: 0,
                dhcpConflicts: 0,
              },
              warnings: [],
            },
            devices: [
              {
                name: "e2e-firewall",
                kind: "firewall",
                model: "OPNsense",
                macAddress: "02:00:00:00:03:21",
                ipAddress: "10.0.10.254",
                status: "online",
                detail: null,
              },
            ],
            deviceSync: {
              labId: "lab_home",
              devices: [
                {
                  providerRecordId: "device:e2e-host",
                  action: "create",
                  name: "e2e-host",
                  deviceType: "server",
                  parentName: null,
                  model: "Proxmox host",
                  macAddress: "02:00:00:00:03:22",
                  ipAddress: "10.0.10.22",
                  portCount: 0,
                  reason: null,
                  proposedUpdates: [],
                },
                {
                  providerRecordId: "device:e2e-guest",
                  action: "create",
                  name: "e2e-guest",
                  deviceType: "vm",
                  parentName: "e2e-host",
                  model: "Virtual machine",
                  macAddress: "02:00:00:00:03:23",
                  ipAddress: "10.0.10.23",
                  portCount: 1,
                  reason: null,
                  proposedUpdates: [],
                },
                {
                  providerRecordId: "device:e2e-conflict",
                  action: "conflict",
                  name: "e2e-ambiguous",
                  deviceType: "switch",
                  parentName: null,
                  model: null,
                  macAddress: null,
                  ipAddress: null,
                  portCount: 0,
                  reason:
                    "Multiple controller records named e2e-ambiguous cannot be distinguished without a MAC address.",
                  proposedUpdates: [],
                },
              ],
              ssids: [],
              virtualSwitches: [
                {
                  providerRecordId: "virtual-switch:e2e-vmbr0",
                  action: "create",
                  name: "e2e-vmbr0",
                  hostName: "e2e-host",
                  reason: null,
                },
              ],
              controllerName: null,
            },
            importableDevices: [
              {
                providerRecordId: "device:e2e-host",
                metadata: { cpuCores: 16, memoryGb: 64, proxmoxVersion: "8.2.4" },
              },
              {
                providerRecordId: "device:e2e-guest",
                metadata: { cpuCores: 4, memoryGb: 8, storageGb: 32, guestOsName: "l26", notes: "Fixture guest notes" },
              },
            ],
            virtualSwitches: [],
            wifi: null,
            warnings: [],
          },
        });
      },
    );
    await page.route(
      `**/api/integrations/connections/${connection.id}/apply-devices`,
      async (route) => {
        const body = route.request().postDataJSON() as {
          selectedProviderRecordIds: string[];
        };
        submittedDeviceSelections.push(body.selectedProviderRecordIds);
        deviceApplyCount += 1;
        const skipped =
          deviceApplyCount === 1
            ? []
            : deviceApplyCount === 2
              ? ["e2e-guest: parent host changed after preview."]
              : deviceApplyCount === 3
                ? ["e2e-host: controller identity became ambiguous."]
                : ["Skipped management IP 192.0.2.12 for e2e-host because it is already documented in subnet 192.0.2.0/24."];
        const created = deviceApplyCount === 3 ? 0 : 1;
        await route.fulfill({
          json: {
            createdDeviceIds: created
              ? [`device-created-${deviceApplyCount}`]
              : [],
            createdPortCount: created,
            createdSsidIds: [],
            createdVirtualSwitchIds: [],
            createdIpAssignmentIds: [],
            linkedAccessPoints: 0,
            skipped,
          },
        });
      },
    );
    await page.goto("/imports");
    await page.getByRole("tab", { name: "Integrations", exact: true }).click();
    await expect(
      page.getByText(connection.name, { exact: true }),
    ).toBeVisible();
    const connectionPanel = page
      .getByText(connection.name, { exact: true })
      .locator(
        "xpath=ancestor::div[.//button[normalize-space()='Pull inventory']][1]",
      );
    const pullInventory = connectionPanel.getByRole("button", {
      name: "Pull inventory",
      exact: true,
    });
    await pullInventory.click();
    await expect(
      page.getByText("Inventory preview", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("E2E preview VLAN", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Apply networks", exact: true }),
    ).toBeEnabled();
    await expect(page.locator('option[value="mirror"]')).toHaveCount(0);
    await page.getByLabel("Close", { exact: true }).click();

    const openImportPreview = async () => {
      await pullInventory.click();
      await page.getByRole("tab", { name: /^Import \(4\)$/ }).click();
    };

    await openImportPreview();
    await expect(page.getByText(/CPU cores: 16.*Memory \(GB\): 64.*Proxmox version: 8\.2\.4/)).toBeVisible();
    await expect(page.getByText(/CPU cores: 4.*Storage \(GB\): 32.*Guest OS: l26/)).toBeVisible();
    await expect(page.getByText("Fixture guest notes", { exact: true })).toBeVisible();
    const hostSelection = page.getByLabel("Select e2e-host", { exact: true });
    const guestSelection = page.getByLabel("Select e2e-guest", { exact: true });
    const switchSelection = page.getByLabel("Select e2e-vmbr0", {
      exact: true,
    });
    await expect(
      page.getByLabel("Select e2e-ambiguous", { exact: true }),
    ).toBeDisabled();
    await hostSelection.uncheck();
    await expect(guestSelection).not.toBeChecked();
    await expect(switchSelection).not.toBeChecked();
    await guestSelection.check();
    await expect(hostSelection).toBeChecked();
    await switchSelection.check();
    await page.getByRole("button", { name: "Import devices" }).click();
    await expect(page.getByText(/^Imported 1 device/)).toBeVisible();
    expect(submittedDeviceSelections[0].sort()).toEqual(
      [
        "device:e2e-guest",
        "device:e2e-host",
        "virtual-switch:e2e-vmbr0",
      ].sort(),
    );

    await openImportPreview();
    await page.getByRole("button", { name: "Import devices" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: /e2e-guest: parent host changed/ })
        .getByText("Skipped", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(/e2e-guest: parent host changed/),
    ).toBeVisible();
    await expect(page.getByText(/^Imported 1 device/)).toBeVisible();

    await openImportPreview();
    await page.getByRole("button", { name: "Import devices" }).click();
    await expect(page.getByText(/e2e-host: controller identity/)).toBeVisible();
    await expect(page.getByText(/^Imported \d+ device/)).toHaveCount(0);

    await openImportPreview();
    await page.getByRole("button", { name: "Import devices" }).click();
    await expect(page.getByText(/^Imported 1 device/)).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: /Skipped management IP.*already documented/ }))
      .toBeVisible();

    await connectionPanel
      .getByRole("button", { name: /Auto-sync \(1\)/, exact: true })
      .click();
    await expect(
      page.getByText("When to sync (UTC)", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(`Nightly safe sync ${suffix}`, { exact: true }),
    ).toBeVisible();
    await expect(page.locator('option[value="merge"]')).not.toHaveCount(0);
    await expect(page.locator('option[value="skip"]')).not.toHaveCount(0);
    await expect(page.locator('option[value="mirror"]')).toHaveCount(0);

    const viewerResponse = await request.post("/api/users", {
      headers,
      data: {
        username: `integration-viewer-${suffix}`,
        displayName: "Integration Viewer",
        password: "integration-viewer-password",
        role: "viewer",
      },
    });
    expect(viewerResponse.status()).toBe(201);
    viewerId = ((await viewerResponse.json()) as { id: string }).id;
    const viewerLogin = await request.post("/api/auth/login", {
      data: {
        username: `integration-viewer-${suffix}`,
        password: "integration-viewer-password",
      },
    });
    expect(viewerLogin.ok()).toBeTruthy();
    const viewerToken = ((await viewerLogin.json()) as { token: string }).token;
    viewerContext = await browser.newContext();
    const viewerPage = await viewerContext.newPage();
    await viewerPage.addInitScript((authToken) => {
      localStorage.setItem("rackpad.auth.token", authToken);
    }, viewerToken);
    await viewerPage.goto(new URL("/imports", baseURL).toString());
    await viewerPage
      .getByRole("tab", { name: "Integrations", exact: true })
      .click();
    const viewerConnectionPanel = viewerPage
      .getByText(connection.name, { exact: true })
      .locator(
        "xpath=ancestor::div[.//button[normalize-space()='Pull inventory']][1]",
      );
    await expect(
      viewerConnectionPanel.getByRole("button", {
        name: "Pull inventory",
        exact: true,
      }),
    ).toBeDisabled();
    await expect(
      viewerConnectionPanel.getByRole("button", {
        name: "Edit",
        exact: true,
      }),
    ).toBeDisabled();
  } finally {
    await viewerContext?.close();
    if (viewerId) await request.delete(`/api/users/${viewerId}`, { headers });
    if (scheduleId) {
      await request.delete(`/api/integrations/schedules/${scheduleId}`, {
        headers,
      });
    }
    await request.delete(`/api/integrations/connections/${connection.id}`, {
      headers,
    });
  }
});

test("stack members support editing, keyboard ordering, assignment and shared rack geometry", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  // Fit the full workspace so screenshots do not resize the viewport between captures.
  await page.setViewportSize({ width: 1280, height: 1800 });
  const headers = { Authorization: `Bearer ${token}` };
  const roomResponse = await request.post("/api/rooms", {
    headers,
    data: { labId: "lab_home", name: "Stack acceptance room" },
  });
  expect(roomResponse.status()).toBe(201);
  const roomId = ((await roomResponse.json()) as { id: string }).id;
  const rackResponse = await request.post("/api/racks", {
    headers,
    data: {
      labId: "lab_home",
      roomId,
      name: "Stack acceptance rack",
      totalU: 12,
    },
  });
  expect(rackResponse.status()).toBe(201);
  const rackId = ((await rackResponse.json()) as { id: string }).id;
  const created = await request.post("/api/devices", {
    headers,
    data: {
      labId: "lab_home",
      hostname: "acceptance-switch-stack",
      deviceType: "switch_stack",
      placement: "rack",
      roomId,
      rackId,
      startU: 1,
      heightU: 1,
    },
  });
  expect(created.status()).toBe(201);
  const stack = (await created.json()) as { id: string };
  try {
    const port = await request.post("/api/ports", {
      headers,
      data: { deviceId: stack.id, name: "1/1", kind: "rj45" },
    });
    expect(port.status()).toBe(201);
    const portId = ((await port.json()) as { id: string }).id;
    await authenticate(page);
    await page.goto(`/devices/${stack.id}?tab=stack-members`);
    const workspace = page.getByRole("region", {
      name: "Stack Members",
      exact: true,
    });
    await expect(workspace).toBeVisible();
    for (const [name, height] of [
      ["Core A", "2"],
      ["Core B", "1"],
    ]) {
      await workspace
        .getByRole("button", { name: "Add member", exact: true })
        .click();
      const form = workspace.getByRole("form", { name: "Edit stack member" });
      await form.getByRole("textbox", { name: "Name", exact: true }).fill(name);
      await form
        .getByLabel("Manufacturer", {exact: true})
        .fill("Synthetic");
      await form
        .getByLabel("Model", {exact: true})
        .fill("Acceptance switch");
      await form
        .getByRole("textbox", { name: "Serial number", exact: true })
        .fill(`TEST-${name}`);
      await form
        .getByRole("spinbutton", { name: "Height (U)", exact: true })
        .fill(height);
      if (name === "Core A") {
        await form
          .getByRole("button", { name: "Add MAC address", exact: true })
          .click();
        await form
          .getByRole("textbox", { name: "Label", exact: true })
          .fill("Base");
        await form
          .getByRole("textbox", { name: "MAC address", exact: true })
          .fill("AABB.CCDD.0011");
      }
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await expect(form).toHaveCount(0);
    }
    await expect(workspace.getByTestId("stack-member")).toHaveCount(2);
    await expect(workspace).toContainText("aa:bb:cc:dd:00:11");
    const up = workspace.getByRole("button", {
      name: "Move up: Core B",
      exact: true,
    });
    await up.focus();
    await page.keyboard.press("Enter");
    await expect(workspace.getByTestId("stack-member").first()).toContainText(
      "Core B",
    );
    const assignment = workspace.getByRole("combobox", {
      name: "Stack member: 1/1",
      exact: true,
    });
    await assignment.selectOption({ label: "Core A" });
    await expect
      .poll(
        async () =>
          (
            (await (
              await request.get(`/api/ports/${portId}`, { headers })
            ).json()) as { stackMemberId?: string }
          ).stackMemberId,
      )
      .toBeTruthy();
    await expect(
      workspace
        .getByTestId("stack-member")
        .filter({ hasText: "Core A" })
        .getByRole("button", { name: "Delete", exact: true }),
    ).toBeDisabled();
    await workspace
      .getByRole("combobox", { name: "Member filter" })
      .selectOption("");
    await expect(assignment).toHaveCount(0);
    await workspace
      .getByRole("combobox", { name: "Member filter" })
      .selectOption("all");
    const layout = (await (
      await request.get(`/api/physical-layouts/${stack.id}`, { headers })
    ).json()) as {
      bindings: Array<{ portId: string; slotId: string }>;
      snapshot: { portSlots: Array<{ id: string; x: number; y: number }> };
      unmappedPortIds: string[];
    };
    expect(layout.unmappedPortIds).toEqual([]);
    expect(layout.bindings).toContainEqual({
      portId,
      slotId: `slot:${portId}`,
    });
    expect(
      layout.snapshot.portSlots.some((slot) => slot.id === `slot:${portId}`),
    ).toBe(true);
    await expect(assignment).toBeEnabled();
    const memberFilter = workspace.getByRole("combobox", { name: "Member filter" });
    await memberFilter.focus();
    await expect(memberFilter).toBeFocused();
    await workspace.scrollIntoViewIfNeeded();
    // Let the save controls finish transitioning and commit their final frame.
    await workspace.evaluate(async (element) => {
      await document.fonts.ready;
      await Promise.all(
        element
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished),
      );
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    await expect(workspace).toBeInViewport({ ratio: 1 });
    // Focus is on a select, so no caret can blink. Preserve caret styles to avoid
    // screenshot() repainting every input and the translucent rounded card borders.
    const firstCapture = await workspace.screenshot({
      path: testInfo.outputPath("stack-members.png"),
      animations: "disabled",
      caret: "initial",
    });
    const secondCapture = await workspace.screenshot({
      path: testInfo.outputPath("stack-members-repeat.png"),
      animations: "disabled",
      caret: "initial",
    });
    expect(firstCapture.equals(secondCapture)).toBe(true);
    const axe = await new AxeBuilder({ page })
      .include('section[aria-label="Stack Members"]')
      .analyze();
    expect(
      axe.violations.filter(
        (row) => row.impact === "critical" || row.impact === "serious",
      ),
    ).toEqual([]);
    await page.goto("/racks");
    await page
      .getByRole("button", { name: "Studio Beta", exact: true })
      .click();
    await page
      .getByRole("button", { name: /Stack acceptance room 1R/ })
      .click();
    await page.getByRole("button", { name: "Cables", exact: true }).click();
    const rackFace = page
      .getByTestId("rack-studio-device")
      .and(page.getByRole("group", {
        name: "acceptance-switch-stack",
        exact: true,
      }))
      .first();
    await expect(rackFace).toContainText("Core B");
    await expect(rackFace).toContainText("Core A");
    const memberLabel = await rackFace
      .getByText("Core B · unknown", { exact: true })
      .boundingBox();
    const hostnameLabel = await rackFace
      .getByTestId("device-name")
      .boundingBox();
    expect(memberLabel).not.toBeNull();
    expect(hostnameLabel).not.toBeNull();
    expect(memberLabel!.x + memberLabel!.width).toBeLessThanOrEqual(
      hostnameLabel!.x,
    );
    const portTarget = rackFace.locator(
      `[data-cabling-selection-id="port:${portId}"]`,
    );
    await expect(portTarget).toBeVisible();
    const slot = layout.snapshot.portSlots.find(
      (row) => row.id === `slot:${portId}`,
    )!;
    // The invisible hit area is deliberately larger than the saved connector.
    const connector = portTarget.locator('rect:not([fill="transparent"])').first();
    await expect(connector).toHaveAttribute(
      "x",
      String(slot.x),
    );
    await expect(connector).toHaveAttribute(
      "y",
      String(slot.y),
    );
    await portTarget.click();
    await expect(connector).toHaveAttribute(
      "stroke-width",
      "5",
    );
    await rackFace.screenshot({
      path: testInfo.outputPath("stack-rack.png"),
      animations: "disabled",
    });
    await page.goto(`/devices/${stack.id}?tab=stack-members`);
    await assignment.selectOption("");
    await expect(
      workspace
        .getByTestId("stack-member")
        .filter({ hasText: "Core A" })
        .getByRole("button", { name: "Delete", exact: true }),
    ).toBeEnabled();
    await workspace
      .getByTestId("stack-member")
      .filter({ hasText: "Core A" })
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect(workspace.getByTestId("stack-member")).toHaveCount(1);
  } finally {
    await request.delete(`/api/devices/${stack.id}`, { headers });
    await request.delete(`/api/racks/${rackId}`, { headers });
    await request.delete(`/api/rooms/${roomId}`, { headers });
  }
});

test("Rack Studio guides follow brush passages and compact rear racks stay readable", async ({ page, request }, testInfo) => {
  test.setTimeout(180_000);
  const headers = { Authorization: `Bearer ${token}` };
  const fixture = rackShelfCableFixture();
  const suffix = Date.now().toString(36);
  const post = async <T>(url: string, data: unknown): Promise<T> => {
    const response = await request.post(url, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return await response.json() as T;
  };
  const room = await post<{id:string}>("/api/rooms", { labId: "lab_home", name: `Rear routing ${suffix}` });
  const destination = await post<{id:string}>("/api/rooms", { labId: "lab_home", name: `Guide destination ${suffix}` });
  const rack = await post<{id:string}>("/api/racks", { labId: "lab_home", roomId: room.id, name: "Compute rack", totalU: 24 });
  const other = await post<{id:string}>("/api/racks", { labId: "lab_home", roomId: room.id, name: "Network rack", totalU: 24 });
  const deviceMap = new Map<string, string>();
  const portMap = new Map<string, string>();
  const linkIds: string[] = [];
  const createdDevices: string[] = [];
  const templateIds: string[] = [];
  const baseTemplateId = `rear-ports-${suffix}`;
  try {
    await post("/api/ports/templates", { id: baseTemplateId, name: "Rear routing ports", description: "Synthetic routing fixture", deviceTypes: ["switch", "server", "rack_shelf", "ups", "patch_panel"], ports: fixture.ports.filter(port => port.deviceId === fixture.devices[0]!.id) });
    for (const device of fixture.devices) {
      const layout = fixture.layouts.find(layout => layout.deviceId === device.id)!;
      const templateId = `rear-art-${suffix}-${device.id}`;
      await post("/api/hardware-templates", { ...fixture.template, id: templateId, name: device.hostname, deviceTypes: [device.deviceType], front: layout.snapshot.faces.front, rear: layout.snapshot.faces.rear });
      templateIds.push(templateId);
      const created = await post<Device>("/api/devices", { labId: "lab_home", hostname: device.hostname, deviceType: device.deviceType, status: "online", placement: "room", roomId: room.id, portTemplateId: baseTemplateId });
      createdDevices.push(created.id); deviceMap.set(device.id, created.id);
      await post("/api/rack-studio/actions", { kind: "device.place", targetId: created.id,
        expected: devicePlacementState(created), next: devicePlacementState({ ...device, id: created.id, roomId: room.id, rackId: rack.id,
          parentDeviceId: device.parentDeviceId ? deviceMap.get(device.parentDeviceId) : undefined }) });
      const preview = await post(`/api/physical-layouts/${created.id}/preview`, { templateId });
      await post(`/api/physical-layouts/${created.id}/apply`, preview);
      const response = await request.get(`/api/ports?deviceId=${created.id}`, { headers });
      const ports = await response.json() as Port[];
      for (const original of fixture.ports.filter(port => port.deviceId === device.id)) {
        const port = ports.find(port => port.face === original.face && port.name === original.name);
        if (port) portMap.set(original.id, port.id);
      }
    }
    // Additional installed hardware makes both 24U overviews representative.
    for (const [index, device] of fixture.devices.filter(device => ["server", "switch"].includes(device.deviceType)).entries()) {
      const created = await post<{id:string}>("/api/devices", { ...device, id: undefined, hostname: `network-${index + 1}`, roomId: room.id, rackId: other.id, startU: 20 - index * 4, heightU: index ? 2 : 1, rackColumn: 0, rackColumnSpan: 12, portTemplateId: baseTemplateId });
      createdDevices.push(created.id);
      const preview = await post(`/api/physical-layouts/${created.id}/preview`, { templateId: `rear-art-${suffix}-${device.id}` });
      await post(`/api/physical-layouts/${created.id}/apply`, preview);
    }
    for (const link of fixture.links) {
      const created = await post<{id:string}>("/api/port-links", { ...link, id: undefined, fromPortId: portMap.get(link.fromPortId), toPortId: portMap.get(link.toPortId) });
      linkIds.push(created.id);
    }
    await authenticate(page);
    await page.setViewportSize({ width: 1920, height: 1200 });
    await page.goto(`/racks?roomId=${room.id}`);
    await page.getByRole("button", { name: "Studio Beta", exact: true }).click();
    await page.getByRole("button", { name: "Rear", exact: true }).click();
    await expect(page.locator("[data-rack-elevation-id]")).toHaveCount(2);
    for (const id of linkIds.slice(3, 6)) {
      for (const stroke of await page.locator(`[data-testid="rack-studio-cable-stroke"][data-link-id="${id}"]`).all()) await expect(stroke).toHaveAttribute("d", / C /);
    }
    await page.screenshot({ path: testInfo.outputPath("representative-rear-racks.png"), fullPage: true });
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await page.screenshot({ path: testInfo.outputPath("representative-rear-racks-dark.png"), fullPage: true });
    const cableId = linkIds.at(-1)!;
    await page.locator(`[data-testid="rack-studio-cable"][data-link-id="${cableId}"]`).last().press("Enter");
    const inspector = page.getByTestId("rack-studio-cable-inspector");
    await expect(inspector).toContainText("Selected cable");
    await inspector.getByRole("combobox", { name: "Routing mode" }).selectOption("managed");
    await inspector.getByRole("combobox", { name: "Add guide" }).selectOption(deviceMap.get("shelves-shelf-6")!);
    await inspector.getByLabel("Exit face").selectOption("rear");
    await inspector.getByRole("combobox", { name: "Add guide" }).selectOption(deviceMap.get("shelves-shelf-4")!);
    await inspector.getByLabel("Entry face").last().selectOption("rear");
    await inspector.getByLabel("Exit face").last().selectOption("rear");
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await (await request.get(`/api/port-links/${cableId}`, { headers })).json()).routeGuides.length).toBe(2);
    await page.reload();
    await page.getByRole("button", { name: "Both", exact: true }).click();
    await page.locator(`[data-testid="rack-studio-cable"][data-link-id="${cableId}"]`).last().press("Enter");
    await expect(inspector.getByRole("combobox", { name: "Routing mode" })).toHaveValue("managed");
    await page.getByRole("combobox", { name: "Cable routing", exact: true }).selectOption("smooth");
    const guidedStrokes = page.locator(`[data-testid="rack-studio-cable-stroke"][data-link-id="${cableId}"]`);
    const guidedPaths = await guidedStrokes.evaluateAll(elements => elements.map(element => element.getAttribute("d") ?? ""));
    expect(guidedPaths.some(path => / [CQ] /.test(path)), JSON.stringify(guidedPaths)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("managed-guides-canvas.png"), fullPage: true });
    const svgDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download SVG", exact: true }).click();
    const guidedSvg = await readFile((await (await svgDownload).path())!, "utf8");
    expect(guidedSvg).toMatch(/<path d="M [^"]+ [CQ] [^"]+"[^>]*stroke="#c084fc"/);
    const pngDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download PNG", exact: true }).click();
    const guidedPng = await pngDownload;
    await guidedPng.saveAs(testInfo.outputPath("managed-guides-export.png"));
    expect((await readFile((await guidedPng.path())!)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await page.getByRole("combobox", { name: "Cable routing", exact: true }).selectOption("orthogonal");
    for (const stroke of await guidedStrokes.all()) await expect(stroke).not.toHaveAttribute("d", / [CQ] /);
    await inspector.getByRole("button", { name: /^From port:/ }).click();
    await expect(page.getByTestId("rack-studio-workspace").getByRole("button", { name: "Front", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(inspector).toContainText("Selected cable");
    await inspector.getByRole("combobox", { name: "Routing mode" }).selectOption("direct");
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await (await request.get(`/api/port-links/${cableId}`, { headers })).json()).routeMode).toBe("direct");
    const persisted = await (await request.get(`/api/port-links/${cableId}`, { headers })).json();
    expect(persisted.routeGuides).toHaveLength(2);
    expect(persisted.fromPortId).toBe(portMap.get(fixture.links.at(-1)!.fromPortId));
    // A rack move must remove stale guides even when devices store an explicit room.
    await page.getByRole("button", { name: "Edit rack", exact: true }).click();
    await page.getByRole("combobox", { name: "Room", exact: true }).selectOption(destination.id);
    await page.getByRole("button", { name: "Save rack", exact: true }).click();
    await expect.poll(async () => (await (await request.get(`/api/port-links/${cableId}`, { headers })).json()).routeGuides).toEqual([]);
    await inspector.getByRole("textbox", { name: "Label", exact: true }).fill("Guide move verified");
    await inspector.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await (await request.get(`/api/port-links/${cableId}`, { headers })).json()).label).toBe("Guide move verified");
  } finally {
    for (const id of linkIds) await request.delete(`/api/port-links/${id}`, { headers });
    for (const id of createdDevices.reverse()) await request.delete(`/api/devices/${id}`, { headers });
    for (const id of templateIds) await request.delete(`/api/hardware-templates/${id}`, { headers });
    await request.delete(`/api/ports/templates/${baseTemplateId}`, { headers });
    for (const id of [rack.id, other.id]) await request.delete(`/api/racks/${id}`, { headers });
    for (const id of [room.id, destination.id]) await request.delete(`/api/rooms/${id}`, { headers });
  }
});

test("guided template editor preserves mixed blocks and edits six bays to four with modules on both faces", async ({ page, request }) => {
  const id = `guided-editor-${Date.now().toString(36)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const source = createStarterTemplate("patch-panel", id, `Guided six bays ${id}`);
  source.front.elements.push(...Array.from({ length: 6 }, (_, index) => ({ kind: "bay" as const, id: `example-bay-${index + 1}`, x: 80 + index * 140, y: 30, width: 100, height: 120, tone: "dark" as const })));
  const created = await request.post("/api/hardware-templates", { headers, data: source });
  expect(created.status(), await created.text()).toBe(201);
  try {
    await authenticate(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/admin/device-types");
    await page.getByTestId("device-type-section-built-in").getByRole("button").filter({ hasText: "patch_panel" }).click();
    const builder = page.getByTestId("hardware-template-builder");
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    const blocks = builder.getByTestId("template-port-block-editor");
    await blocks.getByTestId("template-port-blocks").selectOption("front:ports:front");
    await blocks.getByRole("button", { name: "Duplicate", exact: true }).click();
    await blocks.getByRole("combobox", { name: "Type", exact: true }).selectOption("sfp");
    await blocks.getByRole("spinbutton", { name: "Ports", exact: true }).fill("4");
    await blocks.getByRole("spinbutton", { name: "Columns", exact: true }).fill("4");
    await blocks.getByRole("spinbutton", { name: "Position: X", exact: true }).fill("100");
    await blocks.getByRole("button", { name: "Update", exact: true }).click();
    const appearance = builder.getByTestId("template-appearance-editor");
    for (const bay of ["example-bay-5", "example-bay-6"]) {
      await appearance.getByRole("combobox", { name: "Physical layout", exact: true }).selectOption(bay);
      await appearance.getByRole("button", { name: "Delete", exact: true }).click();
    }
    await appearance.getByRole("combobox", { name: "Physical layout", exact: true }).selectOption("");
    await appearance.getByRole("combobox", { name: "Type", exact: true }).selectOption("label");
    await appearance.getByRole("button", { name: "Add", exact: true }).click();
    await expect(appearance.getByRole("combobox", { name: "Physical layout", exact: true })).toHaveValue(/front-label-/);
    await appearance.getByRole("textbox", { name: "Name", exact: true }).fill("E2E appearance");
    const appearanceX = appearance.getByRole("spinbutton", { name: "Position: X", exact: true });
    const appearanceBeforeX = Number(await appearanceX.inputValue());
    const appearanceArtwork = builder.getByTestId("hardware-template-preview-front")
      .locator("svg text").filter({ hasText: "E2E appearance" });
    await appearanceArtwork.scrollIntoViewIfNeeded();
    const appearanceBox = await appearanceArtwork.boundingBox();
    expect(appearanceBox).not.toBeNull();
    await page.mouse.move(appearanceBox!.x + appearanceBox!.width / 2, appearanceBox!.y + appearanceBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(appearanceBox!.x + appearanceBox!.width / 2 + 20, appearanceBox!.y + appearanceBox!.height / 2);
    await page.mouse.up();
    await expect.poll(async () => Number(await appearanceX.inputValue())).not.toBe(appearanceBeforeX);
    const positions = builder.getByTestId("module-position-editor");
    for (const face of ["front", "rear"]) {
      await positions.getByRole("button", { name: "Add", exact: true }).click();
      await positions.getByRole("combobox", { name: "Face", exact: true }).selectOption(face);
      const moduleEditor = builder.getByTestId("template-module-editor");
      await moduleEditor.getByRole("combobox", { name: "Type", exact: true }).selectOption("nic");
      await moduleEditor.getByRole("spinbutton", { name: "Ports", exact: true }).fill("1");
      await moduleEditor.getByRole("button", { name: "Add", exact: true }).click();
      await expect(positions.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
      const positionX = positions.getByRole("spinbutton", {
        name: "Position: X",
        exact: true,
      });
      const beforeX = Number(await positionX.inputValue());
      const moduleArtwork = builder
        .getByTestId(`hardware-template-preview-${face}`)
        .getByTestId("template-module-preview")
        .last();
      await moduleArtwork.scrollIntoViewIfNeeded();
      const moduleBox = await moduleArtwork.boundingBox();
      expect(moduleBox).not.toBeNull();
      await page.mouse.move(moduleBox!.x + moduleBox!.width / 2, moduleBox!.y + moduleBox!.height / 2);
      await page.mouse.down();
      await page.mouse.move(moduleBox!.x + moduleBox!.width / 2 + 16, moduleBox!.y + moduleBox!.height / 2);
      await page.mouse.up();
      await expect.poll(async () => Number(await positionX.inputValue())).not.toBe(beforeX);
    }
    const moduleEditor = builder.getByTestId("template-module-editor");
    for (const count of [3, 16]) {
      await moduleEditor.getByRole("spinbutton", { name: "Ports", exact: true }).fill(String(count));
      await moduleEditor.getByRole("button", { name: "Add", exact: true }).click();
    }
    await moduleEditor.getByRole("combobox", { name: "Type", exact: true }).selectOption("fan");
    await expect(moduleEditor.getByRole("spinbutton", { name: "Ports", exact: true })).toHaveCount(0);
    await moduleEditor.getByRole("button", { name: "Add", exact: true }).click();
    await page.screenshot({ path: test.info().outputPath("guided-template-editor.png"), fullPage: true });
    const saved = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/hardware-templates/${id}`));
    await builder.getByRole("button", { name: "Save template", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const templatesResponse = await request.get("/api/hardware-templates", { headers });
    const records = await templatesResponse.json();
    const result = (Array.isArray(records) ? records : records.templates).find((entry: { id: string }) => entry.id === id);
    expect(result.front.elements.filter((element: { id: string }) => element.id.startsWith("example-bay-"))).toHaveLength(4);
    const addedAppearance = result.front.elements.filter((element: { id: string }) => !source.front.elements.some(sourceElement => sourceElement.id === element.id) && !element.id.startsWith("example-bay-"));
    expect(addedAppearance.map((element: { kind: string }) => element.kind)).toEqual(["label"]);
    expect(result.front.elements.filter((element: { id: string }) => !element.id.startsWith("example-bay-") && element.id !== addedAppearance[0].id)).toEqual(source.front.elements.filter(element => !element.id.startsWith("example-bay-")));
    expect(result.rear).toEqual(source.rear);
    expect(result.portSlots).toHaveLength(source.portSlots.length + 4);
    expect(result.modules.map((module: { face: string }) => module.face).sort()).toEqual(["front", "rear", "rear", "rear", "rear"]);
    expect(result.modules.map((module: { portSlots: unknown[] }) => module.portSlots.length).sort((a: number, b: number) => a - b)).toEqual([0, 1, 1, 3, 16]);
    expect(result.portSlots.filter((slot: { face: string }) => slot.face === "rear")).toEqual(source.portSlots.filter(slot => slot.face === "rear"));
    await page.reload();
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    await expect(builder.getByTestId("template-port-blocks").locator("option")).toHaveCount(4);
    const reloadedAppearance = builder.getByTestId("template-appearance-editor");
    await reloadedAppearance.getByRole("combobox", { name: "Face", exact: true }).selectOption("front");
    await expect(reloadedAppearance.getByRole("combobox", { name: "Physical layout", exact: true }).locator(`option[value="${addedAppearance[0].id}"]`)).toHaveCount(1);
  } finally {
    await request.delete(`/api/hardware-templates/${id}`, { headers });
  }
});


test("guided switch block updates keep selection and persisted port identities", async ({ page, request }) => {
  const id = `guided-switch-${Date.now().toString(36)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const source = createStarterTemplate("switch-24", id, `Guided switch ${id}`);
  const created = await request.post("/api/hardware-templates", { headers, data: source });
  expect(created.status(), await created.text()).toBe(201);
  try {
    await authenticate(page);
    await page.goto("/admin/device-types");
    await page.getByTestId("device-type-section-built-in").getByRole("button", { name: "Switch switch Built-in template", exact: true }).click();
    const builder = page.getByTestId("hardware-template-builder");
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    const blocks = builder.getByTestId("template-port-block-editor");
    const update = blocks.getByRole("button", { name: "Update", exact: true });
    for (const original of source.portBlueprints) {
      const key = `${original.face}:${original.id}`;
      await blocks.getByTestId("template-port-blocks").selectOption(key);
      for (const offset of [10, 20]) {
        await blocks.getByRole("spinbutton", { name: "Position: X", exact: true }).fill(String(Number(original.x) + offset));
        await update.click();
        await expect(update).toBeEnabled();
        await expect(blocks.getByTestId("template-port-blocks")).toHaveValue(key);
      }
    }
    const saved = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/hardware-templates/${id}`));
    await builder.getByRole("button", { name: "Save template", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const records = await (await request.get("/api/hardware-templates", { headers })).json();
    const result = records.templates.find((entry: { id: string }) => entry.id === id);
    expect(result.portSlots.map((slot: { id: string }) => slot.id).sort()).toEqual(source.portSlots.map(slot => slot.id).sort());
    expect(result.portBlueprints.map((block: { id: string }) => block.id).sort()).toEqual(["ports", "uplinks"]);
    await page.reload();
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    await blocks.getByTestId("template-port-blocks").selectOption(`${source.portBlueprints[0].face}:ports`);
    await expect(update).toBeEnabled();
  } finally {
    await request.delete(`/api/hardware-templates/${id}`, { headers });
  }
});

test("MCP token UI shows credentials once and reviews an SDK proposal", async ({ page, request, baseURL }) => {
  test.skip(process.env.MCP_ENABLED !== "1", "Run with MCP_ENABLED=1 to exercise the opt-in endpoint.");
  const headers = { Authorization: `Bearer ${token}` };
  let rackId: string | undefined;
  let deviceId: string | undefined;
  const hostname = `mcp-review-${randomUUID()}`;
  const tokenName = `E2E MCP client ${randomUUID()}`;
  await authenticate(page);
  await page.goto("/mcp");
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(tokenName);
  await page.getByRole("combobox", { name: "Lab permissions" }).selectOption("write");
  await page.getByRole("checkbox", { name: "Home Lab" }).check();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const issued = page.getByTestId("mcp-issued-token");
  await expect(issued).toBeVisible();
  const bearer = (await issued.locator("code").textContent())?.trim();
  expect(bearer).toMatch(/^rpmcp_/);
  await page.reload();
  await expect(page.getByTestId("mcp-issued-token")).toHaveCount(0);
  await expect(page.getByText(tokenName, { exact: false })).toBeVisible();

  const client = new Client({ name: "rackpad-e2e", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", baseURL!), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }));
    const proposal = await client.callTool({ name: "propose_inventory", arguments: {
      labId: "lab_home", racks: [{ key: "e2e", name: "MCP review E2E" }],
      devices: [{ key: "device", hostname, deviceType: "server", managementIp: "192.0.2.51",
        macAddress: "02:00:00:00:00:51", cpuCores: 8, memoryGb: 16, specs: "Before update" }],
      ports: [], connections: [],
    } });
    expect(proposal.isError).toBeUndefined();
    const first = proposal.content[0] as { type: string; text: string };
    expect(first.type).toBe("text");
    const draft = JSON.parse(first.text) as {
      id: string; reviewLink: string; summary: { racks: Array<{ id: string }>; devices: Array<{ id: string }> };
    };
    rackId = draft.summary.racks[0].id;
    deviceId = draft.summary.devices[0].id;
    await page.goto(draft.reviewLink);
    await expect(page.getByTestId("mcp-review-batch")).toContainText("MCP review E2E");
    await expect(page.getByTestId("mcp-review-batch")).toContainText("192.0.2.51");
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations.filter((item) => ["serious", "critical"].includes(item.impact ?? ""))).toEqual([]);
    await page.getByTestId("mcp-apply").click();
    await expect(page).toHaveURL(/\/mcp$/);
    const created = await request.get(`/api/racks/${rackId}`, { headers });
    expect(created.status()).toBe(200);
    const replay = await request.post(`/api/mcp-proposals/${draft.id}/apply`, { headers });
    expect(replay.status()).toBe(404);
    const before = await request.get(`/api/devices/${deviceId}`, { headers });
    expect(before.status()).toBe(200);
    expect(await before.json()).toMatchObject({ managementIp: "192.0.2.51", memoryGb: 16, specs: "Before update" });

    const update = await client.callTool({ name: "propose_device_updates", arguments: {
      labId: "lab_home", devices: [{ deviceId, changes: { managementIp: "192.0.2.52", memoryGb: 32 } }],
    } });
    expect(update.isError).toBeUndefined();
    const updateDraft = JSON.parse((update.content[0] as { text: string }).text) as { id: string; reviewLink: string };
    await page.goto(updateDraft.reviewLink);
    const updateReview = page.getByTestId("mcp-review-device-updates");
    await expect(page.getByRole("alert").filter({ hasText: "leave IPAM allocations unchanged" })).toBeVisible();
    await expect(updateReview.getByRole("link", { name: hostname })).toHaveAttribute("href", `/devices/${deviceId}`);
    const changes = updateReview.getByRole("table", { name: `${hostname} ${deviceId}` });
    const ip = changes.getByRole("row", { name: /Management IP/ });
    await expect(ip.getByRole("cell")).toHaveText(["192.0.2.51", "192.0.2.52"]);
    const memory = changes.getByRole("row", { name: /Memory/ });
    await expect(memory.getByRole("cell")).toHaveText(["16", "32"]);
    const updateAxe = await new AxeBuilder({ page }).analyze();
    expect(updateAxe.violations.filter((item) => ["serious", "critical"].includes(item.impact ?? ""))).toEqual([]);
    expect(await (await request.get(`/api/devices/${deviceId}`, { headers })).json()).toMatchObject({ memoryGb: 16 });
    await page.getByTestId("mcp-apply").click();
    await expect(page).toHaveURL(/\/mcp$/);
    const after = await request.get(`/api/devices/${deviceId}`, { headers });
    expect(after.status()).toBe(200);
    expect(await after.json()).toMatchObject({ managementIp: "192.0.2.52", memoryGb: 32, specs: "Before update" });
    const updateReplay = await request.post(`/api/mcp-proposals/${updateDraft.id}/apply`, { headers });
    expect(updateReplay.status()).toBe(404);
    const duplicate = await client.callTool({ name: "propose_inventory", arguments: {
      labId: "lab_home", devices: [{ key: "peer", hostname: `${hostname}-peer`, deviceType: "server", macAddress: "020000000051" }],
    } });
    expect(duplicate.isError).toBeUndefined();
    await page.goto(JSON.parse((duplicate.content[0] as { text: string }).text).reviewLink);
    await expect(page.getByRole("alert").filter({ hasText: "Duplicate MAC addresses" }))
      .toContainText("02:00:00:00:00:51 · Devices 2");
  } finally {
    await client.close();
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
    if (rackId) await request.delete(`/api/racks/${rackId}`, { headers });
  }
  await page.getByText(tokenName, { exact: false }).locator("..").getByRole("button", { name: "Revoke", exact: true }).click();
  const revoked = await request.post("/api/mcp", {
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    data: { jsonrpc: "2.0", id: 1, method: "ping" },
  });
  expect(revoked.status()).toBe(401);
});


test("remaining feedback trace picker and sidebar controls work on desktop, RTL and mobile", async ({ page }) => {
  await authenticate(page);
  await page.setViewportSize({width:1600,height:1000});
  await page.goto("/visualizer");
  const layout = page.locator('select').filter({has: page.locator('option[value="grouped"]')});
  await layout.selectOption("grouped");
  const separator = page.getByTestId("visualizer-sidebar-resize");
  await separator.focus(); await page.keyboard.press("Home");
  await expect(separator).toHaveAttribute("aria-valuenow","320");
  await page.keyboard.press("ArrowLeft"); await expect(separator).toHaveAttribute("aria-valuenow","330");
  await page.keyboard.press("Shift+ArrowLeft"); await expect(separator).toHaveAttribute("aria-valuenow","370");
  await page.evaluate(() => {
    localStorage.setItem("rackpad.visualizer.rack-cabling-rooms", JSON.stringify(["room_lab"]));
  });
  await page.reload();
  await expect(separator).toHaveAttribute("aria-valuenow","370");
  await page.getByTestId("visualizer-trace-toggle").click();
  await page.getByTestId("trace-device-select").selectOption({label:"unifi-01"});
  await page.getByTestId("trace-port-select").selectOption("p_d_unifi_1");
  await page.getByTestId("trace-submit").click();
  await expect(page.getByTestId("trace-download-image")).toBeVisible();
  await separator.focus(); await page.keyboard.press("Home");
  for (const id of ["trace-copy-text","trace-download-text","trace-preview-image","trace-download-image","trace-download-svg"]) {
    const inside = await page.getByTestId(id).evaluate(element => {const panel = element.closest("aside")!; const a=element.getBoundingClientRect(),b=panel.getBoundingClientRect(); return a.left>=b.left && a.right<=b.right;});
    expect(inside).toBeTruthy();
  }
  await layout.selectOption("rack");
  await expect(separator).toHaveAttribute("aria-valuenow","352");
  await separator.focus(); await page.keyboard.press("Home");
  const handle = await separator.boundingBox();
  await page.mouse.move(handle!.x+4,handle!.y+40); await page.mouse.down(); await page.mouse.move(handle!.x-36,handle!.y+40); await page.mouse.up();
  await expect(separator).toHaveAttribute("aria-valuenow","360");
  await page.evaluate(() => {document.documentElement.dir="rtl";});
  await separator.focus(); await page.keyboard.press("ArrowRight"); await expect(separator).toHaveAttribute("aria-valuenow","370");
  await page.evaluate(() => {document.documentElement.dir="ltr";});
  const device = page.locator('[data-testid="trace-device-select"]:visible');
  const port = page.locator('[data-testid="trace-port-select"]:visible');
  const submit = page.locator('[data-testid="trace-submit"]:visible');
  await page.locator('aside:visible').getByRole("button",{name:"Reset",exact:true}).click();
  await device.selectOption({label:"unifi-01"}); await port.selectOption("p_d_unifi_1"); await submit.click();
  await expect(page.locator('[data-testid="trace-download-image"]:visible')).toBeVisible();
  await setRackCablingRooms(page,["room_office"],false);
  await expect(device.locator('option[value="d_unifi"]')).toHaveCount(0);
  expect(await device.locator("option").count()).toBeGreaterThan(0);
  await expect(submit).toHaveText("Set start port");
  await setRackCablingRooms(page,["room_lab"],false); await expect(submit).toBeEnabled();
  await page.setViewportSize({width:390,height:844});
  await expect(device).toBeVisible(); await expect(submit).toBeVisible();
  await page.screenshot({path:test.info().outputPath("remaining-trace-mobile.png"),fullPage:true});
  await page.setViewportSize({width:1600,height:1000});
  await page.evaluate(() => {localStorage.setItem("rackpad.language","fr");localStorage.setItem("rackpad.visualizer.layout-mode","grouped");});
  await page.reload(); await page.getByTestId("visualizer-trace-toggle").click();
  await page.getByTestId("trace-device-select").selectOption({label:"unifi-01"});
  await page.getByTestId("trace-port-select").selectOption("p_d_unifi_1"); await page.getByTestId("trace-submit").click();
  await separator.focus(); await page.keyboard.press("Home");
  for (const id of ["trace-copy-text","trace-download-text","trace-preview-image","trace-download-image","trace-download-svg"]) {
    await expect(page.getByTestId(id)).toBeVisible();
    expect(await page.getByTestId(id).evaluate(element => {const a=element.getBoundingClientRect(),b=element.closest("aside")!.getBoundingClientRect();return a.left>=b.left && a.right<=b.right;})).toBeTruthy();
  }
  await page.route("**/api/ports", route => route.fulfill({json:[]}));
  await page.route("**/api/port-links", route => route.fulfill({json:[]}));
  await page.reload(); await page.getByTestId("visualizer-trace-toggle").click();
  await expect(page.getByTestId("trace-device-select").locator("option")).toHaveCount(0);
  await expect(page.getByTestId("trace-submit")).toBeDisabled();
});

test("remaining feedback template colors, resizing, grids and face operations persist", async ({ page, request }) => {
  const id=`remaining-template-${Date.now().toString(36)}`;
  const headers={Authorization:`Bearer ${token}`};
  const source=createStarterTemplate("patch-panel",id,id);
  source.front.elements.push({kind:"bay",id:"test-bay",x:100,y:20,width:60,height:60});
  source.moduleSlots=[{id:"test-position",face:"rear",x:100,y:170,width:320,height:100}];
  source.modules=[createHardwareModule("test-module","NIC","test-position","nic",8,source.moduleSlots[0])];
  expect((await request.post("/api/hardware-templates",{headers,data:source})).status()).toBe(201);
  try {
    await authenticate(page); await page.setViewportSize({width:1600,height:1000}); await page.goto("/admin/device-types");
    await page.getByTestId("device-type-section-built-in").getByRole("button").filter({hasText:"patch_panel"}).click();
    const builder=page.getByTestId("hardware-template-builder");
    await builder.getByRole("combobox",{name:"Templates",exact:true}).selectOption(id);
    const controls=builder.getByTestId("template-item-controls");
    const select=controls.getByRole("combobox");
    await select.selectOption("element::front:test-bay");
    const color=controls.getByTestId("template-item-color").locator('input:not([type="color"])');
    await color.fill("#abc"); await expect(controls.getByRole("alert")).toContainText("six-digit");
    await color.fill("#123456"); await expect(controls.getByRole("alert")).toHaveCount(0);
    await controls.getByRole("button",{name:"Reset",exact:true}).click(); await expect(color).toHaveValue("");
    await color.fill("#123456");
    const width=controls.getByRole("spinbutton",{name:"Width",exact:true});
    for (const viewport of [1600,1200]) {
      await page.setViewportSize({width:viewport,height:1000});
      const handle=builder.getByTestId("template-resize-handle"); await handle.scrollIntoViewIfNeeded();
      const box=await handle.boundingBox(); const before=Number(await width.inputValue());
      await page.mouse.move(box!.x+box!.width/2,box!.y+box!.height/2); await page.mouse.down(); await page.mouse.move(box!.x+box!.width/2+12,box!.y+box!.height/2+6);
      await expect.poll(async()=>Number(await width.inputValue())).toBeGreaterThan(before);
      await page.keyboard.press("Escape"); await page.mouse.up(); await expect(width).toHaveValue(String(before));
    }
    const cancelHandle=builder.getByTestId("template-resize-handle"); const cancelBox=await cancelHandle.boundingBox();
    await page.mouse.move(cancelBox!.x+6,cancelBox!.y+6); await page.mouse.down(); await page.mouse.move(cancelBox!.x+20,cancelBox!.y+10);
    await builder.getByTestId("hardware-template-preview-front").locator("svg").dispatchEvent("pointercancel"); await page.mouse.up(); await expect(width).toHaveValue("60");
    await width.fill("80"); await controls.getByRole("button",{name:"Copy to other face",exact:true}).click();
    await expect(controls.getByRole("status")).toHaveText("Copied test-bay to Rear.");
    await expect(select).toHaveValue("element::front:test-bay");
    await builder.getByRole("button", {name: "Undo", exact: true}).click();
    await expect(select.locator('option[value^="element::rear:test-bay-copy"]')).toHaveCount(0);
    await builder.getByRole("button", {name: "Redo", exact: true}).click();
    await expect(select.locator('option[value^="element::rear:test-bay-copy"]')).toHaveCount(1);
    await controls.getByRole("button", {name: "Bring to front", exact: true}).click();

    await select.selectOption("module::rear:test-module");
    const grid=controls.getByTestId("template-module-grid");
    await grid.getByRole("spinbutton",{name:"Ports",exact:true}).fill("9");
    await grid.getByRole("spinbutton",{name:"Rows",exact:true}).fill("1"); await grid.getByRole("spinbutton",{name:"Columns",exact:true}).fill("9"); await grid.getByRole("button",{name:"Update",exact:true}).click();
    await builder.getByRole("button", {name:"Undo",exact:true}).click();
    await expect(grid.getByRole("spinbutton",{name:"Ports",exact:true})).toHaveValue("8");
    await expect(grid.getByRole("spinbutton",{name:"Rows",exact:true})).toHaveValue("2");
    await expect(grid.getByRole("spinbutton",{name:"Columns",exact:true})).toHaveValue("4");
    await builder.getByRole("button", {name:"Redo",exact:true}).click();
    await expect(grid.getByRole("spinbutton",{name:"Ports",exact:true})).toHaveValue("9");
    await expect(grid.getByRole("spinbutton",{name:"Rows",exact:true})).toHaveValue("1");
    await expect(grid.getByRole("spinbutton",{name:"Columns",exact:true})).toHaveValue("9");
    await grid.getByRole("spinbutton",{name:"Ports",exact:true}).fill("8");
    await grid.getByRole("spinbutton",{name:"Columns",exact:true}).fill("8");
    await grid.getByRole("button",{name:"Update",exact:true}).click();
    await select.selectOption("position::rear:test-position");
    await controls.getByRole("spinbutton",{name:"Width",exact:true}).fill("340");
    await controls.getByRole("button",{name:"Move to other face",exact:true}).click();
    const saved=page.waitForResponse(response=>response.request().method()==="PATCH" && response.url().endsWith(`/api/hardware-templates/${id}`));
    await builder.getByRole("button",{name:"Save template",exact:true}).click(); expect((await saved).status()).toBe(200);
    const records=await (await request.get("/api/hardware-templates",{headers})).json();
    const result=records.templates.find((entry:{id:string})=>entry.id===id);
    expect(result.front.elements.find((entry:{id:string})=>entry.id==="test-bay").color).toBe("#123456");
    expect(result.rear.elements.find((entry:{id:string})=>entry.id.startsWith("test-bay-copy")).width).toBe(80);
    expect(result.modules[0].face).toBe("front"); expect(result.modules[0].portGrid).toEqual({rows:1,columns:8});
    expect(result.modules[0].portSlots.map((slot:{id:string})=>slot.id)).toEqual(source.modules[0].portSlots.map(slot=>slot.id));
    await page.reload(); await builder.getByRole("combobox",{name:"Templates",exact:true}).selectOption(id);
    await select.selectOption("element::front:test-bay"); await expect(color).toHaveValue("#123456");
    const accessibility = await new AxeBuilder({page}).include('[data-testid="hardware-template-builder"]').analyze();
    expect(accessibility.violations.filter(violation => violation.impact === "critical" || violation.impact === "serious")).toEqual([]);
    await page.screenshot({path:test.info().outputPath("remaining-template-controls.png"),fullPage:true});
  } finally {await request.delete(`/api/hardware-templates/${id}`,{headers});}
});

test("template block transfers preserve sibling ports through regeneration save and reload", async ({ page, request }) => {
  const id = `block-transfer-${Date.now().toString(36)}`;
  const headers = { Authorization: `Bearer ${token}` };
  let source = createStarterTemplate("patch-panel", id, id);
  source.modules = []; source.portSlots = []; source.portBlueprints = [];
  const block = { id: "access", face: "front" as const, connector: "rj45" as const,
    count: 2, rows: 1, columns: 2, start: 1, direction: "left-to-right" as const,
    x: 100, y: 70, width: 240, height: 60 };
  source = replacePortBlock(source, block);
  source = replacePortBlock(source, { ...block, face: "rear", x: 500 });
  source.portSlots[0].color = "#123456"; source.portSlots[0].rotation = 90;
  const originalFront = source.portSlots.filter(slot => slot.face === "front");
  expect((await request.post("/api/hardware-templates", { headers, data: source })).status()).toBe(201);
  try {
    await authenticate(page); await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto("/admin/device-types");
    await page.getByTestId("device-type-section-built-in").getByRole("button").filter({ hasText: "patch_panel" }).click();
    const builder = page.getByTestId("hardware-template-builder");
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    const controls = builder.getByTestId("template-item-controls");
    await controls.getByRole("combobox").selectOption("block::rear:access:rear");
    await controls.getByRole("button", { name: "Move to other face", exact: true }).click();
    const editor = builder.getByTestId("template-port-block-editor");
    await editor.getByTestId("template-port-blocks").selectOption("front:access:rear");
    await editor.getByRole("spinbutton", { name: "Width", exact: true }).fill("300");
    await editor.getByRole("button", { name: "Update", exact: true }).click();
    const save = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/hardware-templates/${id}`));
    await builder.getByRole("button", { name: "Save template", exact: true }).click();
    expect((await save).status()).toBe(200);
    const readTemplate = async () => {
      const result = await request.get("/api/hardware-templates", { headers });
      expect(result.status()).toBe(200);
      return (await result.json()).templates.find((entry: typeof source) => entry.id === id) as typeof source;
    };
    const saved = await readTemplate();
    expect(saved.portSlots.filter(slot => slot.groupId === "access:front")).toEqual(originalFront);
    expect(saved.portSlots.map(slot => slot.id).sort()).toEqual(source.portSlots.map(slot => slot.id).sort());
    expect(saved.portBlueprints).toHaveLength(2);
    await page.reload();
    await builder.getByRole("combobox", { name: "Templates", exact: true }).selectOption(id);
    await editor.getByTestId("template-port-blocks").selectOption("front:access:rear");
    await expect(editor.getByRole("spinbutton", { name: "Width", exact: true })).toHaveValue("300");
    await editor.getByRole("button", { name: "Delete", exact: true }).click();
    const deleteSave = page.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith(`/api/hardware-templates/${id}`));
    await builder.getByRole("button", { name: "Save template", exact: true }).click();
    expect((await deleteSave).status()).toBe(200);
    expect((await readTemplate()).portSlots).toEqual(originalFront);
  } finally { await request.delete(`/api/hardware-templates/${id}`, { headers }); }
});

test("mixed-model220-port stacks retain applied modules, front/rear targets and SVG/PNG exports", async({page,request})=>{
  test.setTimeout(120_000);
  const headers={Authorization:`Bearer ${token}`};const suffix=Date.now().toString(36);
  const post=async(url:string,data:unknown)=>{const response=await request.post(url,{headers,data});expect(response.ok(),await response.text()).toBeTruthy();return response.json();};
  const room=await post("/api/rooms",{labId:"lab_home",name:`Mixed models ${suffix}`});
  const rack=await post("/api/racks",{labId:"lab_home",roomId:room.id,name:"Mixed stack rack",totalU:12});
  const stack=await post("/api/devices",{labId:"lab_home",roomId:room.id,rackId:rack.id,hostname:`mixed-stack-${suffix}`,deviceType:"switch_stack",placement:"rack",startU:2});
  const templates:string[]=[];const members:string[]=[];const canonical:string[]=[];
  try {
    for(let index=0;index<5;index++){
      const member=await post(`/api/devices/${stack.id}/stack-members`,{name:`Model ${index+1}`,manufacturer:"Synthetic",model:index?"RJ45-48":"SFP-28"});members.push(member.id);
      let template=createStarterTemplate("switch-8");template.id=`mixed-${suffix}-${index}`;template.name=`Mixed model ${index+1}`;template.portSlots=[];template.portBlueprints=[];template.modules=[];template.moduleSlots=[];
      const count=index?24:26;
      for(const face of index?["front","rear"] as const:["rear"] as const) template=replacePortBlock(template,{id:`ports-${face}`,face,connector:index?"rj45":"sfp_plus",count,rows:2,columns:count/2,start:1,direction:"left-to-right",x:100,y:50,width:800,height:100});
      if(!index){template.moduleSlots=[{id:"uplink-position",face:"rear",x:200,y:180,width:300,height:90}];template.modules=[createHardwareModule("uplink-module","Applied uplink module","uplink-position","sfp_plus",2,template.moduleSlots[0])];}
      if(index===1){template.front.rotation=90;template.front.skin="silver";template.front.elements=[{kind:"vent",id:"rotated-vent",x:10,y:20,width:100,height:40}];}
      await post("/api/hardware-templates",template);templates.push(template.id);
      const preview=await post(`/api/devices/${stack.id}/stack-members/${member.id}/physical-layout/preview`,{templateId:template.id,moduleIds:template.modules.map(module=>module.id)});
      const applied=await post(`/api/devices/${stack.id}/stack-members/${member.id}/physical-layout/apply`,{...preview,approvedPortSlotIds:preview.portsToCreate.map((port:{slotId:string})=>port.slotId).slice(index === 0 ? 1 : 0)});canonical.push(...applied.createdPortIds);
    }
    const unassigned=await post("/api/ports",{deviceId:stack.id,name:"Stack-wide uplink",kind:"sfp_plus",face:"rear"});canonical.push(unassigned.id);
    expect(canonical).toHaveLength(220);expect(new Set(canonical).size).toBe(220);
    await authenticate(page);await page.goto(`/devices/${stack.id}?tab=stack-members`);
    const first=page.getByTestId("stack-member").filter({has:page.getByText("Model 1",{exact:true})});
    await expect(first.getByRole("checkbox",{name:"Applied uplink module",exact:true})).toBeChecked();
    await first.locator("summary").filter({hasText:"Stack-wide ports"}).click();
    await first.getByRole("checkbox",{name:"Stack-wide uplink",exact:true}).check();
    await first.getByRole("button",{name:"Preview",exact:true}).click();
    await expect(first.getByRole("combobox")).toHaveCount(29);
    await expect(first.getByRole("alert")).toHaveCount(0);
    const applyResponse=page.waitForResponse(response=>response.request().method()==="POST" && response.url().endsWith(`/stack-members/${members[0]}/physical-layout/apply`));
    await first.getByRole("button",{name:"Apply",exact:true}).click();expect((await applyResponse).status()).toBe(200);
    await expect(first.getByRole("checkbox",{name:"Stack-wide uplink",exact:true})).toHaveCount(0);
    const nextPreview=page.waitForResponse(response=>response.request().method()==="POST" && response.url().endsWith(`/stack-members/${members[0]}/physical-layout/preview`));
    await first.getByRole("button",{name:"Preview",exact:true}).click();expect((await nextPreview).status()).toBe(200);
    await expect(first.getByRole("alert")).toHaveCount(0);
    const before=await(await request.get(`/api/physical-layouts/${stack.id}`,{headers})).json();expect(before.bindings).toHaveLength(220);
    expect(before.bindings.map((binding:{portId:string})=>binding.portId).sort()).toEqual([...canonical].sort());
    await page.reload();await expect(first.getByRole("checkbox",{name:"Applied uplink module",exact:true})).toBeChecked();
    await first.getByRole("button",{name:"Move down: Model 1",exact:true}).click();
    const after=await(await request.get(`/api/physical-layouts/${stack.id}`,{headers})).json();
    expect(after.bindings).toEqual(expect.arrayContaining(before.bindings));
    await page.goto("/racks");await page.getByRole("button",{name:"Studio Beta",exact:true}).click();await page.getByRole("button",{name:new RegExp(`${room.name} 1R`)}).click();await page.getByRole("button",{name:"Both",exact:true}).click();await page.getByRole("button",{name:"Cables",exact:true}).click();
    const targets=page.locator('[data-testid="rack-studio-device"] [data-cabling-selection-id^="port:"]');expect(await targets.count()).toBeGreaterThanOrEqual(220);
    const grille=page.locator('svg[role="img"] g[transform^="matrix("] path[d^="M 22.5 26 V 54"]').first();
    await expect(grille).toBeVisible();expect((await grille.getAttribute("d"))!.match(/M /g)).toHaveLength(7);
    const svgDownload=page.waitForEvent("download");await page.getByRole("button",{name:"Download SVG",exact:true}).click();const svg=await readFile((await(await svgDownload).path())!,"utf8");
    expect(svg.match(new RegExp(`<title>${stack.hostname}:`,'g'))).toHaveLength(220);
    expect(svg).toContain('transform="matrix(');expect(svg).toContain('<path d="M 22.5 26 V 54');
    const pngDownload=page.waitForEvent("download");await page.getByRole("button",{name:"Download PNG",exact:true}).click();const png=await readFile((await(await pngDownload).path())!);expect(png.subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");
  } finally {
    await request.delete(`/api/devices/${stack.id}`,{headers});for(const id of templates)await request.delete(`/api/hardware-templates/${id}`,{headers});await request.delete(`/api/racks/${rack.id}`,{headers});await request.delete(`/api/rooms/${room.id}`,{headers});
  }
});

test.describe("address utilization", () => {
  test.use({ hasTouch: true });

  test("shows the subnet gateway once and opens cell details by mouse, touch, and keyboard", async ({
    page,
    request,
  }) => {
    await authenticate(page);
    const headers = { authorization: `Bearer ${token}` };
    const cidr = "198.18.240.0/23";
    const gateway = "198.18.241.1";
    const subnet = await request.post("/api/subnets", {
      headers,
      data: { labId: "lab_home", cidr, name: "Gateway utilization", gateway },
    });
    expect(subnet.status()).toBe(201);
    const { id: subnetId } = (await subnet.json()) as { id: string };

    try {
      await page.goto(`/networks?subnetId=${subnetId}`);
      const grid = page.getByRole("group", { name: "Address utilization" });
      const gatewayCell = grid.getByRole("button", {
        name: gateway,
        exact: true,
      });
      const gatewayDetails = page.getByRole("dialog", { name: gateway });
      const usedCount = page.getByText("1 / 510", { exact: true });
      const previous = page.getByRole("button", { name: "Previous addresses" });
      const next = page.getByRole("button", { name: "Next addresses" });
      const search = page.getByRole("textbox", { name: "IP address", exact: true });
      await expect(usedCount).toBeVisible();
      await expect(grid.getByRole("button")).toHaveCount(256);
      await expect(grid.getByRole("button", { name: "198.18.240.255" })).toBeVisible();
      await expect(gatewayCell).toHaveCount(0);
      await expect(previous).toBeDisabled();
      await next.click();
      await expect(next).toBeDisabled();
      await expect(grid.getByRole("button")).toHaveCount(256);
      await expect(gatewayCell).toHaveCount(1);
      await expect(grid.locator('button[tabindex="0"]')).toHaveCount(1);
      await expect(gatewayCell.locator("span")).toHaveCSS("opacity", "1");
      await gatewayCell.hover();
      await expect(page.getByRole("tooltip")).toContainText("Gateway");
      await gatewayCell.click();
      await expect(
        gatewayDetails.getByText("Gateway", { exact: true }),
      ).toBeVisible();
      await expect(gatewayCell).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(gatewayDetails).toBeHidden();
      await expect(gatewayCell).toBeFocused();

      await page.keyboard.press("Home");
      const freeCell = grid.getByRole("button", {
        name: "198.18.241.0",
        exact: true,
      });
      await expect(freeCell).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(gatewayCell).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(freeCell).toBeFocused();
      await expect(freeCell.locator("span")).toHaveCSS("opacity", "0.18");
      await page.keyboard.press("Enter");
      const freeDetails = page.getByRole("dialog", { name: "198.18.241.0" });
      await expect(freeDetails.getByText("free", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("End");
      const broadcast = grid.getByRole("button", { name: "198.18.241.255" });
      await expect(broadcast).toBeFocused();
      await page.keyboard.press("Space");
      const broadcastDetails = page.getByRole("dialog", { name: "198.18.241.255" });
      await expect(broadcastDetails.getByText("broadcast", { exact: true })).toBeVisible();
      await freeCell.tap();
      await expect(broadcastDetails).toBeHidden();
      await expect(freeDetails).toBeVisible();
      await page.getByRole("heading", { name: "Address utilization" }).tap();
      await expect(freeDetails).toBeHidden();
      await freeCell.press("Enter");
      await expect(freeDetails).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(freeDetails).toBeHidden();
      await expect(freeCell).not.toBeFocused();

      await previous.click();
      await expect(previous).toBeDisabled();
      await search.fill("198.18.242.1");
      await search.press("Enter");
      await expect(search).toHaveJSProperty("validationMessage", "Enter an IP address in this subnet.");
      await expect(gatewayCell).toHaveCount(0);
      await search.fill(gateway);
      await search.press("Enter");
      await expect(gatewayCell).toBeFocused();
      await expect(usedCount).toBeVisible();

      const scope = await request.post("/api/dhcp-scopes", {
        headers,
        data: {
          subnetId,
          name: "Dynamic pool",
          startIp: "198.18.241.10",
          endIp: "198.18.241.30",
          gateway,
        },
      });
      expect(scope.status()).toBe(201);
      const assignment = await request.post("/api/ip-assignments", {
        headers,
        data: {
          subnetId,
          ipAddress: gateway,
          assignmentType: "infrastructure",
          hostname: "test-router",
        },
      });
      expect(assignment.status()).toBe(201);
      await page.reload();
      await expect(usedCount).toBeVisible();
      await next.click();
      await gatewayCell.tap();
      await expect(gatewayDetails).toContainText("Gateway");
      await expect(gatewayDetails).toContainText("Dynamic pool gateway");
      await expect(gatewayDetails).toContainText("test-router");
    } finally {
      await request.delete(`/api/subnets/${subnetId}`, { headers });
    }
  });

  test("renders small subnets without address navigation", async ({ page, request }) => {
    await authenticate(page);
    const headers = { authorization: `Bearer ${token}` };
    for (const [cidr, cellCount] of [
      ["198.18.242.0/30", 4],
      ["198.18.242.4/31", 2],
      ["198.18.242.6/32", 1],
    ] as const) {
      const response = await request.post("/api/subnets", {
        headers,
        data: { labId: "lab_home", cidr, name: cidr },
      });
      expect(response.status()).toBe(201);
      const { id } = (await response.json()) as { id: string };

      try {
        await page.goto(`/networks?subnetId=${id}`);
        const grid = page.getByRole("group", { name: "Address utilization" });
        await expect(grid.getByRole("button")).toHaveCount(cellCount);
        await expect(page.getByRole("button", { name: "Next addresses" })).toHaveCount(0);
      } finally {
        await request.delete(`/api/subnets/${id}`, { headers });
      }
    }
  });
});

test("Proxmox observations preview, bind, surface a review reason, and unbind", async ({ page, request }) => {
  const headers = { Authorization: `Bearer ${token}` };
  const connectionName = "Observation fixture connection";
  const connectionResponse = await request.post("/api/integrations/connections", {
    headers,
    data: {
      labId: "lab_home", provider: "proxmox", name: connectionName,
      baseUrl: "https://pve.example.test:8006", authKind: "api-token",
      authId: "fixture@pve!reader", authSecret: "fixture-browser-token",
    },
  });
  expect(connectionResponse.status()).toBe(201);
  const { id: connectionId } = await connectionResponse.json() as { id: string };
  let deviceId: string | undefined;
  try {
    const vm = await request.post("/api/devices", {
      headers,
      data: { labId: "lab_home", hostname: "Manual VM for observation", deviceType: "vm" },
    });
    expect(vm.status()).toBe(201);
    deviceId = (await vm.json() as { id: string }).id;
    const candidate = {
      sourceId: "aaaaaaaaaaaaaaaaaaaa", guestUid: "bbbbbbbbbbbbbbbbbbbb", registrationTime: 1_794_320_571_482,
      vmid: 101, node: "pve1", guestName: "Provider VM",
    };
    const observation = {
      ...candidate, id: "observation-fixture", connectionId, deviceId, labId: "lab_home",
      collectedAt: "2026-12-01T10:00:00.000Z", reviewReason: null,
    };
    const route = `**/api/integrations/connections/${connectionId}/proxmox-observations`;
    await page.route(route, async (r) => {
      if (r.request().method() === "GET") {
        await r.fulfill({ json: [] });
        return;
      }
      expect(r.request().postDataJSON()).toMatchObject({ ...candidate, deviceId });
      await r.fulfill({ status: 201, json: observation });
    });
    await page.route(`${route}/preview`, async (r) => {
      expect(r.request().postDataJSON()).toEqual({ vmid: 101 });
      await r.fulfill({ json: candidate });
    });
    await page.route(`${route}/${observation.id}/refresh`, (r) =>
      r.fulfill({ json: { ...observation, reviewReason: "guest-missing" } }),
    );
    await page.route(`${route}/${observation.id}`, (r) => r.fulfill({ status: 204 }));

    await authenticate(page);
    await page.goto("/imports");
    await page.getByRole("tab", { name: "Integrations", exact: true }).click();
    const connectionPanel = page.getByText(connectionName, { exact: true })
      .locator("xpath=ancestor::div[.//summary[normalize-space()='Proxmox observations']][1]");
    await connectionPanel.getByText("Proxmox observations", { exact: true }).click();
    await expect(connectionPanel.getByText("No linked Proxmox guests.")).toBeVisible();
    await connectionPanel.getByRole("textbox", { name: "Proxmox VMID" }).fill("101");
    await connectionPanel.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(connectionPanel.getByRole("status").filter({ hasText: "Provider VM" })).toBeVisible();
    await connectionPanel.getByRole("combobox", { name: "Select device" }).selectOption(deviceId);
    await connectionPanel.getByRole("button", { name: "Bind device" }).click();
    await expect(connectionPanel.getByRole("link", { name: "Manual VM for observation" }))
      .toHaveAttribute("href", `/devices/${deviceId}`);
    await connectionPanel.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(connectionPanel.getByText("The guest is missing from the Proxmox inventory.")).toBeVisible();
    await expect(connectionPanel.getByText("Provider VM · pve1")).toBeVisible();
    await connectionPanel.getByRole("button", { name: "Unbind" }).click();
    await expect(connectionPanel.getByText("No linked Proxmox guests.")).toBeVisible();
  } finally {
    await request.delete(`/api/integrations/connections/${connectionId}`, { headers });
    if (deviceId) await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});
