import { expect, test, type Page } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

async function checkWorkbenchHeader(page: Page, mobile: boolean) {
  const workbench = page.getByTestId("project-workbench");
  const toggle = workbench.getByRole("button", { name: "Toggle right sidebar", exact: true });
  const pane = workbench.getByTestId("project-workbench-right");
  const overview = pane.getByRole("tab", { name: "Overview", exact: true });
  const activity = pane.getByRole("region", { name: "Activity", exact: true });
  const togglePane = async (open: boolean) => {
    await toggle.click({ timeout: 5000 });
    await expect(toggle).toHaveAttribute("aria-pressed", String(open));
    if (open) await expect(pane).toBeVisible();
    else await expect(pane).toBeHidden();
  };

  // Mobile starts on Chat alone. Wide screens already show the project pane.
  await expect(toggle).toHaveAttribute("aria-pressed", String(!mobile));
  if (mobile) await togglePane(true);
  await overview.click();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  await togglePane(false);
  await togglePane(true);
  await expect(overview).toHaveAttribute("aria-selected", "true");

  await pane.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(activity).toBeVisible();
  await togglePane(false);
  await togglePane(true);
  await expect(activity).toBeVisible();
  await activity.getByTestId("project-workbench-activity-back-btn").click();
  await expect(activity).toBeHidden();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  if (mobile) {
    await pane.getByTestId("project-workbench-back-chat").click();
    await expect(pane).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
  }
}

for (const width of [360, 390, 1440]) {
  test(`project tabs leave the sidebar toggle reachable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const api = await createTestApi();
    try {
      const project = await api.createProject("Project with a long title for header navigation");
      const slug = await loginAsDefault(page);
      const workspace = (await api.getWorkspaces()).find((entry) => entry.slug === slug);
      await page.goto(`/${slug}/projects/${project.id}`, { waitUntil: "domcontentloaded" });
      if (workspace?.feature_flags?.multica_v1) {
        await checkWorkbenchHeader(page, width < 768);
        return;
      }
      for (const tab of ["Overview", "Activity"]) {
        await page.getByRole("tab", { name: tab, exact: true }).click();
        await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
        const toggle = page.getByRole("button", { name: "Toggle right sidebar", exact: true });
        await toggle.click({ timeout: 5000 });
        if (width < 768) {
          await expect(page.getByRole("dialog")).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("dialog")).toBeHidden();
        } else {
          await toggle.click();
        }
      }
    } finally {
      await api.cleanup();
    }
  });
}

test("opening a project on Activity keeps the selected tab in view on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await createTestApi();
  try {
    const project = await api.createProject("Project with a long title for header navigation");
    const slug = await loginAsDefault(page);
    const workspace = (await api.getWorkspaces()).find((entry) => entry.slug === slug);
    await page.goto(`/${slug}/projects/${project.id}?tab=activity`, { waitUntil: "domcontentloaded" });

    if (workspace?.feature_flags?.multica_v1) {
      const workbench = page.getByTestId("project-workbench");
      const activity = workbench.getByRole("region", { name: "Activity", exact: true });
      await expect(activity).toBeVisible();
      await expect(activity.locator("header").getByText("Activity", { exact: true })).toBeInViewport({ ratio: 0.99 });
      await activity.getByTestId("project-workbench-panel-close-btn").click();
      await expect(activity).toBeHidden();
      await expect(workbench.getByTestId("project-workbench-toggle-right-btn")).toHaveAttribute("aria-pressed", "false");
      return;
    }
    const activityTab = page.getByRole("tab", { name: "Activity", exact: true });
    await expect(activityTab).toHaveAttribute("aria-selected", "true");
    await expect(activityTab).toBeInViewport({ ratio: 0.99 });
  } finally {
    await api.cleanup();
  }
});
