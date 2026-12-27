import { test as base, expect, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";
import {
  mockMirrorBrowserUI,
  PHYSICAL_LABEL,
  PHYSICAL_PIXEL,
  RUNTIME_ID,
  SYSTEM_LABEL,
  SYSTEM_PIXEL,
  visibleVideoPixel,
} from "./runtime-vscreen-fixtures";

const worker =
  process.env.TEST_PARALLEL_INDEX ?? process.env.TEST_WORKER_INDEX ?? "0";
const run =
  process.env.E2E_RUN_ID ??
  `${Date.now().toString(36)}-${process.pid.toString(36)}`;
const test = base.extend<{
  identity: { workspaceId: string; userId: string; slug: string };
}>({
  identity: async ({ context }, use) => {
    const api = new TestApiClient();
    try {
      const login = await api.login(
        `e2e-mirror-${worker}-${run}@multica.ai`,
        "E2E Mirror User",
      );
      const workspace = await api.ensureWorkspace(
        "E2E Mirror",
        `e2e-mirror-${worker}-${run}`,
      );
      await api.markUserOnboarded();
      const token = api.getToken();
      const userId: string | undefined = login?.user?.id;
      if (!token || !userId) throw new Error("Mirror browser UI login is incomplete");
      await context.addInitScript((authToken) => {
        localStorage.setItem("multica_token", authToken);
        localStorage.setItem("multica:chat:isOpen", "false");
      }, token);
      await use({ workspaceId: workspace.id, userId, slug: workspace.slug });
    } finally {
      await api.cleanup();
    }
  },
});

const surface = (page: Page) => page.getByRole("region", { name: "Runtime screen" });
const picker = (page: Page) =>
  surface(page).getByRole("button", { name: "Screen source", exact: true });
const sourceList = (page: Page) =>
  page.getByRole("listbox", { name: "Screen source", exact: true });
const mirrorStatus = (page: Page, text: string) =>
  surface(page).getByRole("status").filter({ hasText: text }).first();

async function chooseSource(page: Page, label: string) {
  await picker(page).click();
  const option = sourceList(page).getByTitle(label, { exact: true });
  await option.click();
  await expect(option).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(sourceList(page)).toBeHidden();
}

async function openMirror(page: Page, slug: string) {
  await page.goto(`/${slug}/runtimes/${RUNTIME_ID}/mirror`, {
    waitUntil: "domcontentloaded",
  });
  await expect(surface(page)).toBeVisible({ timeout: 30_000 });
  await expect(picker(page)).toBeEnabled({ timeout: 15_000 });
}

async function expectSyntheticFrame(
  page: Page,
  label: string,
  pixel: number[],
) {
  // The compact trigger keeps the full label in its title.
  await expect(picker(page)).toHaveAttribute("title", label);
  await expect(mirrorStatus(page, "Live · View only")).toHaveText("Live · View only");
  await expect(surface(page).locator("video:visible")).toBeVisible();
  await expect
    .poll(async () => {
      const actual = await visibleVideoPixel(page);
      return actual?.every(
        (value, index) => Math.abs(value - pixel[index]) <= 3,
      );
    })
    .toBe(true);
}

test.describe("Runtime mirror (synthetic HTTP/RTC)", () => {
  test.use({ locale: "en-US" });
  test.beforeEach(async ({}, testInfo) => {
    testInfo.annotations.push({
      type: "acceptance-boundary",
      description:
        "Real shared browser route and auth; synthetic source catalog, grants and canvas RTC. Does not prove native capture or agent-desktop.",
    });
  });
  test.afterEach(async ({ page }, testInfo) => {
    if (!page.isClosed()) {
      await testInfo.attach("browser-ui-final", {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
  });

  test("two viewers independently switch physical and system sources", async ({
    page,
    context,
    identity,
  }, testInfo) => {
    const first = await mockMirrorBrowserUI(page, identity);
    const secondPage = await context.newPage();
    const second = await mockMirrorBrowserUI(secondPage, identity);
    try {
      await openMirror(page, identity.slug);
      await openMirror(secondPage, identity.slug);
      await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
      await expectSyntheticFrame(secondPage, PHYSICAL_LABEL, PHYSICAL_PIXEL);
      await chooseSource(page, SYSTEM_LABEL);
      await expectSyntheticFrame(page, SYSTEM_LABEL, SYSTEM_PIXEL);
      await expectSyntheticFrame(secondPage, PHYSICAL_LABEL, PHYSICAL_PIXEL);
      expect(first.created.at(-1)?.request.viewer_id).not.toBe(
        second.created.at(-1)?.request.viewer_id,
      );
      expect(second.created.map(({ request }) => request.source.kind)).toEqual([
        "physical",
      ]);
      await testInfo.attach("independent-viewer", {
        body: await secondPage.screenshot(),
        contentType: "image/png",
      });
      await secondPage.locator(`a[href="/${identity.slug}/runtimes"]`).last().click();
      await expect(secondPage).toHaveURL(
        new RegExp(`/${identity.slug}/runtimes$`),
        { timeout: 15_000 },
      );
      await expect.poll(() => second.closed).toContain(second.created[0].id);
      await expectSyntheticFrame(page, SYSTEM_LABEL, SYSTEM_PIXEL);
    } finally {
      if (!secondPage.isClosed()) await secondPage.close();
    }
  });

  test("rapid source switches discard a late response", async ({
    page,
    identity,
  }) => {
    const fixture = await mockMirrorBrowserUI(page, identity);
    await openMirror(page, identity.slug);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    fixture.holdNextSource = "system";
    await chooseSource(page, SYSTEM_LABEL);
    await expect.poll(() => fixture.held !== null).toBe(true);
    await chooseSource(page, PHYSICAL_LABEL);
    // The next peer waits for the outstanding session to be retired.
    await expect(picker(page)).toHaveAttribute("title", PHYSICAL_LABEL);
    const staleSession = await fixture.releaseHeld();
    await expect.poll(() => fixture.closed).toContain(staleSession);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    expect(fixture.polled).not.toContain(staleSession);
    expect(fixture.created.map(({ request }) => request.source.kind)).toEqual([
      "physical",
      "system",
      "physical",
    ]);
  });

  test("a removed source stays unavailable until another source is chosen", async ({
    page,
    identity,
  }) => {
    const fixture = await mockMirrorBrowserUI(page, identity);
    await openMirror(page, identity.slug);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    fixture.sources = ["system"];
    await surface(page)
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    const unavailable = "This screen is no longer available. Choose a current source.";
    await expect(picker(page)).toHaveAttribute("title", unavailable);
    await expect(mirrorStatus(page, unavailable)).toHaveText(unavailable);
    await expect(surface(page).locator("video")).toHaveCount(0);
    expect(fixture.created.some(({ request }) => request.source.kind === "system"))
      .toBe(false);
    await chooseSource(page, SYSTEM_LABEL);
    await expectSyntheticFrame(page, SYSTEM_LABEL, SYSTEM_PIXEL);
  });

  test("a viewer cannot send input or take over while awaiting control approval", async ({
    page,
    identity,
  }) => {
    const fixture = await mockMirrorBrowserUI(page, identity, { readerOnly: true });
    await openMirror(page, identity.slug);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    const expectReadOnly = async () => {
      await expect(surface(page).getByRole("button", { name: "Keyboard", exact: true })).toBeDisabled();
      await expect(surface(page).getByRole("button", {
        name: /^(Stop control|Take back control|Approve control)$/,
      })).toHaveCount(0);
      await expect(surface(page).getByRole("textbox", { name: "Input method" })).toHaveCount(0);
      await surface(page).locator("video:visible").click();
    };
    await expectReadOnly();
    expect(fixture.controlWrites).toEqual([]);
    await surface(page).getByRole("button", { name: "Request control", exact: true }).click();
    await expect(mirrorStatus(page, "Waiting for approval")).toHaveText("Streaming · Waiting for approval");
    await expectReadOnly();
    expect(fixture.controlWrites).toEqual(["POST /agent-desktop/control/request"]);
  });

  test("two fingers scroll the synthetic desktop and hiding tools still leaves a way to stop", async ({ page, identity }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const fixture = await mockMirrorBrowserUI(page, identity, { allowSyntheticControl: true });
    await openMirror(page, identity.slug);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    const mirror = surface(page);
    await mirror.getByRole("button", { name: "Request control", exact: true }).click();
    const stop = mirror.getByRole("button", { name: "Stop control", exact: true });
    await expect(stop).toBeVisible();
    const pad = mirror.getByRole("group", { name: "Trackpad", exact: true });
    await expect(pad).toBeInViewport();
    const box = await pad.boundingBox();
    if (!box || box.height < 56) throw new Error("Not enough room for a two-finger swipe");
    const cdp = await page.context().newCDPSession(page);
    const pair = (dy: number) => [0, 1].map(id => ({
      id, x: box.x + box.width * (0.35 + id * 0.3), y: box.y + box.height * 0.75 + dy,
    }));
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pair(0) });
      for (const dy of [-4, -9, -15, -24, -32]) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pair(dy) });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(() => fixture.inputs.length).toBeGreaterThan(0);
      await expect.poll(() => {
        const totals = new Map<number, number>();
        for (const sample of fixture.inputs) {
          if (sample.move_order) totals.set(sample.move_order.scroll_batch, sample.dy ?? 0);
        }
        return [...totals.values()].reduce((sum, delta) => sum + delta, 0);
      }).toBe(-2);
    } finally {
      await cdp.detach();
    }
    await page.setViewportSize({ width: 900, height: 390 });
    await mirror.getByRole("button", { name: "Hide tools", exact: true }).click();
    await expect(mirror.getByRole("button", { name: "Show tools", exact: true })).toBeInViewport();
    await expect(stop).toBeInViewport();
    await stop.click();
    await expect(mirror.getByRole("button", { name: "Request control", exact: true })).toBeVisible();
    expect(fixture.inputs.every(item => item.action === "scroll" && !item.dx &&
      item.move_order?.control_id === "fixture-control-lease")).toBe(true);
  });

  test("an empty source catalog explains the absence without a session", async ({
    page,
    identity,
  }) => {
    const fixture = await mockMirrorBrowserUI(page, identity);
    fixture.sources = [];
    await openMirror(page, identity.slug);
    await expect(
      mirrorStatus(page, "No authorized screens are available."),
    ).toHaveText("No authorized screens are available.");
    await expect(picker(page)).toHaveAttribute("title", "Choose a screen");
    await picker(page).click();
    await expect(sourceList(page)).toBeVisible();
    await expect(sourceList(page).getByRole("option")).toHaveCount(0);
    await expect(surface(page).locator("video")).toHaveCount(0);
    expect(fixture.created).toEqual([]);
  });

  test("screen-recording permission loss removes existing video", async ({
    page,
    identity,
  }) => {
    const fixture = await mockMirrorBrowserUI(page, identity);
    await openMirror(page, identity.slug);
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    // The catalog refreshes on open and polls while the picker is visible.
    await picker(page).click();
    await expect(sourceList(page).getByTitle(PHYSICAL_LABEL)).toHaveAttribute("aria-selected", "true");
    fixture.permission = "denied";
    await expect(
      mirrorStatus(
        page,
        "Screen recording permission is required on this runtime.",
      ),
    ).toHaveText("Screen recording permission is required on this runtime.", {
      timeout: 12_000,
    });
    await expect(surface(page).locator("video")).toHaveCount(0);
    await expect.poll(() => fixture.closed).toContain(fixture.created[0].id);
  });

  test("narrow layout keeps source and reconnect controls usable", async ({
    page,
    identity,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const runtimeName =
      "Browser UI runtime " + "long-runtime-name-".repeat(12);
    const fixture = await mockMirrorBrowserUI(page, identity, { runtimeName });
    await openMirror(page, identity.slug);
    await expect(page.getByText(runtimeName, { exact: true })).toBeVisible();
    await expectSyntheticFrame(page, PHYSICAL_LABEL, PHYSICAL_PIXEL);
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    await expect(surface(page)).toBeInViewport();
    await expect(picker(page)).toBeInViewport();
    await chooseSource(page, SYSTEM_LABEL);
    await expectSyntheticFrame(page, SYSTEM_LABEL, SYSTEM_PIXEL);
    const previous = fixture.created.at(-1)!;
    await surface(page)
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    await expect.poll(() => fixture.closed).toContain(previous.id);
    await expect.poll(() => fixture.created.at(-1)?.id).not.toBe(previous.id);
    expect(fixture.created.at(-1)?.request.source.kind).toBe("system");
    await expectSyntheticFrame(page, SYSTEM_LABEL, SYSTEM_PIXEL);
  });
});
