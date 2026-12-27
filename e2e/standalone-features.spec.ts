import AxeBuilder from "@axe-core/playwright";
import {
  test,
  expect,
  type Page,
  type APIRequestContext,
} from "@playwright/test";

async function fixture(page: Page, request: APIRequestContext) {
  const needsBootstrap = (await (await request.get("/api/auth/status")).json())
    .needsBootstrap;
  const auth = await request.post(
    needsBootstrap ? "/api/auth/bootstrap" : "/api/auth/login",
    {
      data: {
        username: "e2e-admin",
        password: "e2e-administrator-password",
        ...(needsBootstrap
          ? { displayName: "Admin", loadDemoData: false }
          : {}),
      },
    },
  );
  expect(auth.ok()).toBeTruthy();
  const token = (await auth.json()).token as string;
  const headers = { Authorization: `Bearer ${token}` };
  async function create(path: string, data: Record<string, unknown>) {
    const response = await request.post(path, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  }
  const lab = await create("/api/labs", { name: `Standalone ${Date.now()}` });
  const device = await create("/api/devices", {
    labId: lab.id,
    hostname: "standalone-one",
    deviceType: "switch",
    placement: "room",
  });
  const peer = await create("/api/devices", {
    labId: lab.id,
    hostname: "standalone-two",
    deviceType: "server",
    placement: "room",
  });
  const ports = [];
  for (const [index, state] of [
    "disabled",
    "down",
    "unknown",
    "up",
  ].entries()) {
    const port = await create("/api/ports", {
      deviceId: device.id,
      name: `test-${state}`,
      kind: "rj45",
      position: index + 1,
    });
    const response = await request.patch(`/api/ports/${port.id}`, {
      headers,
      data: { linkState: state },
    });
    expect(response.ok()).toBeTruthy();
    ports.push(port);
  }
  const peerPort = await create("/api/ports", {
    deviceId: peer.id,
    name: "peer",
    kind: "rj45",
  });
  await page.addInitScript(
    ({ token, labId }) => {
      localStorage.setItem("rackpad.auth.token", token);
      localStorage.setItem("rackpad.language", "en");
      localStorage.setItem("rackpad.active.lab", labId);
    },
    { token, labId: lab.id },
  );
  return { headers, create, lab, device, peer, ports, peerPort };
}

test("standalone disabled filter clears both creation endpoints and retains existing cable editing", async ({
  page,
  request,
}) => {
  const { ports, peerPort, headers, create } = await fixture(page, request);
  await page.goto("/cables");
  const from = page
    .getByRole("combobox", { name: "From port", exact: true })
    .first();
  const to = page
    .getByRole("combobox", { name: "To port", exact: true })
    .first();
  const hide = page.getByRole("checkbox", {
    name: "Hide Disabled Ports",
    exact: true,
  });
  await expect(hide).not.toBeChecked();
  await from.selectOption(ports[0].id);
  await hide.check();
  await expect(from).toHaveValue("");
  await expect(from.locator(`option[value="${ports[0].id}"]`)).toHaveCount(0);
  await expect(to.locator(`option[value="${ports[0].id}"]`)).toHaveCount(0);
  for (const port of ports.slice(1)) {
    await expect(from.locator(`option[value="${port.id}"]`)).toHaveCount(1);
    await expect(to.locator(`option[value="${port.id}"]`)).toHaveCount(1);
  }
  await hide.uncheck();
  await to.selectOption(ports[0].id);
  await hide.check();
  await expect(to).toHaveValue("");
  const cable = await create("/api/port-links", {
    fromPortId: ports[0].id,
    toPortId: peerPort.id,
  });
  await request.patch(`/api/ports/${ports[0].id}`, {
    headers,
    data: { linkState: "disabled" },
  });
  await page.reload();
  await hide.check();
  const editFrom = page
    .getByRole("combobox", { name: "From port", exact: true })
    .last();
  await expect(editFrom.locator(`option[value="${ports[0].id}"]`)).toHaveCount(
    1,
  );
  await expect(editFrom).toHaveValue(cable.fromPortId);
});

test("standalone reference labels generate print reload and navigate across labs", async ({
  page,
  request,
}) => {
  const { lab, create, device, ports, peerPort } = await fixture(page, request);
  await create("/api/port-links", {
    fromPortId: ports[1].id,
    toPortId: peerPort.id,
    label: "Standalone label cable",
  });
  await page.goto("/labels");
  await page
    .getByRole("checkbox", {
      name: "Select Standalone label cable",
      exact: true,
    })
    .check();
  await page
    .getByRole("button", { name: "Generate references", exact: true })
    .click();
  const row = page.getByRole("row").filter({
    has: page.getByRole("link", {
      name: "Standalone label cable",
      exact: true,
    }),
  });
  await expect(row.locator("td").nth(3)).toHaveText(/^rpc1[a-z0-9]{22}$/);
  const reference = await row.locator("td").nth(3).innerText();
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".reference-label-sheet")).toBeVisible();
  await expect(page.locator(".reference-label")).toHaveCount(1);
  await expect(page.locator("#root")).toBeHidden();
  await page.emulateMedia({ media: "screen" });
  await page
    .getByRole("link", { name: "Standalone label cable", exact: true })
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Cable: Standalone label cable",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Cable: Standalone label cable", exact: true })
    .click();
  await expect(page).toHaveURL(`/cables?reference=${reference}`);
  await expect(
    page.getByPlaceholder("Search by device, port, type, color...", {
      exact: true,
    }),
  ).toHaveValue(reference);
  await expect(page.getByRole("row")).toHaveCount(2);
  await page.goto("/labels");
  await expect(
    page.getByText(reference, { exact: true }).first(),
  ).toBeVisible();
  const otherLab = await create("/api/labs", { name: "Other reference lab" });
  const otherDevice = await create("/api/devices", {
    labId: otherLab.id,
    hostname: "other-lab-device",
    deviceType: "server",
    placement: "room",
  });
  const otherReference = (
    await create(`/api/references/device/${otherDevice.id}`, {})
  ).publicReference;
  const lookup = page.getByRole("textbox", { name: "Reference", exact: true });
  await lookup.fill(otherReference.toUpperCase());
  await page
    .getByRole("button", { name: "Find reference", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Device: other-lab-device", exact: true })
    .click();
  await expect(page).toHaveURL(`/devices/${otherDevice.id}`);
  await expect(page.getByText("Device not found", { exact: true })).toHaveCount(
    0,
  );
  // Cross-lab cable has an authenticated details view and device navigation.
  const otherPort = await create("/api/ports", {
    deviceId: otherDevice.id,
    name: "other-port",
    kind: "rj45",
  });
  const freePort = await create("/api/ports", {
    deviceId: device.id,
    name: "cross-lab-port",
    kind: "rj45",
  });
  const cross = await create("/api/port-links", {
    fromPortId: freePort.id,
    toPortId: otherPort.id,
    label: "Cross-lab cable",
  });
  const crossReference = (await create(`/api/references/cable/${cross.id}`, {}))
    .publicReference;
  await page.goto(`/labels/${crossReference}`);
  await expect(
    page.getByRole("heading", { name: "Cable: Cross-lab cable", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "standalone-one: cross-lab-port",
      exact: true,
    })
    .click();
  await expect(page).toHaveURL(`/devices/${device.id}`);
  expect(lab.id).not.toEqual(otherLab.id);
  const rtl = await page.context().newPage();
  try {
    await rtl.addInitScript(() => localStorage.setItem("rackpad.language", "ar"));
    await rtl.setViewportSize({ width: 1024, height: 768 });
    await rtl.goto("/labels");
    await expect(rtl.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(rtl.getByRole("heading", { name: "التسميات", exact: true })).toBeVisible();
    const selected = rtl.getByRole("checkbox", { name: "حدد standalone-one", exact: true });
    await selected.focus();
    await rtl.keyboard.press("Space");
    await expect(selected).toBeChecked();
    const generate = rtl.getByRole("button", { name: "إنشاء المراجع", exact: true });
    await generate.focus();
    await rtl.keyboard.press("Enter");
    const deviceRow = rtl.getByRole("row").filter({ has: selected });
    await expect(deviceRow.locator("td").nth(3)).toHaveText(/^rpd1[a-z0-9]{22}$/);
    const deviceReference = await deviceRow.locator("td").nth(3).innerText();
    await expect(rtl.getByRole("button", { name: "طباعة الملصقات", exact: true })).toBeEnabled();
    expect(await rtl.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
    expect((await new AxeBuilder({ page: rtl }).withTags(["wcag2a", "wcag2aa"]).analyze()).violations).toEqual([]);
    const referenceInput = rtl.getByRole("textbox", { name: "مرجع", exact: true });
    await expect(referenceInput).toHaveAttribute("dir", "ltr");
    await referenceInput.fill(deviceReference.toUpperCase());
    await referenceInput.press("Enter");
    await expect(rtl).toHaveURL(`/labels/${deviceReference}`);
    await expect(rtl.locator("main code")).toHaveText(deviceReference);
    expect((await new AxeBuilder({ page: rtl }).withTags(["wcag2a", "wcag2aa"]).analyze()).violations).toEqual([]);
  } finally { await rtl.close(); }
});

const floorplanPng =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yZuoAAAAASUVORK5CYII=";
async function floorplanFixture(page: Page, request: APIRequestContext) {
  const base = await fixture(page, request);
  const room = await base.create("/api/rooms", {
    labId: base.lab.id,
    name: "Floorplan room",
  });
  const other = await base.create("/api/rooms", {
    labId: base.lab.id,
    name: "Other floorplan room",
  });
  const moved = await request.patch(`/api/devices/${base.device.id}`, {
    headers: base.headers,
    data: { roomId: room.id },
  });
  expect(moved.ok()).toBeTruthy();
  const image = await base.create("/api/reference-images", {
    entityType: "room",
    entityId: room.id,
    label: "Floorplan background",
    fileName: "plan.png",
    mimeType: "image/png",
    dataUrl: floorplanPng,
  });
  const replacement = await base.create("/api/reference-images", {
    entityType: "room",
    entityId: room.id,
    label: "Replacement background",
    fileName: "replacement.png",
    mimeType: "image/png",
    dataUrl: floorplanPng,
  });
  let plan = await request.put(`/api/floorplans/${room.id}`, {
    headers: base.headers,
    data: { revision: 0, backgroundImageId: image.id },
  });
  expect(plan.ok()).toBeTruthy();
  plan = await request.post(`/api/floorplans/${room.id}/markers`, {
    headers: base.headers,
    data: { revision: (await plan.json()).revision, deviceId: base.device.id },
  });
  expect(plan.ok()).toBeTruthy();
  return { ...base, room, other, image, replacement, plan: await plan.json() };
}

test("standalone floorplan supports keyboard drag zoom reload background changes and read-only viewing", async ({
  page,
  request,
}) => {
  const data = await floorplanFixture(page, request);
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(`/floorplans?roomId=${data.room.id}`);
  const canvas = page.getByTestId("room-floorplan-canvas");
  const marker = canvas.getByRole("button", {
    name: "standalone-one",
    exact: true,
  });
  await expect(marker).toBeVisible();
  await marker.click();
  expect(
    (
      await (
        await request.get(`/api/floorplans/${data.room.id}`, {
          headers: data.headers,
        })
      ).json()
    ).revision,
  ).toBe(data.plan.revision);
  const keyboard = page.waitForResponse(
    (response) =>
      response.url().includes("/markers/") &&
      response.request().method() === "PATCH",
  );
  await marker.focus();
  await marker.press("ArrowRight");
  expect((await keyboard).status()).toBe(200);
  let saved = await (
    await request.get(`/api/floorplans/${data.room.id}`, {
      headers: data.headers,
    })
  ).json();
  expect(saved.markers[0].x).toBeCloseTo(0.51);
  const box = await marker.boundingBox();
  expect(box).toBeTruthy();
  const dragged = page.waitForResponse(
    (response) =>
      response.url().includes("/markers/") &&
      response.request().method() === "PATCH",
  );
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box!.x + box!.width / 2 + 80,
    box!.y + box!.height / 2 + 30,
    { steps: 5 },
  );
  await page.mouse.up();
  expect((await dragged).status()).toBe(200);
  saved = await (
    await request.get(`/api/floorplans/${data.room.id}`, {
      headers: data.headers,
    })
  ).json();
  expect(saved.markers[0].x).toBeGreaterThan(0.51);
  const coordinates = { x: saved.markers[0].x, y: saved.markers[0].y };
  await page.getByRole("slider", { name: "Zoom", exact: true }).press("End");
  await page.reload();
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(marker).toBeVisible();
  saved = await (
    await request.get(`/api/floorplans/${data.room.id}`, {
      headers: data.headers,
    })
  ).json();
  expect(saved.markers[0].x).toBe(coordinates.x);
  expect(saved.markers[0].y).toBe(coordinates.y);
  const background = page.getByRole("combobox", {
    name: "Reference images",
    exact: true,
  });
  await background.selectOption(data.replacement.id);
  page.once("dialog", (dialog) => void dialog.accept());
  const replaced = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/floorplans/${data.room.id}`) &&
      response.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  expect((await replaced).status()).toBe(200);
  await expect(canvas.getByRole("img")).toHaveAttribute(
    "alt",
    "Replacement background",
  );
  await background.selectOption("");
  const removed = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/floorplans/${data.room.id}`) &&
      response.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  expect((await removed).status()).toBe(200);
  await expect(
    page.getByText("No floorplan background selected.", { exact: true }),
  ).toBeVisible();
  saved = await (
    await request.get(`/api/floorplans/${data.room.id}`, {
      headers: data.headers,
    })
  ).json();
  expect(saved.markers[0].x).toBe(coordinates.x);
  await request.put(`/api/floorplans/${data.room.id}`, {
    headers: data.headers,
    data: { revision: saved.revision, backgroundImageId: data.image.id },
  });
  const username = `floorplan-viewer-${Date.now()}`;
  await data.create("/api/users", {
    username,
    password: "synthetic-floorplan-viewer-password",
    displayName: "Viewer",
    role: "viewer",
    labAccess: [{ labId: data.lab.id, role: "viewer" }],
  });
  const login = await request.post("/api/auth/login", {
    data: { username, password: "synthetic-floorplan-viewer-password" },
  });
  const token = (await login.json()).token;
  const viewer = await page.context().newPage();
  try {
    await viewer.addInitScript(
      ({ token, labId }) => {
        localStorage.setItem("rackpad.auth.token", token);
        localStorage.setItem("rackpad.active.lab", labId);
        localStorage.setItem("rackpad.language", "ar");
      },
      { token, labId: data.lab.id },
    );
    await viewer.goto(`/floorplans?roomId=${data.room.id}`);
    await expect(viewer.locator("html")).toHaveAttribute("dir", "rtl");
    const readonly = viewer
      .getByTestId("room-floorplan-canvas")
      .getByRole("button", { name: "standalone-one", exact: true });
    await expect(readonly).toBeVisible();
    await expect(
      viewer.getByRole("button", { name: "إضافة علامة", exact: true }),
    ).toHaveCount(0);
    await readonly.focus();
    await readonly.press("ArrowLeft");
    const after = await (
      await request.get(`/api/floorplans/${data.room.id}`, {
        headers: data.headers,
      })
    ).json();
    expect(after.markers[0].x).toBe(coordinates.x);
    const accessibility = await new AxeBuilder({ page: viewer })
      .withTags(["wcag2a", "wcag2aa"])
      .analyze();
    expect(accessibility.violations).toEqual([]);
  } finally {
    await viewer.close();
  }
});

test("standalone floorplan rejects concurrent edits and clears pending state on room and lab changes", async ({
  page,
  request,
}) => {
  const data = await floorplanFixture(page, request);
  const otherLab = await data.create("/api/labs", {
    name: `Floorplan second lab ${Date.now()}`,
  });
  const otherLabRoom = await data.create("/api/rooms", {
    labId: otherLab.id,
    name: "Second lab room",
  });
  await page.goto(`/floorplans?roomId=${data.room.id}`);
  const canvas = page.getByTestId("room-floorplan-canvas");
  const marker = canvas.getByRole("button", {
    name: "standalone-one",
    exact: true,
  });
  await expect(marker).toBeVisible();
  const changed = await request.patch(
    `/api/floorplans/${data.room.id}/markers/${data.plan.markers[0].id}`,
    { headers: data.headers, data: { revision: data.plan.revision, x: 0.3 } },
  );
  expect(changed.ok()).toBeTruthy();
  const stale = page.waitForResponse(
    (response) =>
      response.url().includes("/markers/") &&
      response.request().method() === "PATCH",
  );
  await marker.focus();
  await marker.press("ArrowRight");
  expect((await stale).status()).toBe(409);
  await expect(page.getByRole("alert")).toHaveText(
    "Floorplan changed. Reload before applying this edit.",
  );
  await expect(marker).toHaveAttribute("style", /left: 30%;/);
  const roomSelect = page.getByRole("combobox", { name: "Room", exact: true });
  await roomSelect.selectOption(data.other.id);
  await expect(canvas).toHaveCount(0);
  await roomSelect.selectOption(data.room.id);
  await expect(marker).toBeVisible();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let intercepted!: () => void;
  const started = new Promise<void>((resolve) => {
    intercepted = resolve;
  });
  await page.route(
    `**/api/floorplans/${data.room.id}/markers/*`,
    async (route) => {
      intercepted();
      await delayed;
      await route.continue();
    },
  );
  try {
    await marker.focus();
    await marker.press("ArrowRight");
    await started;
    await page.goBack();
    await expect(roomSelect).toHaveValue(data.other.id);
    await expect(roomSelect).toBeEnabled();
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(
    page.getByText("No floorplan background selected.", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Lab / }).click();
  await page
    .getByRole("button", { name: `${otherLab.name} use`, exact: true })
    .click();
  await expect(roomSelect).toHaveValue(otherLabRoom.id);
  await expect(roomSelect).toBeEnabled();
  await expect(canvas).toHaveCount(0);
  await expect(page).toHaveURL(`/floorplans?roomId=${otherLabRoom.id}`);
});

test("standalone external health explicit bindings, monitor opt-in, stale display and keyboard access", async ({page,request}) => {
  const {lab,device,create} = await fixture(page,request);
  const connection = await create("/api/integrations/connections",{labId:lab.id,provider:"uptime-kuma",name:"Synthetic Kuma",baseUrl:"https://kuma.example",authKind:"api-key",authSecret:"synthetic-browser-key"});
  type View = import("../src/lib/types").ExternalHealthView;
  const view: View = {sourceIdentity:"a".repeat(64),pollingEnabled:false,intervalSeconds:60,lastCheckedAt:null,error:null,bindings:[],monitors:[],readings:Array.from({length:25},(_,index)=>({providerRecordId:`monitor:${index}`,recordName:`Synthetic record ${index}`,key:"status",label:"Status",value:"up",unit:null,health:"healthy",reportedHealth:"healthy",observedAt:new Date().toISOString(),stale:false,collectionError:null}))};
  let fail = false;
  await page.route(`**/api/integrations/connections/${connection.id}/**`,async route=>{
    const request=route.request(),suffix=new URL(request.url()).pathname.split(`${connection.id}/`)[1];
    const body=request.postDataJSON() ?? {};
    if (suffix === "refresh" && fail) {
      view.error = "unavailable";
      for (const row of view.readings) {
        row.health = "unknown";
        row.collectionError = "unavailable";
      }
      await route.fulfill({ status: 502, json: { error: "Synthetic collection failure" } });
      return;
    }
    if(suffix==="bindings")view.bindings=[{id:"binding",deviceId:body.deviceId,providerRecordId:body.providerRecordId,sourceIdentity:view.sourceIdentity}];
    if(suffix==="external-monitors")view.monitors=[{id:"external-monitor",deviceId:device.id,name:"External health",type:"external",target:null,port:null,path:null,ignoreTlsErrors:false,enabled:false,intervalMs:60000,sortOrder:0,lastResult:null,lastCheckAt:null,lastMessage:null,lastAlertAt:null,bindingId:"binding",readingKey:"status",alertOnDegraded:false}];
    if(suffix==="external-monitors/external-monitor")Object.assign(view.monitors[0],body);
    if(suffix==="health-polling"){view.pollingEnabled=body.enabled;view.intervalSeconds=body.intervalSeconds;}
    await route.fulfill({json:structuredClone(view)});
  });
  await page.clock.install();
  await page.goto(`/external-health?connectionId=${connection.id}`);
  await expect(page.getByRole("heading",{name:"External health",exact:true})).toBeVisible();
  const first=page.locator("section").filter({has:page.getByRole("heading",{name:"Synthetic record 0",exact:true})});
  await expect(first.getByRole("cell",{name:"Healthy",exact:true})).toBeVisible();
  await first.getByRole("combobox").selectOption(device.id);await first.getByRole("button",{name:"Bind device"}).click();
  await first.getByRole("button",{name:"Create monitor"}).click();
  const enabled=first.getByRole("checkbox",{name:"Enabled",exact:true});await expect(enabled).not.toBeChecked();
  await enabled.focus();await page.keyboard.press("Space");await expect(enabled).toBeChecked();
  await expect(first.getByRole("checkbox",{name:"Alert on degraded"})).not.toBeChecked();
  await first.getByRole("checkbox",{name:"Alert on degraded"}).click();
  await expect(first.getByRole("checkbox",{name:"Alert on degraded"})).toBeChecked();
  await page.getByRole("checkbox",{name:"Polling",exact:true}).check();await page.getByRole("button",{name:"Save",exact:true}).click();
  expect(view.pollingEnabled).toBe(true);
  fail=true;await page.getByRole("button",{name:"Refresh",exact:true}).click();
  await expect(first.getByRole("cell", { name: "Unknown Stale", exact: true })).toBeVisible();
  await expect(first.getByRole("combobox", { name: "Device" })).toBeDisabled();
  await expect(first.getByRole("button", { name: "Bind device" })).toBeDisabled();
  const last=page.getByRole("heading",{name:"Synthetic record 24",exact:true});await last.scrollIntoViewIfNeeded();await expect(last).toBeInViewport();
  view.readings[0].stale=true;view.readings[0].collectionError=null;view.error=null;
  await page.clock.runFor(11000);await expect(first.getByRole("cell",{name:"Unknown Stale"})).toBeAttached();
  const accessibility=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa"]).analyze();expect(accessibility.violations).toEqual([]);
});

test("standalone external health rejects delayed cache responses and initializes polling from the first accepted load",async({page,request})=>{
  const {lab,create}=await fixture(page,request);
  const connection=await create("/api/integrations/connections",{labId:lab.id,provider:"uptime-kuma",name:"Delayed Kuma",baseUrl:"https://kuma.example",authKind:"api-key",authSecret:"synthetic-browser-key"});
  const base={sourceIdentity:"a".repeat(64),pollingEnabled:true,intervalSeconds:600,lastCheckedAt:null,error:null,bindings:[],monitors:[],readings:[{providerRecordId:"monitor:1",recordName:"Delayed record",key:"status",label:"Status",value:"up",unit:null,health:"healthy",reportedHealth:"healthy",observedAt:new Date().toISOString(),stale:false,collectionError:null}]};
  let calls=0,releaseInitial!:()=>void,releaseOlder!:()=>void;
  const initial=new Promise<void>(resolve=>{releaseInitial=resolve;}),older=new Promise<void>(resolve=>{releaseOlder=resolve;});
  await page.route(`**/api/integrations/connections/${connection.id}/readings`,async route=>{
    const call=++calls;
    if(call===1){await initial;await route.fulfill({json:{...base,pollingEnabled:false,intervalSeconds:60}});return;}
    if(call===3){await older;await route.fulfill({json:base});return;}
    const snapshot=structuredClone(base);if(call>=4){snapshot.readings[0].health="unknown";snapshot.readings[0].stale=true;}
    await route.fulfill({json:snapshot});
  });
  await page.clock.install();await page.goto(`/external-health?connectionId=${connection.id}`);
  await expect.poll(()=>calls).toBe(1);await page.clock.runFor(11000);
  await expect(page.getByRole("checkbox",{name:"Polling",exact:true})).toBeChecked();
  await expect(page.getByRole("spinbutton",{name:"Interval (seconds)"})).toHaveValue("600");
  releaseInitial();await expect(page.getByRole("spinbutton",{name:"Interval (seconds)"})).toHaveValue("600");
  await page.getByRole("spinbutton",{name:"Interval (seconds)"}).fill("900");
  await page.clock.runFor(11000);await expect.poll(()=>calls).toBe(3);await page.clock.runFor(11000);
  await expect(page.getByRole("cell",{name:"Unknown Stale"})).toBeVisible();releaseOlder();
  await expect(page.getByRole("cell",{name:"Unknown Stale"})).toBeVisible();
  await expect(page.getByRole("spinbutton",{name:"Interval (seconds)"})).toHaveValue("900");
});

test("standalone host health connection forms require explicit anonymous access and support RTL",async({page,request})=>{
  const {lab,headers}=await fixture(page,request);
  await page.goto("/imports");await page.getByRole("tab",{name:"Integrations",exact:true}).click();
  await page.getByRole("button",{name:/Add Glances$/}).click();
  await expect(page.getByLabel("Username",{exact:true})).toBeVisible();
  await page.getByLabel("Username",{exact:true}).fill("unused-browser-reader");
  await page.getByLabel("Password",{exact:true}).fill("unused-browser-secret");
  await page.getByLabel("Name",{exact:true}).fill("Browser Glances");
  await page.getByLabel("Controller URL",{exact:true}).fill("https://glances.example");
  await page.getByRole("combobox",{name:"Authentication",exact:true}).selectOption("anonymous");
  await expect(page.getByLabel("Password",{exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Add connection",exact:true}).click();
  await expect(page.getByText("Browser Glances",{exact:true})).toBeVisible();
  const connections=await (await request.get(`/api/integrations/connections?labId=${lab.id}`,{headers})).json();
  const connection=connections.find((row:{name:string})=>row.name==="Browser Glances");expect(connection.authKind).toBe("anonymous");expect(connection.hasSecret).toBe(false);expect(connection.authId).toBeNull();
  const panel=page.getByText("Browser Glances",{exact:true}).locator("xpath=ancestor::div[.//button[normalize-space()='Pull inventory']][1]");await expect(panel.getByRole("button",{name:"Auto-sync",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:/Add PatchMon$/}).click();
  await expect(page.getByLabel("API key",{exact:true})).toBeVisible();await expect(page.getByLabel("API secret",{exact:true})).toBeVisible();await expect(page.getByLabel("Authentication",{exact:true})).toHaveCount(0);
  const rtl=await page.context().newPage();
  try {
    await rtl.addInitScript(()=>localStorage.setItem("rackpad.language","ar"));await rtl.goto(`/external-health?connectionId=${connection.id}`);
    await expect(rtl.locator("html")).toHaveAttribute("dir","rtl");await expect(rtl.getByRole("heading",{name:"الصحة الخارجية",exact:true})).toBeVisible();
    const accessibility=await new AxeBuilder({page:rtl}).withTags(["wcag2a","wcag2aa"]).analyze();expect(accessibility.violations).toEqual([]);
  } finally { await rtl.close(); }
});

test("standalone power health keeps NUT encryption opt-in explicit and Redfish read credentials separate",async({page,request})=>{
 const {lab,headers}=await fixture(page,request);
 await page.goto("/imports");await page.getByRole("tab",{name:"Integrations",exact:true}).click();await page.getByRole("button",{name:/Add NUT$/}).click();
 const plaintext=page.getByRole("checkbox",{name:"Allow unencrypted NUT transport",exact:true});await expect(plaintext).not.toBeChecked();await expect(page.getByRole("checkbox",{name:"Verify TLS certificate",exact:true})).toBeChecked();
 await page.getByLabel("Name",{exact:true}).fill("Browser NUT");await page.getByLabel("Controller URL",{exact:true}).fill("nut://ups.example:3493");await page.getByLabel("Username",{exact:true}).fill("reader");await page.getByLabel("Password",{exact:true}).fill("synthetic#secret");
 await plaintext.focus();await page.keyboard.press("Space");await expect(plaintext).toBeChecked();await page.getByRole("button",{name:"Add connection",exact:true}).click();await expect(page.getByText("Browser NUT",{exact:true})).toBeVisible();
 const connections=await (await request.get(`/api/integrations/connections?labId=${lab.id}`,{headers})).json();const nut=connections.find((row:{name:string})=>row.name==="Browser NUT");expect(nut.options).toEqual({allowUnencrypted:true});expect(nut.healthPollingEnabled).toBe(false);expect(nut.hasSecret).toBe(true);expect(JSON.stringify(nut)).not.toContain("synthetic#secret");
 await page.reload();await page.getByRole("tab",{name:"Integrations",exact:true}).click();const panel=page.getByText("Browser NUT",{exact:true}).locator("xpath=ancestor::div[.//button[normalize-space()='Pull inventory']][1]");await panel.getByRole("button",{name:"Edit",exact:true}).click();await expect(plaintext).toBeChecked();
 await page.getByRole("button",{name:/Add Redfish$/}).click();await expect(plaintext).toHaveCount(0);await expect(page.getByLabel("Username",{exact:true})).toBeVisible();await expect(page.getByRole("checkbox",{name:"Verify TLS certificate",exact:true})).toBeChecked();
 const accessibility=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa"]).analyze();expect(accessibility.violations).toEqual([]);
});

test("standalone Home Assistant keeps bearer credentials private and shows restricted registry limitations",async({page,request})=>{
 const {lab,headers}=await fixture(page,request);
 await page.goto("/imports");await page.getByRole("tab",{name:"Integrations",exact:true}).click();
 await page.getByRole("button",{name:/Add Home Assistant$/}).click();
 await expect(page.getByLabel("Username",{exact:true})).toHaveCount(0);
 await expect(page.getByRole("checkbox",{name:"Allow unencrypted NUT transport",exact:true})).toHaveCount(0);
 await expect(page.getByRole("checkbox",{name:"Verify TLS certificate",exact:true})).toBeChecked();
 await page.getByLabel("Name",{exact:true}).fill("Browser Home Assistant");
 await page.getByLabel("Controller URL",{exact:true}).fill("https://home-assistant.example");
 await page.getByLabel("API key",{exact:true}).fill("synthetic-browser-ha-token");
 await page.getByRole("button",{name:"Add connection",exact:true}).click();
 await expect(page.getByText("Browser Home Assistant",{exact:true})).toBeVisible();
 const connections=await (await request.get(`/api/integrations/connections?labId=${lab.id}`,{headers})).json();
 const connection=connections.find((row:{name:string})=>row.name==="Browser Home Assistant");
 expect(connection.authKind).toBe("api-key");expect(connection.hasSecret).toBe(true);expect(connection.healthPollingEnabled).toBe(false);expect(JSON.stringify(connection)).not.toContain("synthetic-browser-ha-token");
 const view:import("../src/lib/types").ExternalHealthView={sourceIdentity:"a".repeat(64),pollingEnabled:false,intervalSeconds:60,lastCheckedAt:null,error:null,bindings:[],monitors:[],warnings:["Home Assistant registry access is unavailable; entity-only inventory is shown."],readings:[{providerRecordId:"entity:synthetic",recordName:"MQTT temperature",key:"state",label:"Temperature",value:21.5,unit:"°C",health:"unknown",reportedHealth:"unknown",observedAt:new Date().toISOString(),stale:false,collectionError:null}]};
 await page.route(`**/api/integrations/connections/${connection.id}/readings`,route=>route.fulfill({json:view}));
 await page.goto(`/external-health?connectionId=${connection.id}`);
 await expect(page.getByText(view.warnings![0],{exact:true})).toBeVisible();
 await expect(page.getByRole("heading",{name:"MQTT temperature",exact:true})).toBeVisible();
 await expect(page.getByRole("cell",{name:"21.5 °C",exact:true})).toBeVisible();
 await expect(page.getByRole("checkbox",{name:"Polling",exact:true})).not.toBeChecked();
 await expect(page.getByRole("button",{name:"Create monitor",exact:true})).toHaveCount(0);
 const polling=page.getByRole("checkbox",{name:"Polling",exact:true});await polling.focus();await page.keyboard.press("Space");await expect(polling).toBeChecked();
 const accessibility=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa"]).analyze();expect(accessibility.violations).toEqual([]);
});

test("availability history filters lab events, saves retention and snoozes a device", async ({ page, request }) => {
  const { device, peer, lab, headers } = await fixture(page, request);
  await page.goto("/monitoring");
  const history = page.locator("details").filter({ hasText: "Availability history" });
  await history.locator("summary").click();
  await expect(history.getByText("Events", { exact: true })).toBeVisible();
  await history.getByRole("combobox", { name: "Device", exact: true }).selectOption(device.id);
  await expect(history.locator("tbody").getByText(peer.hostname, { exact: true })).toHaveCount(0);
  await history.getByLabel("Retention (days)").fill("45");
  const saved = page.waitForResponse(response => response.url().endsWith("/history/settings"));
  await history.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).ok()).toBeTruthy();
  await page.goto(`/devices/${device.id}`);
  await page.getByRole("tab", { name: "Monitoring" }).click();
  await history.locator("summary").click();
  await history.getByRole("button", { name: /^Maintenance ·/ }).click();
  await expect(history.getByRole("button", { name: "Clear" })).toBeVisible();
  const response = await request.get(`/api/device-monitors/history?labId=${lab.id}`, { headers });
  expect((await response.json()).policy.retentionDays).toBe(45);
  await history.getByRole("button", { name: "Clear" }).click();
  await expect(history.getByRole("button", { name: "Clear" })).toHaveCount(0);
  await page.goto("/discovery");
  await expect(page.getByRole("textbox", { name: /Passive ARP interface Linux ARP cache/ })).toBeVisible();
  const actions = page.getByRole("button", { name: "Actions", exact: true });
  if (await actions.isVisible()) await actions.click();
  await expect(page.getByRole("textbox", { name: "Passive ARP interface", exact: true })).toBeVisible();
});

test("admin service access uses the active lab and closes a one-time credential", async ({ page, request }) => {
  const { lab } = await fixture(page, request);
  await page.goto("/admin");
  const panel = page.locator("details").filter({ hasText: "Service tokens" }).first();
  await panel.locator("summary").first().click();
  await expect(panel).toContainText(lab.name);
  await expect(panel.getByLabel("Read inventory")).toBeChecked();
  await expect(panel.getByLabel("Apply changes")).not.toBeChecked();
  await panel.getByLabel("Ingest observations").check();
  await panel.getByLabel("Source", { exact: true }).fill("fixture-agent");
  const endpoint = `/api/admin/machine/${lab.id}/tokens`;
  // The browser fixture serves HTTP. HTTPS issuance is tested by Fastify
  // injection through a trusted proxy, never by weakening the runtime check.
  await panel.getByRole("button", { name: "Create", exact: true }).first().click();
  await expect(panel.getByRole("alert")).toContainText("HTTPS");
  await page.route(endpoint, async route => {
    expect(route.request().postDataJSON()).toEqual({ source: "fixture-agent", capabilities: ["read","ingest"], expiresInDays: 90 });
    await route.fulfill({ json: { token: "fixture-placeholder" } });
  });
  await panel.getByRole("button", { name: "Create", exact: true }).first().click();
  await expect(panel.getByText("fixture-placeholder")).toBeVisible();
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel.getByText("fixture-placeholder")).toHaveCount(0);
  await expect(panel.getByLabel("URL", { exact: true })).toBeVisible();
});
