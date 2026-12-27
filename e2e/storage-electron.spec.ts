import { test, expect } from "@playwright/test";
import { launchTestDesktop } from "./desktop-fixture";
import { createTestApi } from "./helpers";

test("desktop keeps pending work visible and limits deletion to the reviewed workspace", async () => {
  test.skip(process.env.MULTICA_RUN_DESKTOP_STORAGE_QA !== "1", "Requires the locally built Electron renderer");
  test.setTimeout(120_000);
  const api = await createTestApi();
  const { app, close } = await launchTestDesktop();
  try {
    const workspace = (await api.getWorkspaces()).find((row) => row.slug.startsWith("e2e-workspace-"));
    const token = api.getToken();
    if (!workspace || !token) throw new Error("Desktop fixture auth was not prepared");

    // The test main process serves a private storage report over real IPC.
    // It rejects any deletion outside the one reviewed directory.
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.evaluate((value) => {
      localStorage.setItem("multica_token", value);
      localStorage.setItem("multica-locale", "en");
      localStorage.setItem("multica:chat:isOpen", "false");
    }, token);
    await page.reload({ waitUntil: "domcontentloaded" });
    // Desktop projects the active tab through a memory router. File URL
    // fragments do not navigate it. Use the same event as a content link.
    await expect(page.locator("[data-tab-id]").first()).toBeVisible({ timeout: 30_000 });
    await page.evaluate((path) => {
      window.dispatchEvent(new CustomEvent("multica:navigate", {
        detail: { path, disposition: "push" },
      }));
    }, `/${workspace.slug}/settings?tab=storage`);
    await expect(page.getByText("Awaiting delivery", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Status unverified", { exact: true })).toBeVisible();
    const remove = page.getByRole("button", { name: "Delete workspace", exact: true });
    await expect(remove).toHaveCount(1);
    await remove.click();
    const dialog = page.getByRole("alertdialog", { name: "Delete Finished draft?" });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Finished draft", { exact: true })).toBeVisible();
    await remove.click();
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.getByText("Finished draft", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reveal in file manager" })).toHaveCount(2);
    await expect(remove).toHaveCount(0);
  } finally {
    await close();
    await api.cleanup();
  }
});
