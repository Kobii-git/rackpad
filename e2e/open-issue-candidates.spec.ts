import {
  expect,
  test,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
async function authenticate(page: Page, request: APIRequestContext) {
  const bootstrap = (await (await request.get("/api/auth/status")).json())
    .needsBootstrap;
  const response = await request.post(
    bootstrap ? "/api/auth/bootstrap" : "/api/auth/login",
    {
      data: {
        username: "e2e-admin",
        password: "e2e-administrator-password",
        ...(bootstrap ? { displayName: "Admin", loadDemoData: true } : {}),
      },
    },
  );
  expect(response.ok()).toBeTruthy();
  const token = (await response.json()).token as string;
  await page.addInitScript((value) => {
    localStorage.setItem("rackpad.auth.token", value);
    localStorage.setItem("rackpad.language", "en");
  }, token);
  return { Authorization: `Bearer ${token}` };
}

test("device and global port editors offer the correct host bridge", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const deviceIds: string[] = [];
  async function createDevice(deviceType: string, parentDeviceId?: string) {
    const response = await request.post("/api/devices", {
      headers,
      data: {
        labId: "lab_home",
        hostname: `bridge-${deviceType}-${crypto.randomUUID()}`,
        deviceType,
        parentDeviceId,
        placement: parentDeviceId ? "virtual" : "room",
      },
    });
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    deviceIds.unshift(id);
    return id as string;
  }

  async function createBridge(hostDeviceId: string, name: string) {
    const response = await request.post("/api/virtual-switches", {
      headers, data: { hostDeviceId, name, kind: "internal" },
    });
    expect(response.status()).toBe(201);
    return (await response.json()).id as string;
  }

  try {
    const host = await createDevice("server");
    const unrelatedHost = await createDevice("server");
    const guest = await createDevice("vm", host);
    const container = await createDevice("container", host);
    const bridge = await createBridge(host, "Parent bridge");
    const unrelatedBridge = await createBridge(unrelatedHost, "Unrelated bridge");
    for (const deviceId of [guest, container, host]) {
      const port = await request.post("/api/ports", {
        headers, data: { deviceId, name: "Fixture NIC", kind: "virtual" },
      });
      expect(port.status()).toBe(201);
      const portId = (await port.json()).id as string;
      await page.goto(`/devices/${deviceId}?tab=ports`);
      await page.getByRole("row").filter({ hasText: "Fixture NIC" }).click();
      const bridgeSelector = page.getByLabel("Virtual switch / bridge");
      await expect(bridgeSelector.locator(`option[value="${unrelatedBridge}"]`)).toHaveCount(0);
      await bridgeSelector.selectOption(bridge);
      const saved = page.waitForResponse(response =>
        response.request().method() === "PATCH" && response.url().endsWith(`/api/ports/${portId}`),
      );
      await page.getByRole("button", { name: "Save port", exact: true }).click();
      expect((await saved).ok()).toBeTruthy();
      await page.goto(`/ports?deviceId=${deviceId}&portId=${portId}`);
      await expect(page.getByLabel("Virtual switch / bridge")).toHaveValue(bridge);
    }
  } finally {
    for (const id of deviceIds) await request.delete(`/api/devices/${id}`, { headers });
  }
});

test("both rows show SNMP markers and monitor actions stay inside the form", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const response = await request.post("/api/devices", {
    headers,
    data: { labId: "lab_home", hostname: `monitor-${crypto.randomUUID()}`, deviceType: "switch", placement: "room" },
  });
  expect(response.status()).toBe(201);
  const deviceId = (await response.json()).id as string;
  try {
    for (let number = 1; number <= 10; number++) {
      const port = await request.post("/api/ports", {
        headers, data: { deviceId, name: `Fixture jack ${number}`, kind: "rj45" },
      });
      expect(port.status()).toBe(201);
      const portId = (await port.json()).id as string;
      const monitor = await request.post("/api/device-monitors", {
        headers,
        data: {
          deviceId, name: `Fixture target ${number}`, type: "snmp", target: "10.234.40.2",
          portId, snmpIfIndex: number, snmpOid: `1.3.6.1.2.1.2.2.1.8.${number}`,
          enabled: number <= 2,
        },
      });
      expect(monitor.ok()).toBeTruthy();
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/devices/${deviceId}?tab=ports`);
    for (const number of [1, 2, 3, 4]) {
      const cell = page.getByRole("button", { name: new RegExp(`^Fixture jack ${number}\\b`) });
      await expect(cell).toBeVisible();
      await expect(cell.getByTitle("SNMP verified")).toHaveCount(number <= 2 ? 1 : 0);
    }

    await page.getByRole("tab", { name: "Monitoring" }).click();
    const targets = page.getByTestId("device-monitor-target");
    await expect(targets).toHaveCount(10);
    await targets.first().click();
    const editor = page.getByTestId("device-monitor-editor");
    for (const name of ["Run now", "Delete target", "Save target"]) {
      await expect(editor.getByRole("button", { name, exact: true })).toBeVisible();
    }
    const editorBox = (await editor.boundingBox())!;
    const lastTargetBox = (await targets.last().boundingBox())!;
    expect(editorBox.y + editorBox.height).toBeLessThan(lastTargetBox.y + lastTargetBox.height);

    const bindings = page.locator("details").filter({ hasText: "Review SNMP port bindings" });
    await bindings.locator("summary").click();
    await bindings.getByLabel("ifIndex").selectOption("2");
    await expect(bindings).toContainText("Fixture target 2 → Fixture jack 2");
    await bindings.getByLabel("Select a port").selectOption({ label: "Fixture jack 3" });
    await bindings.getByRole("button", { name: "Apply changes" }).click();
    await expect(bindings).toContainText("Ports · Fixture jack 3");
    await expect(bindings).toContainText("Fixture target 2 → Fixture jack 3");
    await page.reload();
    await bindings.locator("summary").click();
    await bindings.getByLabel("ifIndex").selectOption("2");
    await expect(bindings).toContainText("Fixture target 2 → Fixture jack 3");
    await bindings.getByLabel("Select a port").selectOption({ label: "None" });
    await bindings.getByRole("button", { name: "Apply changes" }).click();
    await expect(bindings).toContainText("Fixture target 2 → None");
    await expect(bindings).toContainText("Ports · None");
    await bindings.getByLabel("Select a port").selectOption({ label: "Fixture jack 4" });
    await targets.filter({ hasText: "Fixture target 2" }).click();
    page.once("dialog", dialog => dialog.accept());
    await editor.getByRole("button", { name: "Delete target" }).click();
    await expect(targets).toHaveCount(9);
    await expect(bindings.getByLabel("ifIndex")).toHaveValue("1");
    await expect(bindings.getByLabel("Select a port")).toHaveValue("");
    await expect(bindings.getByRole("button", { name: "Apply changes" })).toBeDisabled();
    await targets.first().click();
    await page.setViewportSize({ width: 390, height: 844 });
    const save = editor.getByRole("button", { name: "Save target", exact: true });
    await save.scrollIntoViewIfNeeded();
    await expect(save).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  } finally {
    await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});

test("port views distinguish observed link speed from configured capacity", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const deviceResponse = await request.post("/api/devices", {
    headers,
    data: { labId: "lab_home", hostname: `speed-${crypto.randomUUID()}`, deviceType: "switch", placement: "room" },
  });
  expect(deviceResponse.status()).toBe(201);
  const deviceId = (await deviceResponse.json()).id as string;
  try {
    const port = await request.post("/api/ports", {
      headers, data: { deviceId, name: "Speed fixture", kind: "rj45", linkState: "up", speed: "2.5G" },
    });
    expect(port.status()).toBe(201);
    const portId = (await port.json()).id as string;
    const monitor = await request.post("/api/device-monitors", {
      headers,
      data: {
        deviceId, name: "Fixture link", type: "snmp", target: "10.234.40.2", portId,
        snmpOid: "1.3.6.1.2.1.2.2.1.8.11", snmpIfIndex: 11, enabled: true,
      },
    });
    expect(monitor.ok()).toBeTruthy();
    const monitorId = (await monitor.json()).id as string;

    const checkedAt = "2026-12-26T12:00:00.000Z";
    let observedLinkSpeedMbps: number | null = 1000;
    await page.route("**/api/device-monitors", async route => {
      const response = await route.fetch();
      const monitors = await response.json() as Array<{ id: string }>;
      await route.fulfill({
        response,
        json: monitors.map(entry => entry.id === monitorId
          ? { ...entry, lastCheckAt: checkedAt, observedLinkSpeedMbps }
          : entry),
      });
    });

    for (const url of [`/devices/${deviceId}?tab=ports`, `/ports?deviceId=${deviceId}`]) {
      await page.goto(url);
      const gridPort = page.getByRole("button", { name: /^Speed fixture\b/ });
      await expect(gridPort).toContainText("2.5G");
      await expect(gridPort).toContainText("SNMP 1 Gbps");
      const row = page.getByRole("row").filter({ hasText: "Speed fixture" });
      await expect(row).toContainText("Capacity 2.5G");
      await expect(row).toContainText("Observed link speed 1 Gbps");
      await expect(row.locator("time")).toHaveAttribute("datetime", checkedAt);
      await gridPort.hover();
      await expect(page.getByRole("tooltip")).toContainText("Observed link speed 1 Gbps");
    }

    observedLinkSpeedMbps = null;
    await page.reload();
    const row = page.getByRole("row").filter({ hasText: "Speed fixture" });
    await expect(row).toContainText("Capacity 2.5G");
    await expect(row).not.toContainText("Observed link speed");
    await expect(page.getByRole("button", { name: /^Speed fixture\b/ })).not.toContainText("1 Gbps");
  } finally {
    await request.delete(`/api/devices/${deviceId}`, { headers });
  }
});

test("storage observations show stale disks, mapping controls and distinct manual inventory", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const response = await request.post("/api/devices", {
    headers, data: { labId: "lab_home", hostname: "fixture-nas", deviceType: "storage" },
  });
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  try {
    const row = { deviceId: id, endpoint: "https://nas.example.test/graphql", enabled: true, hasKey: true,
      attemptedAt: "2026-10-10T10:45:00Z", observedAt: "2026-10-10T09:45:00Z", stale: true, failed: true,
      snapshot: { host: "fixture-nas", version: "7", state: "STARTED", health: "degraded",
        parity: { state: "FAILED", errors: 3 }, pools: [{ name: "cache", disks: ["one"], health: "degraded", datasets: [] }],
        disks: [{ key: "one", bay: "disk1", device: "sdb", role: "cache", model: "Example drive",
          serial: "observed-serial", capacityBytes: 1000000000, smart: "FAILED", temperatureC: 42,
          state: "DISK_OK", health: "failed", driveId: null, manual: false }] } };
    await page.route("**/api/storage/observations/lab_home", route => route.fulfill({ json: [row] }));
    await page.route("**/api/storage/observations/lab_home/*/mapping", route => {
      expect(route.request().postDataJSON()).toEqual({ diskKey: "one", driveId: null, automatic: false });
      row.snapshot.disks[0].manual = true;
      return route.fulfill({ status: 204 });
    });
    await page.goto("/storage");
    const panel = page.getByTestId("storage-health");
    await expect(panel).toContainText("Needs attention");
    await expect(panel).toContainText("Stale");
    await expect(panel).toContainText("observed-serial");
    await expect(panel.getByLabel("API key", { exact: false }).first()).toHaveValue("");
    await panel.getByRole("combobox", { name: "disk1" }).selectOption({ label: "Unassigned" });
    await expect.poll(() => row.snapshot.disks[0].manual).toBe(true);
    await page.reload();
    await expect(panel.getByRole("combobox", { name: "disk1" })).toHaveValue("");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.goto("/storage?tab=drives");
    await expect(page.getByText("observed-serial")).toHaveCount(0);
  } finally {
    await request.delete("/api/devices/" + id, { headers });
  }
});

test("Docker auto-import host can be selected and cleared on a saved source", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const response = await request.post("/api/devices", {
    headers,
    data: { labId: "lab_home", hostname: "scheduled-docker-test-host", deviceType: "server" },
  });
  expect(response.status()).toBe(201);
  const host = await response.json() as { id: string };
  const source = {
    id: "e2e-docker-source", labId: "lab_home", name: "Fixture Docker source",
    endpoint: "https://docker.example.test", hasToken: false, enabled: true, verifyTls: true,
    autoImportHostDeviceId: null as string | null,
    inventoryOptions: { allow: [] as string[], ignore: [] as string[], observeNetwork: false },
    lastSyncMessage: "Synced 1 container(s), 1 recreated, 1 imported, 0 missing, 0 skipped.",
  };
  const saved: Array<string | null> = [];
  try {
    await page.route("**/api/imports/docker/sources?*", route => route.fulfill({ json: [source] }));
    await page.route(`**/api/imports/docker/sources/${source.id}`, async route => {
      expect(route.request().method()).toBe("PATCH");
      const patch = route.request().postDataJSON();
      if (patch.inventoryOptions) source.inventoryOptions = patch.inventoryOptions;
      else {
        source.autoImportHostDeviceId = patch.autoImportHostDeviceId;
        saved.push(source.autoImportHostDeviceId);
      }
      await route.fulfill({ json: source });
    });
    await page.goto("/imports");
    const control = page.getByLabel("Auto-import host");
    await expect(control).toHaveValue("");
    await expect(page.getByText(source.lastSyncMessage)).toBeVisible();
    await control.selectOption(host.id);
    await expect.poll(() => saved).toEqual([host.id]);
    await expect(control).toBeEnabled();
    await expect(control).toHaveValue(host.id);
    await control.selectOption("");
    await expect.poll(() => saved).toEqual([host.id, null]);
    await expect(control).toHaveValue("");
    await page.getByText("Filters · Network", { exact: true }).click();
    await page.getByLabel("Allow names").fill("app-*, db");
    await page.getByLabel("Ignore names").fill("app-test");
    await page.getByLabel("Record IP addresses and port mappings").check();
    await page.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect.poll(() => source.inventoryOptions).toEqual({ allow: ["app-*", "db"], ignore: ["app-test"], observeNetwork: true });
    await page.reload();
    await page.getByText("Filters · Network", { exact: true }).click();
    await expect(page.getByLabel("Ignore names")).toHaveValue("app-test");
    await expect(page.getByLabel("Record IP addresses and port mappings")).toBeChecked();
  } finally {
    await request.delete(`/api/devices/${host.id}`, { headers });
  }
});

test("Docker stacks group containers by host and saved source in Compute", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const ids: string[] = [];
  const createDevice = async (
    hostname: string,
    deviceType: string,
    parentDeviceId?: string,
  ) => {
    const response = await request.post("/api/devices", {
      headers,
      data: { labId: "lab_home", hostname, deviceType, parentDeviceId,
        placement: parentDeviceId ? "virtual" : undefined },
    });
    expect(response.status(), await response.text()).toBe(201);
    const { id } = await response.json() as { id: string };
    ids.push(id);
    return id;
  };

  try {
    const host = await createDevice("stack-fixture-host", "server");
    const otherHost = await createDevice("stack-fixture-host-two", "server");
    const web = await createDevice("shop-web-1", "container", host);
    const db = await createDevice("shop-db-1", "container", host);
    const worker = await createDevice("shop-worker-1", "container", host);
    const proxy = await createDevice("shop-proxy-1", "container", host);
    const cache = await createDevice("shop-cache-1", "container", otherHost);
    await createDevice("fixture-standalone", "container", host);
    await page.route("**/api/imports/docker/stacks?labId=lab_home", route => route.fulfill({
      json: [
        { deviceId: web, sourceId: "docker-a", sourceName: "Engine A", kind: "compose", name: "shop" },
        { deviceId: db, sourceId: "docker-a", sourceName: "Engine A", kind: "compose", name: "shop" },
        { deviceId: worker, sourceId: "docker-b", sourceName: "Engine B", kind: "compose", name: "shop" },
        { deviceId: proxy, sourceId: "docker-a", sourceName: "Engine A", kind: "swarm", name: "shop" },
        { deviceId: cache, sourceId: "docker-a", sourceName: "Engine A", kind: "compose", name: "shop" },
      ],
    }));

    await page.goto("/compute");
    const stack = page.getByRole("region", { name: "shop", exact: true });
    await expect(stack).toHaveCount(4);
    const project = stack.filter({ has: page.getByRole("link", { name: "shop-web-1" }) });
    await expect(project.getByRole("link", { name: "shop-db-1" })).toBeVisible();
    await expect(project.getByRole("link")).toHaveCount(2);
    await expect(stack.filter({ hasText: "Docker Compose · Engine B" }).getByRole("link", { name: "shop-worker-1" })).toBeVisible();
    await expect(stack.filter({ hasText: "Docker Swarm · Engine A" }).getByRole("link", { name: "shop-proxy-1" })).toBeVisible();
    await expect(page.getByRole("link", { name: "fixture-standalone" })).toBeVisible();
    await expect(stack.getByRole("link", { name: "fixture-standalone" })).toHaveCount(0);

    await page.goto(`/devices/${host}?tab=compute`);
    const panel = page.getByTestId("device-compute-panel");
    await expect(panel.getByRole("region", { name: "shop", exact: true })).toHaveCount(3);
    await expect(panel.getByRole("link", { name: "shop-web-1" })).toHaveAttribute("href", `/devices/${web}`);
    await expect(panel.getByRole("link", { name: "shop-cache-1" })).toHaveCount(0);
    await expect(panel.getByRole("link", { name: "fixture-standalone" })).toBeVisible();
  } finally {
    for (const id of ids.reverse()) await request.delete(`/api/devices/${id}`, { headers });
  }
});

test("template naming makes built-in duplication and custom rename discoverable", async ({
  page,
  request,
}) => {
  const headers = await authenticate(page, request);
  await page.addInitScript(() => Object.defineProperty(globalThis.crypto, "randomUUID", {value: undefined, configurable:true}));
  const templates = (
    await (await request.get("/api/hardware-templates", { headers })).json()
  ).templates as Array<{ id: string; name: string; builtIn: boolean }>;
  const original = templates.find((item) => item.builtIn)!;
  expect(original).toBeTruthy();
  const ids: string[] = [];
  try {
    await page.goto("/admin/device-types");
    const builder = page.getByTestId("hardware-template-builder");
    const selector = builder.getByRole("combobox", {
      name: "Templates",
      exact: true,
    });
    const name = builder.getByRole("textbox", {
      name: "Template name",
      exact: true,
    });
    await selector.selectOption(original.id);
    await expect(name).toBeDisabled();
    await expect(
      builder.getByText(
        "Built-in templates are read-only. Duplicate to customize the name and layout.",
      ),
    ).toBeVisible();
    const duplicate = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/duplicate"),
    );
    await builder
      .getByRole("button", { name: "Duplicate to customize", exact: true })
      .click();
    const copy = await (await duplicate).json();
    ids.push(copy.id);
    await expect(name).toBeFocused();
    await expect(name).toBeEnabled();
    await selector.selectOption(original.id);
    const secondDuplicate = page.waitForResponse(response => response.request().method() === "POST" && response.url().includes("/duplicate"));
    await builder.getByRole("button", { name: "Duplicate to customize", exact: true }).click();
    const secondCopy = await (await secondDuplicate).json();
    ids.push(secondCopy.id);
    expect(secondCopy.id).not.toBe(copy.id);
    expect(secondCopy.name.toLowerCase()).not.toBe(copy.name.toLowerCase());
    expect(secondCopy.deviceTypes).toEqual(copy.deviceTypes);
    await selector.selectOption(copy.id);
    await name.fill("5-port switch");
    await builder
      .getByRole("button", { name: "Save template", exact: true })
      .click();
    await expect(selector).toHaveValue(copy.id);
    await page.reload();
    await selector.selectOption(copy.id);
    await expect(name).toHaveValue("5-port switch");
    const unchanged = (
      await (await request.get("/api/hardware-templates", { headers })).json()
    ).templates.find((item: { id: string }) => item.id === original.id);
    expect(unchanged.name).toBe(original.name);
    await selector.selectOption(secondCopy.id);
    await name.fill("Independent switch");
    await builder.getByRole("button", { name: "Save template", exact: true }).click();
    await page.reload();
    await selector.selectOption(secondCopy.id);
    await expect(name).toHaveValue("Independent switch");
    await selector.selectOption(copy.id);
    await expect(name).toHaveValue("5-port switch");
    await selector.selectOption(original.id);
    await page.route("**/api/hardware-templates/*/duplicate", route => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Fixture duplicate conflict" }) }));
    await builder.getByRole("button", { name: "Duplicate to customize", exact: true }).click();
    await expect(builder.getByRole("alert")).toContainText("Fixture duplicate conflict");
    await expect(selector).toHaveValue(original.id);
    await expect(name).toHaveValue(original.name);
    await page.unroute("**/api/hardware-templates/*/duplicate");
    await selector.selectOption("__new_hardware_template__");
    await builder
      .getByRole("combobox", { name: "Starting layout", exact: true })
      .selectOption("switch-8");
    await name.fill("Custom five-port switch");
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/hardware-templates"),
    );
    await builder
      .getByRole("button", { name: "Save template", exact: true })
      .click();
    const created = await (await saved).json();
    ids.push(created.id);
    await page.reload();
    await selector.selectOption(created.id);
    await expect(name).toHaveValue("Custom five-port switch");
  } finally {
    for (const id of ids)
      await request.delete(`/api/hardware-templates/${id}`, { headers });
  }
});

test("service network ports and safe navigation persist independently of physical ports", async ({
  page,
  request,
}) => {
  const headers = await authenticate(page, request);
  const deviceResponse = await request.post("/api/devices", {
    headers,
    data: {
      labId: "lab_home",
      hostname: `service-fixture-${Date.now()}`,
      deviceType: "server",
    },
  });
  expect(deviceResponse.ok()).toBeTruthy();
  const device = await deviceResponse.json();
  try {
    const port = await (
      await request.post("/api/ports", {
        headers,
        data: { deviceId: device.id, name: "eth0", kind: "rj45" },
      })
    ).json();
    await page.goto(`/devices/${device.id}?tab=services`);
    const panel = page.getByRole("tabpanel", { name: /^Services/ });
    await panel
      .getByRole("textbox", { name: "Name", exact: true })
      .fill("Control panel");
    await panel
      .getByRole("combobox", { name: "Physical port", exact: true })
      .selectOption(port.id);
    await panel
      .getByRole("spinbutton", { name: "Network port", exact: true })
      .fill("3000");
    await panel
      .getByRole("textbox", { name: "URL", exact: true })
      .fill("https://service.example.test:3000/health");
    const create = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/device-services"),
    );
    await panel
      .getByRole("button", { name: "Create service", exact: true })
      .click();
    const service = await (await create).json();
    const summary = panel.getByTestId("service-summary");
    await expect(summary).toContainText("TCP 3000");
    const link = summary.getByRole("link", {
      name: "Open service Control panel",
      exact: true,
    });
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await page
      .context()
      .route("https://service.example.test:3000/**", (route) =>
        route.fulfill({ body: "Fixture service" }),
      );
    await link.focus();
    const opened = page.waitForEvent("popup");
    await page.keyboard.press("Enter");
    const popup = await opened;
    await popup.waitForLoadState();
    expect(popup.url()).toBe("https://service.example.test:3000/health");
    expect(await popup.evaluate(() => window.opener === null)).toBeTruthy();
    await popup.close();
    await panel
      .getByRole("combobox", { name: "Transport protocol", exact: true })
      .selectOption("udp");
    await panel
      .getByRole("spinbutton", { name: "Network port", exact: true })
      .fill("53");
    const patch = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(service.id),
    );
    await panel
      .getByRole("button", { name: "Save service", exact: true })
      .click();
    await patch;
    await page.reload();
    await expect(summary).toContainText("UDP 53");
    await expect(
      panel.getByRole("combobox", { name: "Physical port", exact: true }),
    ).toHaveValue(port.id);
    await panel
      .getByRole("spinbutton", { name: "Network port", exact: true })
      .fill("65536");
    await panel
      .getByRole("button", { name: "Save service", exact: true })
      .click();
    await expect(
      panel.getByText("Network port must be an integer from 1 to 65535."),
    ).toBeVisible();
    await panel
      .getByRole("spinbutton", { name: "Network port", exact: true })
      .fill("");
    await panel
      .getByRole("textbox", { name: "URL", exact: true })
      .fill("javascript:alert(1)");
    const cleared = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(service.id),
    );
    await panel
      .getByRole("button", { name: "Save service", exact: true })
      .click();
    await cleared;
    await expect(summary.getByRole("link")).toHaveCount(0);
    await expect(summary).toContainText("javascript:alert(1)");
    const stored = await (
      await request.get(`/api/device-services/${service.id}`, { headers })
    ).json();
    expect(stored.networkPort).toBeNull();
    expect(stored.transportProtocol).toBeNull();
    expect(stored.portId).toBe(port.id);
    const scan = await new AxeBuilder({ page })
      .include('[role="tabpanel"]')
      .analyze();
    expect(scan.violations).toEqual([]);
  } finally {
    await request.delete(`/api/devices/${device.id}`, { headers });
  }
});

test("SMTP diagnostics are localized and the TLS switch preserves the configured port", async ({
  page,
  request,
}) => {
  await authenticate(page, request);
  await page.addInitScript(() =>
    localStorage.setItem("rackpad.language", "fr"),
  );
  await page.route("**/api/admin/alert-settings/test", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        code: "smtp_tls",
        error:
          "SMTP TLS verification failed. Check the certificate, hostname and TLS mode.",
      }),
    }),
  );
  await page.goto("/admin");
  const port = page.getByRole("spinbutton", { name: "Port SMTP", exact: true });
  await expect(port).toBeEnabled();
  const original = await port.inputValue();
  const secure = page.getByRole("checkbox", {
    name: "TLS implicite",
    exact: true,
  });
  await secure.check();
  await expect(port).toHaveValue(original);
  await secure.uncheck();
  await expect(port).toHaveValue(original);
  await page
    .getByRole("button", { name: "Envoyer le test", exact: true })
    .click();
  await expect(
    page.getByText(
      "Échec de vérification TLS SMTP. Vérifiez le certificat, le nom d’hôte et le mode TLS.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "SMTP TLS verification failed. Check the certificate, hostname and TLS mode.",
      { exact: true },
    ),
  ).toHaveCount(0);
});


test("ntfy token is write-only and partial delivery warns without hiding success", async ({page, request}) => {
  const headers = await authenticate(page, request);
  try {
    await page.goto("/admin");
    const url = page.getByRole("textbox", {name: "ntfy topic URL", exact:true});
    const token = page.getByLabel("ntfy access token", {exact:true});
    await url.fill("https://ntfy.example.test/fixture");
    await token.fill("synthetic-browser-private-token");
    const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/alert-settings"));
    await page.getByRole("button", {name:"Save notifications",exact:true}).click();
    const result=await (await saved).json();
    expect(result.ntfyTokenConfigured).toBe(true);
    expect(JSON.stringify(result)).not.toContain("synthetic-browser-private-token");
    await expect(token).toHaveValue("");
    await page.reload();
    await expect(token).toHaveValue("");
    await expect(url).toHaveValue("https://ntfy.example.test/fixture");
    await page.route("**/api/admin/alert-settings/test",route=>route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({delivered:true,channels:[{channel:"email",delivered:true},{channel:"ntfy",delivered:false,code:"ntfy_rejection"}]})}));
    await page.getByRole("button",{name:"Send test",exact:true}).click();
    await expect(page.getByText("Delivered via email.",{exact:true})).toBeVisible();
    await expect(page.getByRole("status")).toContainText("Failed channels: ntfy.");
    await page.getByTestId("ntfy-settings").getByRole("button", {name:"Delete",exact:true}).click();
    const cleared = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/alert-settings"));
    await page.getByRole("button",{name:"Save notifications",exact:true}).click();
    expect((await cleared).ok()).toBeTruthy();
    await page.reload();
    const configuration=await (await request.get("/api/admin/alert-settings",{headers})).json();
    expect(configuration.ntfyTokenConfigured).toBe(false);
    await expect(url).toHaveValue("https://ntfy.example.test/fixture");
    expect((await new AxeBuilder({page}).include('[data-testid="ntfy-settings"]').analyze()).violations).toEqual([]);
  } finally {
    await request.put("/api/admin/alert-settings",{headers,data:{enabled:false,ntfyTopicUrl:null,ntfyToken:null}});
  }
});

test("MCP token UI revokes, creates again and survives failed refreshes", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  await page.goto("/mcp");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  const create = page.getByRole("button", { name: "Create", exact: true });
  const tokenName = `Token lifecycle ${Date.now()}`;
  const ids: string[] = [];
  try {
    await name.fill(tokenName);
    await page.getByRole("checkbox", { name: "Home Lab", exact: true }).check();
    for (let iteration = 0; iteration < 2; iteration++) {
      const response = page.waitForResponse(response => response.url().endsWith("/api/mcp-tokens") && response.request().method() === "POST");
      await create.click();
      const issued = await (await response).json();
      ids.push(issued.id);
      await expect(page.getByTestId("mcp-issued-token")).toBeVisible();
      const row = page.getByTestId("mcp-token-row").filter({ hasText: tokenName });
      await row.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect(page.getByTestId("mcp-issued-token")).toHaveCount(0);
      const denied = await request.post("/api/mcp", { headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" }, data: { jsonrpc: "2.0", id: 1, method: "ping" } });
      expect(denied.status()).toBe(process.env.MCP_ENABLED === "1" ? 401 : 404);
      await name.fill(tokenName);
      await expect(create).toBeEnabled();
    }
    await page.reload();
    await expect(page.getByTestId("mcp-token-row").filter({ hasText: tokenName })).toHaveCount(0);
    await page.getByRole("checkbox", { name: "History", exact: true }).check();
    const history = page.getByTestId("mcp-token-row").filter({ hasText: tokenName });
    await expect(history).toHaveCount(2);
    await expect(history.first()).toContainText("Revoked");
    await page.route("**/api/mcp-proposals", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Fixture proposals failure" }) }));
    await page.route("**/api/mcp-tokens", route => route.request().method() === "POST" ? route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Fixture creation failure" }) }) : route.continue());
    await name.fill(`${tokenName} replacement`);
    await page.getByRole("checkbox", { name: "Home Lab", exact: true }).check();
    await create.click();
    await expect(page.getByRole("alert")).toContainText("Fixture creation failure");
    await expect(create).toBeEnabled();
    await page.unroute("**/api/mcp-tokens");
    const replacementResponse = page.waitForResponse(response => response.url().endsWith("/api/mcp-tokens") && response.request().method() === "POST");
    await create.click();
    const replacement = await (await replacementResponse).json();
    ids.push(replacement.id);
    await expect(page.getByTestId("mcp-token-row").filter({ hasText: `${tokenName} replacement` })).toHaveCount(1);
  } finally {
    for (const id of ids) await request.delete(`/api/mcp-tokens/${id}`, { headers });
  }
});

test("host networking imports management IP and adapters idempotently without changing cables", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const suffix = Date.now();
  const subnet = await request.post("/api/subnets", { headers, data: { labId: "lab_home", cidr: "10.234.50.0/24", name: `Host import ${suffix}` } });
  expect(subnet.ok()).toBeTruthy();
  const subnetId = (await subnet.json()).id;
  const host = await (await request.post("/api/devices", { headers, data: { labId: "lab_home", hostname: `pve-import-${suffix}`, deviceType: "server" } })).json();
  const peer = await (await request.post("/api/devices", { headers, data: { labId: "lab_home", hostname: `peer-${suffix}`, deviceType: "switch" } })).json();
  const original = await (await request.post("/api/ports", { headers, data: { deviceId: host.id, name: "eno1", kind: "sfp_plus", macAddress: "02:00:00:00:55:01", position: 1 } })).json();
  const peerPort = await (await request.post("/api/ports", { headers, data: { deviceId: peer.id, name: "test", kind: "sfp_plus", position: 1 } })).json();
  const linkResponse = await request.post("/api/port-links", { headers, data: { fromPortId: original.id, toPortId: peerPort.id } });
  expect(linkResponse.ok(), await linkResponse.text()).toBeTruthy();
  const link = await linkResponse.json();
  const payload = { schema: "rackpad.proxmox.inventory.v1", provider: "proxmox", host: { computerName: host.hostname, hostIpAddresses: ["10.234.50.5"] }, switches: [{ name: "vmbr0", kind: "external" }], hostAdapters: [
    { name: "eno1", macAddress: "02:00:00:00:55:01", status: "UP", linkSpeed: "10000 Mb/s", ipAddresses: [] },
    { name: "vmbr0", macAddress: "02:00:00:00:55:01", status: "UP", mtu: 9000, ipAddresses: ["10.234.50.5", "10.234.50.6"] },
  ], vms: [] };
  try {
    await page.goto("/imports");
    await page.getByLabel("Choose import JSON").setInputFiles({ name: "proxmox.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)) });
    await page.getByRole("combobox", { name: "Management IP", exact: true }).selectOption("10.234.50.5");
    await expect(page.getByTestId("host-adapter-preview").getByRole("checkbox")).toHaveCount(2);
    for (let iteration = 0; iteration < 2; iteration++) {
      await page.getByRole("button", { name: "Import selected", exact: true }).click();
      await expect(page.getByRole("button", { name: "Import selected", exact: true })).toBeEnabled();
      await expect.poll(async () => (await (await request.get(`/api/devices/${host.id}`, { headers })).json()).managementIp).toBe("10.234.50.5");
      const ports = await (await request.get(`/api/ports?deviceId=${host.id}`, { headers })).json() as Array<{ id: string; name: string; kind: string; macAddress: string }>;
      expect(ports).toHaveLength(2);
      expect(ports.find(port => port.name === "eno1")).toMatchObject({ id: original.id, kind: "sfp_plus", macAddress: "02:00:00:00:55:01" });
      const bridge = ports.find(port => port.name === "vmbr0");
      expect(bridge).toMatchObject({kind: "virtual", mtu: 9000});
      const assignments = await (await request.get(`/api/ip-assignments?deviceId=${host.id}`, {headers})).json();
      expect(assignments).toMatchObject([
        {ipAddress: "10.234.50.5", portId: bridge!.id},
        {ipAddress: "10.234.50.6", portId: bridge!.id},
      ]);
      expect((await (await request.get("/api/port-links", { headers })).json()).find((item: { id: string }) => item.id === link.id)).toMatchObject({ fromPortId: original.id, toPortId: peerPort.id });
      await page.reload();
      await page.getByLabel("Choose import JSON").setInputFiles({ name: "proxmox.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)) });
    }
    const conflicting = { ...payload, hostAdapters: [{ ...payload.hostAdapters[0], macAddress: "02:00:00:00:55:09" }, payload.hostAdapters[1]] };
    await page.getByLabel("Choose import JSON").setInputFiles({ name: "conflict.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(conflicting)) });
    await expect(page.getByTestId("host-adapter-preview")).toContainText("Ambiguous adapter match.");
    await page.getByRole("button", { name: "Import selected", exact: true }).click();
    await expect(page.getByText(/Skipped.*eno1: Ambiguous adapter match/)).toBeVisible();
  } finally {
    await request.delete(`/api/port-links/${link.id}`, { headers });
    await request.delete(`/api/devices/${host.id}`, { headers });
    await request.delete(`/api/devices/${peer.id}`, { headers });
    await request.delete(`/api/subnets/${subnetId}`, { headers });
  }
});

test("host networking respects import switches and reports blocked IPs and partial port failures", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const subnetResponse = await request.post("/api/subnets", { headers, data: { labId: "lab_home", cidr: "10.234.60.0/24", name: "Host network choices" } });
  expect(subnetResponse.ok()).toBeTruthy();
  const subnet = await subnetResponse.json();
  const hostname = `hyperv-import-${Date.now()}`;
  const payload = { schema: "rackpad.hyperv.inventory.v1", provider: "hyperv", host: { computerName: hostname, hostIpAddresses: ["10.234.60.5", "10.234.60.6", "10.235.99.5"] }, hostAdapters: [{ name: "failed0", status: "up" }, { name: "ok0", status: "up" }], switches: [], vms: [] };
  let hostId: string | undefined;
  try {
    await page.goto("/imports");
    await page.getByLabel("Choose import JSON").setInputFiles({ name: "hyperv.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)) });
    const management = page.getByRole("combobox", { name: "Management IP", exact: true });
    await expect(management).toHaveValue("");
    await expect(management.getByRole("option", { name: /10.235.99.5.*Document a subnet/ })).toHaveAttribute("disabled", "");
    await management.selectOption("10.234.60.5");
    const importButton = page.getByRole("button", { name: "Import selected", exact: true });
    await page.getByRole("checkbox", { name: /^Host record/ }).uncheck();
    await importButton.click();
    await expect(importButton).toBeEnabled();
    expect((await (await request.get("/api/devices?labId=lab_home", { headers })).json()).some((device: { hostname: string }) => device.hostname === hostname)).toBe(false);
    await page.getByRole("checkbox", { name: /^Host record/ }).check();
    await page.getByRole("checkbox", { name: /^IPs Set management/ }).uncheck();
    await page.getByRole("checkbox", { name: /^Ports Import host/ }).uncheck();
    await importButton.click();
    await expect(importButton).toBeEnabled();
    const host = (await (await request.get("/api/devices?labId=lab_home", { headers })).json()).find((device: { hostname: string }) => device.hostname === hostname);
    expect(host).toBeTruthy();
    hostId = host.id;
    expect(host.managementIp).toBeFalsy();
    expect(await (await request.get(`/api/ports?deviceId=${host.id}`, { headers })).json()).toHaveLength(0);
    await page.getByRole("checkbox", { name: /^IPs Set management/ }).check();
    await page.getByRole("checkbox", { name: /^Ports Import host/ }).check();
    await page.route("**/api/ports", route => route.request().method() === "POST" && route.request().postDataJSON()?.name === "failed0"
      ? route.fulfill({ status: 503, json: { error: "Fixture port unavailable" } }) : route.continue());
    await importButton.click();
    await expect(page.getByText(/Failed.*failed0: Fixture port unavailable/)).toBeVisible();
    await expect(importButton).toBeEnabled();
    expect((await (await request.get(`/api/devices/${host.id}`, { headers })).json()).managementIp).toBe("10.234.60.5");
    expect(await (await request.get(`/api/ports?deviceId=${host.id}`, { headers })).json()).toMatchObject([{ name: "ok0" }]);
  } finally {
    if (hostId) await request.delete(`/api/devices/${hostId}`, { headers });
    await request.delete(`/api/subnets/${subnet.id}`, { headers });
  }
});

test("host networking skips technical management IPs while retaining hosts adapters and guests", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const response = await request.post("/api/subnets", { headers, data: { labId: "lab_home", cidr: "10.234.70.0/24", name: "Technical host addresses", gateway: "10.234.70.1", dnsServers: ["10.234.70.2"] } });
  expect(response.ok()).toBeTruthy();
  const subnet = await response.json();
  const hostname = `technical-host-${Date.now()}`;
  const guestname = `${hostname}-guest`;
  const payload = { schema: "rackpad.proxmox.inventory.v1", provider: "proxmox", host: { computerName: hostname, hostIpAddresses: ["10.234.70.1", "10.234.70.2"] }, hostAdapters: [{ name: "eno1", status: "up" }], switches: [],
    vms: [{ id: "qemu/970", vmid: 970, kind: "qemu", name: guestname, state: "running", processorCount: 2, memoryStartupGb: 2, storageGb: 20,
      guest: { kvpAvailable: true }, networkAdapters: [{ name: "net0", mtu: 1450, ipAddresses: ["10.234.70.20", "10.234.70.21"] }] }] };
  const ids: string[] = [];
  try {
    await page.goto("/imports");
    const upload = () => page.getByLabel("Choose import JSON").setInputFiles({ name: "technical-host.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)) });
    await upload();
    const management = page.getByRole("combobox", { name: "Management IP", exact: true });
    await expect(management).toHaveValue("");
    for (const ip of ["10.234.70.1", "10.234.70.2"])
      await expect(management.getByRole("option", { name: `${ip} (IPAM technical address)`, exact: true })).toHaveAttribute("disabled", "");
    const importButton = page.getByRole("button", { name: "Import selected", exact: true });
    await importButton.click();
    await expect(importButton).toBeEnabled();
    const devices = await (await request.get("/api/devices?labId=lab_home", { headers })).json() as Array<{ id: string; hostname: string; managementIp: string | null; parentDeviceId: string | null }>;
    const host = devices.find(device => device.hostname === hostname)!;
    const guest = devices.find(device => device.hostname === guestname)!;
    expect(host).toBeTruthy();
    expect(guest).toBeTruthy();
    ids.push(host.id, guest.id);
    expect(host.managementIp).toBeFalsy();
    expect(guest.parentDeviceId).toBe(host.id);
    expect(await (await request.get(`/api/ports?deviceId=${host.id}`, { headers })).json()).toMatchObject([{ name: "eno1" }]);
    const update = await request.patch(`/api/devices/${host.id}`, { headers, data: { managementIp: "10.234.70.10" } });
    expect(update.ok()).toBeTruthy();
    await page.reload();
    await upload();
    await expect(management).toHaveValue("10.234.70.10");
    await expect(page.getByText("Guest agent: Active", { exact: true })).toBeVisible();
    await importButton.click();
    await expect(importButton).toBeEnabled();
    expect((await (await request.get(`/api/devices/${host.id}`, { headers })).json()).managementIp).toBe("10.234.70.10");
    expect(await (await request.get(`/api/ports?deviceId=${host.id}`, { headers })).json()).toHaveLength(1);
    const guestPorts = await (await request.get(`/api/ports?deviceId=${guest.id}`, { headers })).json();
    expect(guestPorts).toMatchObject([{ name: "net0", mtu: 1450 }]);
    const ips = await (await request.get(`/api/ip-assignments?deviceId=${guest.id}`, { headers })).json();
    expect(ips).toHaveLength(2);
    for (const ipAddress of ["10.234.70.20", "10.234.70.21"])
      expect(ips).toContainEqual(expect.objectContaining({ ipAddress, portId: guestPorts[0].id }));
    await page.goto("/devices");
    await page.getByRole("combobox", { name: "Host", exact: true }).selectOption(host.id);
    await expect(page.getByText(guestname, { exact: true }).first()).toBeVisible();
  } finally {
    for (const id of ids.reverse()) await request.delete(`/api/devices/${id}`, { headers });
    await request.delete(`/api/subnets/${subnet.id}`, { headers });
  }
});

test("multiple port addresses and a reserved discovery exclusion persist in Networks", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const labId = "lab_home";
  const subnet = await (await request.post("/api/subnets", {
    headers, data: { labId, cidr: "10.234.80.0/24", name: "Port addresses" },
  })).json();
  const device = await (await request.post("/api/devices", {
    headers,
    data: { labId, hostname: "port-addresses", deviceType: "server", managementIp: "10.234.80.9" },
  })).json();
  const port = await (await request.post("/api/ports", {
    headers, data: { deviceId: device.id, name: "eno-test", kind: "rj45", position: 1 },
  })).json();
  const assignments = async () => (await request.get(`/api/ip-assignments?subnetId=${subnet.id}`, { headers })).json();
  try {
    expect(port.id).toBeTruthy();
    for (const ipAddress of ["10.234.80.5", "10.234.80.6"]) {
      await page.goto(`/devices/${device.id}?tab=ports`);
      await page.getByRole("textbox", { name: "IP address", exact: true }).fill(ipAddress);
      await page.getByRole("button", { name: "Assign address", exact: true }).click();
      await page.getByRole("button", { name: "Assign IP", exact: true }).click();
      await expect.poll(assignments).toContainEqual(expect.objectContaining({ ipAddress, portId: port.id }));
    }
    const secondPort = await request.post("/api/ports", {
      headers, data: { deviceId: device.id, name: "eno-idle", kind: "rj45", position: 2 },
    });
    expect(secondPort.status()).toBe(201);
    const { id: secondPortId } = (await secondPort.json()) as { id: string };

    await page.goto(`/devices/${device.id}?tab=ports`);
    await expect(page.getByRole("columnheader", { name: "IP addresses" })).toBeVisible();
    const addressedRow = page.getByRole("row").filter({ hasText: "eno-test" });
    const idleRow = page.getByRole("row").filter({ hasText: "eno-idle" });
    await expect(addressedRow).toContainText("10.234.80.5");
    await expect(addressedRow).toContainText("10.234.80.6");
    await expect(addressedRow).not.toContainText("10.234.80.9");
    await expect(idleRow).toContainText("Unassigned");

    const portOnly = await request.post("/api/ip-assignments", {
      headers,
      data: {
        subnetId: subnet.id, ipAddress: "10.234.80.8",
        assignmentType: "interface", portId: secondPortId,
      },
    });
    expect(portOnly.status()).toBe(201);
    await page.reload();
    await expect(idleRow).toContainText("10.234.80.8");
    await expect(idleRow).not.toContainText("Unassigned");

    await page.goto(`/ports?deviceId=${device.id}&portId=${port.id}`);
    const properties = page.getByTestId("port-assigned-addresses");
    await expect(properties).toContainText("10.234.80.5");
    await expect(properties).toContainText("10.234.80.6");
    await expect(properties).not.toContainText("10.234.80.8");
    await expect(idleRow).toContainText("10.234.80.8");

    await page.goto(`/networks?subnetId=${subnet.id}`);
    await expect(page.getByText("eno-test", { exact: true })).toHaveCount(2);
    await expect(page.getByRole("group", { name: "Address utilization" }).getByRole("button")).toHaveCount(256);
    await page.getByRole("button", { name: "Allocate", exact: true }).last().click();
    await page.getByRole("button", { name: /^reserved$/i }).click();
    await page.getByRole("textbox", { name: "IP address", exact: true }).fill("10.234.80.7");
    await page.getByRole("dialog").getByRole("checkbox", { name: "Skip Discovery" }).check();
    await page.getByRole("button", { name: "Allocate 10.234.80.7" }).click();
    const reserved = (skipDiscovery: boolean) => expect.objectContaining({ ipAddress: "10.234.80.7", skipDiscovery });
    await expect.poll(assignments).toContainEqual(reserved(true));
    await page.reload();
    const skip = page.getByTestId("ip-assignment")
      .filter({ has: page.getByText("10.234.80.7", { exact: true }) })
      .getByRole("checkbox", { name: "Skip Discovery" });
    await expect(skip).toBeChecked();
    await skip.click();
    await expect(skip).not.toBeChecked();
    await expect.poll(assignments).toContainEqual(reserved(false));
  } finally {
    for (const entry of await assignments()) await request.delete(`/api/ip-assignments/${entry.id}`, { headers });
    await request.delete(`/api/devices/${device.id}`, { headers });
    await request.delete(`/api/subnets/${subnet.id}`, { headers });
  }
});

test("Proxmox sync review shows field changes and missing devices with manual links", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const connection = await request.post("/api/integrations/connections", {
    headers,
    data: {
      labId: "lab_home", provider: "proxmox", name: "Sync review fixture",
      baseUrl: "https://pve.example.test:8006", authKind: "api-token",
      authId: "fixture@pve!reader", authSecret: "fixture-review-token",
    },
  });
  expect(connection.status()).toBe(201);
  const { id } = await connection.json();
  const url = `**/api/integrations/connections/${id}/proxmox-sync-reviews`;
  const observedAt = "2026-08-15T11:00:00.000Z";
  const token = "a".repeat(64);
  let pending = true;
  await page.route(url, route => route.fulfill({ json: [
    ...(pending ? [{
      deviceId: "fixture-host", hostname: "pve-review", labName: "Home", observedAt, token,
      missingSince: null, changes: [{ field: "cpuCores", before: 8, after: 16 }],
    }] : []),
    { deviceId: "fixture-vm", hostname: "missing-vm", labName: "Home", observedAt, token, missingSince: observedAt, changes: [] },
  ] }));
  await page.route(`${url}/fixture-host`, async route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ decision: "apply", token });
    pending = false;
    await route.fulfill({ status: 204 });
  });
  try {
    await page.goto("/imports");
    await page.getByRole("tab", { name: "Integrations", exact: true }).click();
    const review = page.locator("details").filter({ has: page.locator("summary").getByText("Proxmox sync review", { exact: true }) });
    await review.getByText("Proxmox sync review", { exact: true }).click();
    const auto = review.getByRole("checkbox", { name: "Automatically apply verified changes during future syncs in this lab" });
    const save = review.getByRole("button", { name: "Save changes" });
    await expect(auto).not.toBeChecked();
    await expect(save).toBeDisabled();
    await auto.check();
    await save.click();
    await expect(review.getByText("Automatic", { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    await page.reload();
    await page.getByRole("tab", { name: "Integrations", exact: true }).click();
    await review.getByText("Proxmox sync review", { exact: true }).click();
    await expect(auto).toBeChecked();
    await auto.uncheck();
    await save.click();
    await expect(review.getByText("Manual", { exact: true })).toBeVisible();
    const values = review.getByRole("row").filter({ hasText: "CPU cores" });
    await expect(values.getByRole("cell", { name: "8", exact: true })).toBeVisible();
    await expect(values.getByRole("cell", { name: "16", exact: true })).toBeVisible();
    const missing = review.getByRole("listitem").filter({ has: page.getByRole("link", { name: "missing-vm" }) });
    await expect(missing.getByText("Missing", { exact: true })).toBeVisible();
    await expect(missing.getByRole("link")).toHaveAttribute("href", "/devices/fixture-vm");
    await expect(missing.getByRole("button")).toHaveCount(0);
    await review.getByRole("button", { name: "Apply changes", exact: true }).click();
    await expect(review.getByRole("link", { name: "pve-review" })).toHaveCount(0);
    await expect(missing).toBeVisible();
  } finally {
    await request.delete(`/api/integrations/connections/${id}`, { headers });
  }
});

test("topology review lets an operator assign a saved switch credential without running sync", async ({ page, request }) => {
  const headers = await authenticate(page, request);
  const name = "credential-" + crypto.randomUUID().slice(0, 8);
  const device = await request.post("/api/devices", {
    headers, data: { labId: "lab_home", hostname: name, placement: "room", deviceType: "switch" },
  });
  expect(device.status()).toBe(201);
  const { id } = await device.json();
  let credentialId: string | undefined;
  try {
    const credential = await request.post("/api/snmp-credentials", {
      headers, data: { labId: "lab_home", name, version: "2c", community: "offline-fixture" },
    });
    expect(credential.status()).toBe(201);
    credentialId = String((await credential.json()).id);
    await page.route("**/api/snmp-sync/profiles", route => route.fulfill({ json: [] }));
    await page.goto("/devices/" + id + "?tab=monitoring");
    const selector = page.getByRole("combobox", { name: "SNMP inventory sync · Credential" });
    await selector.selectOption(credentialId);
    await page.getByRole("button", { name: "Save · Credential" }).click();
    await expect(page.getByText("Device default for monitoring, traps and SNMP sync · " + name)).toBeVisible();
    await page.reload();
    await expect(selector).toHaveValue(credentialId);
    await selector.selectOption("");
    await page.getByRole("button", { name: "Clear · Credential" }).click();
    await expect(page.getByText(/Device default for monitoring/)).toHaveCount(0);
    expect((await (await request.get("/api/devices/" + id, { headers })).json()).snmpCredentialId).toBeNull();
  } finally {
    await request.delete("/api/devices/" + id, { headers });
    if (credentialId) await request.delete("/api/snmp-credentials/" + credentialId, { headers });
  }
});

test("topology review requires explicit switch selection and both endpoints before confirming evidence", async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const headers = await authenticate(page, request);
  const name = "topology-" + crypto.randomUUID().slice(0, 8);
  const ids: string[] = [], ports: string[] = [];
  try {
    for (const deviceType of ["switch", "server"]) {
      const device = await request.post("/api/devices", { headers, data: {
        labId: "lab_home", hostname: name + "-" + deviceType, placement: "room", deviceType,
      } });
      expect(device.status()).toBe(201);
      const { id } = await device.json();
      ids.push(id);
      const port = await request.post("/api/ports", { headers, data: {
        deviceId: id, name: deviceType === "switch" ? "Gi1" : "eth0", kind: "rj45", position: 1,
      } });
      expect(port.status()).toBe(201);
      ports.push((await port.json()).id);
    }
    const extra = await request.post("/api/ports", { headers, data: {
      deviceId: ids[0], name: "Gi2", kind: "rj45", position: 2,
    } });
    expect(extra.status()).toBe(201);
    ports.push((await extra.json()).id);
    let excluded = false, pending = false, confirmed = false, dismissed = false;
    await page.route("**/api/topology/**", async route => {
      const req = route.request();
      if (req.url().endsWith("/sync")) {
        expect(req.postDataJSON()).toEqual({ deviceIds: [ids[0]] });
        pending = true;
      } else if (req.url().endsWith("/exclusions/" + ports[0])) {
        expect(req.postDataJSON()).toEqual({ excluded: !excluded });
        excluded = !excluded;
      } else if (req.url().endsWith("/dismiss/other")) {
        dismissed = true;
      } else {
        expect(req.method()).toBe("GET");
      }
      await route.fulfill({ json: {
        enabled: true, configured: [ids[0]], excluded: excluded ? [ports[0]] : [],
        interfaces: ports, available: excluded ? [ports[1]] : ports,
        candidates: pending ? [...(dismissed ? [] : [{
          id: "other", fromDeviceId: ids[0], fromPortId: ports[2], peerDeviceId: ids[1], peerPortId: ports[1],
          observedAt: new Date().toISOString(), sources: ["LLDP"],
        }]), {
          id: "proof", fromDeviceId: ids[0], fromPortId: ports[0], peerDeviceId: ids[1], peerPortId: null,
          observedAt: new Date().toISOString(), sources: ["FDB"],
        }] : [],
        results: [{ deviceId: ids[0], status: "partial", count: dismissed ? 1 : 2 }],
      } });
    });
    await page.route("**/api/port-links", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const payload = route.request().postDataJSON();
      expect(payload).toMatchObject({
        fromPortId: ports[0], toPortId: ports[1], topologyEvidenceId: "proof", physicalMode: true,
      });
      confirmed = true;
      pending = false;
      await route.fulfill({ status: 201, json: { ...payload, id: "reviewed" } });
    });
    await page.goto("/visualizer");
    await page.getByLabel("Visualizer layout", { exact: true }).selectOption("logical");
    await page.getByRole("button", { name: "Review links" }).click();
    const review = page.getByRole("dialog", { name: "Review links" });
    const sync = review.getByRole("button", { name: "Run now" });
    await expect(sync).toBeDisabled();
    await review.getByLabel("Select device").selectOption(ids[0]);
    const port = review.getByRole("checkbox", { name: "Gi1" });
    await port.click();
    await expect(review.getByText("Exclude interfaces · 1")).toBeVisible();
    await port.click();
    await expect(review.getByText("Exclude interfaces · 0")).toBeVisible();
    await review.getByRole("checkbox", { name: name + "-switch" }).check();
    await sync.click();
    await expect(review.getByText(/Partial data/)).toBeVisible();
    await expect(review.getByText(/Inferred · FDB/)).toBeVisible();
    await review.getByRole("article").filter({ hasText: "LLDP" }).getByRole("button", { name: "Dismiss" }).click();
    await expect(review.getByText(/Inferred · LLDP/)).toHaveCount(0);
    const create = review.getByRole("button", { name: "Create cable" });
    await expect(create).toBeDisabled();
    expect(confirmed).toBe(false);
    await review.getByRole("combobox", { name: "Physical port" }).selectOption(ports[1]);
    await create.click();
    await expect(create).toHaveCount(0);
    expect(confirmed).toBe(true);
    await review.getByText(/Confirmed links ·/).click();
    await expect(review.getByText(name + "-switch · Gi1 ↔ " + name + "-server · eth0")).toBeVisible();
    await review.getByRole("button", { name: "Close" }).click();
    await expect(review).toHaveCount(0);
  } finally {
    for (const id of ids.reverse()) await request.delete("/api/devices/" + id, { headers });
  }
});

test("logical canvas keeps owner positions across refreshes and leaves rack layouts available", async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const headers = await authenticate(page, request);
  const name = "canvas-" + crypto.randomUUID().slice(0, 8);
  const ids: string[] = [];
  let documentId: string | undefined;
  try {
    for (const deviceType of ["server", "vm"]) {
      const response = await request.post("/api/devices", {
        headers, data: {
          labId: "lab_home", deviceType, hostname: name + "-" + deviceType, status: "offline",
          placement: ids.length ? "virtual" : "room", parentDeviceId: ids[0],
        },
      });
      expect(response.status()).toBe(201);
      ids.push((await response.json()).id);
    }
    const doc = await request.post("/api/documentation", {
      headers, data: { labId: "lab_home", title: name + " manual" },
    });
    expect(doc.status()).toBe(201);
    documentId = (await doc.json()).id;
    const link = await request.post("/api/documentation/" + documentId + "/device-links", {
      headers, data: { deviceId: ids[1] },
    });
    expect(link.status()).toBe(201);
    await page.goto("/visualizer");
    const picker = page.getByLabel("Visualizer layout", { exact: true });
    await picker.selectOption("logical");
    const canvas = page.getByRole("region", { name: "Logical canvas" });
    const guest = canvas.getByRole("button", { name: new RegExp(name + "-vm · VM") });
    await canvas.getByLabel("Search", { exact: true }).fill(name);
    await expect(guest).toBeVisible();
    await canvas.getByRole("button", { name: "Collapse group " + name + "-server" }).click();
    await expect(guest).toHaveCount(0);
    await canvas.getByRole("button", { name: "Expand group " + name + "-server" }).click();
    await expect(guest).toBeVisible();
    await canvas.getByRole("button", { name: "Zoom out" }).click();
    await canvas.getByRole("button", { name: "Fit" }).click();
    const saved = () => page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/api/logical-canvas/lab_home"));
    const drag = saved();
    await guest.hover();
    const bounds = (await guest.boundingBox())!;
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.mouse.down();
    await page.mouse.move(x + 48, y + 90, { steps: 8 });
    await page.mouse.up();
    expect((await drag).status()).toBe(204);
    const read = async () => (await (await request.get("/api/logical-canvas/lab_home", { headers })).json())
      .positions.find((p: { id: string }) => p.id === ids[1]);
    const first = await read();
    expect(first.kind).toBe("device");
    await guest.click();
    await expect(canvas.getByRole("link", { name: "Open device" })).toHaveAttribute("href", "/devices/" + ids[1]);
    await expect(canvas.getByRole("link", { name: name + " manual" })).toHaveAttribute("href", "/documentation?pageId=" + documentId);
    await expect(canvas.getByText("Needs attention", { exact: true })).toBeVisible();
    await page.reload();
    await canvas.getByLabel("Search", { exact: true }).fill(name);
    await expect(guest).toBeVisible();
    const keyboard = saved();
    await guest.press("Alt+ArrowRight");
    expect((await keyboard).status()).toBe(204);
    expect(await read()).toEqual({ ...first, x: first.x + 20 });
    await guest.click();
    const reset = saved();
    await canvas.getByRole("button", { name: "Reset position" }).click();
    expect((await reset).status()).toBe(204);
    expect(await read()).toBeUndefined();
    await picker.selectOption("rack");
    await expect(picker).toHaveValue("rack");
    await expect(canvas).toHaveCount(0);
  } finally {
    if (documentId) await request.delete("/api/documentation/" + documentId, { headers });
    for (const id of ids.reverse()) await request.delete("/api/devices/" + id, { headers });
  }
});

test("Grandstream GWN selects networks and shows read-only clients and radios", async ({ page, request }) => {
  await authenticate(page, request);
  let saved: Record<string, unknown> | undefined;
  await page.route("**/api/integrations/discover-scopes", route => route.fulfill({
    json: {
      result: { product: "Grandstream GWN", version: "fixture" },
      scopeKind: "sites",
      scopes: [{ id: "10", label: "Office" }, { id: "12", label: "Workshop" }],
    },
  }));
  await page.route("**/api/integrations/connections?*", route => route.fulfill({
    json: saved ? [{
      ...saved, id: "gwn-fixture", name: "GWN fixture", baseUrl: "https://controller.example.test",
      hasSecret: true, authId: "fixture", enabled: true, lastStatus: "ok", lastCheckedAt: new Date().toISOString(),
    }] : [],
  }));
  await page.route("**/api/integrations/connections", route => {
    if (route.request().method() !== "POST") return route.continue();
    const { provider, labId, authKind, verifyTls, syncVlans, syncAccessPoints, syncWifi, syncDhcp, scopeRefs } =
      route.request().postDataJSON();
    saved = { provider, labId, authKind, verifyTls, syncVlans, syncAccessPoints, syncWifi, syncDhcp, scopeRefs };
    return route.fulfill({ status: 201, json: { id: "gwn-fixture" } });
  });
  await page.goto("/imports");
  await page.getByRole("tab", { name: "Integrations", exact: true }).click();
  await page.getByRole("button", { name: /Add Grandstream GWN/ }).click();
  const url = page.getByLabel("Controller URL", { exact: true });
  await expect(url).toHaveValue("https://www.gwn.cloud");
  const tls = page.getByLabel("Verify TLS certificate");
  await expect(tls).toBeChecked();
  await expect(tls).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: /DHCP/ })).toHaveCount(0);
  for (const name of ["Network VLANs", "Access points", "SSIDs"]) {
    await expect(page.getByRole("checkbox", { name, exact: true })).toBeChecked();
  }
  await page.getByPlaceholder("Core controller").fill("GWN fixture");
  await page.getByLabel("Client ID", { exact: true }).fill("fixture");
  await page.getByLabel("Client secret", { exact: true }).fill("synthetic-fixture");
  await url.fill("http://controller.example.test");
  const discover = page.getByRole("button", { name: "Test & discover" });
  const add = page.getByRole("button", { name: "Add connection", exact: true });
  await expect(discover).toBeDisabled();
  await expect(add).toBeDisabled();
  await url.fill("https://controller.example.test");
  await discover.click();
  await expect(page.getByText("Connected to Grandstream GWN fixture.")).toBeVisible();
  await page.getByRole("button", { name: "First network" }).click();
  await page.getByRole("checkbox", { name: "Workshop" }).check();
  await page.keyboard.press("Escape");
  await add.click();
  await expect(page.getByText("Integration connection saved.")).toBeVisible();
  expect(saved).toEqual({
    provider: "gwn", labId: "lab_home", authKind: "client-credentials", verifyTls: true,
    syncVlans: true, syncAccessPoints: true, syncWifi: true, syncDhcp: false, scopeRefs: ["12"],
  });

  const network = "Workshop";
  const apMac = "02:00:00:00:00:01";
  const observedAt = new Date().toISOString();
  let cleared = false;
  await page.route(/\/api\/integrations\/gwn\/wireless\?labId=lab_home$/, route => {
    if (route.request().method() !== "GET") return route.abort();
    return route.fulfill({ json: { snapshots: cleared ? [] : [{
      connectionId: "gwn-fixture", name: "GWN fixture", observedAt,
      clients: [{
        network, apMac, mac: "02:00:00:00:00:02", hostname: "workshop-laptop",
        ipAddress: "192.0.2.27", ipv6: "2001:db8::27", ssid: "Lab devices", vlanNumber: 212,
        band: "5 GHz", channel: 44, lastSeen: observedAt,
      }],
      radios: [{ network, apMac, name: "Workshop AP", channel: 11, channel5g: 44 }],
    }, {
      connectionId: "empty", name: "Office fixture", observedAt, clients: [], radios: [],
    }] } });
  });
  const link = page.getByRole("link", { name: "WiFi · Observations" });
  await expect(link).toHaveAttribute("href", "/wifi?gwn=gwn-fixture");
  await link.click();
  const panel = page.getByTestId("gwn-wireless");
  const client = panel.getByRole("row").filter({ hasText: "workshop-laptop" });
  for (const value of ["Lab devices", "192.0.2.27", "2001:db8::27", "212", "Workshop AP", "5 GHz", "44"]) {
    await expect(client).toContainText(value);
  }
  await expect(panel.locator("time")).toHaveAttribute("datetime", observedAt);
  await panel.getByRole("searchbox").fill("not-here");
  await expect(panel.getByText("No results")).toBeVisible();
  await panel.getByRole("searchbox").clear();
  await panel.getByRole("tab", { name: /Radios/ }).click();
  const radio = panel.getByRole("row").filter({ hasText: "Workshop AP" });
  await expect(radio).toContainText(apMac);
  await expect(radio.getByText("11", { exact: true })).toBeVisible();
  await expect(radio.getByText("44", { exact: true })).toBeVisible();
  await panel.getByLabel("Connection", { exact: true }).selectOption("empty");
  await expect(page).toHaveURL(/\/wifi\?gwn=empty$/);
  await expect(panel.getByText("No results")).toBeVisible();
  await expect(panel.getByText("Workshop AP")).toHaveCount(0);
  cleared = true;
  await panel.getByRole("button", { name: "Refresh" }).click();
  await expect(panel.getByRole("status")).toHaveText("No results");
  await expect(panel.getByRole("tab")).toHaveCount(0);
});
