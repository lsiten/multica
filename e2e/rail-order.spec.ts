import { test, expect, type Page } from "@playwright/test";
import { RAIL_SPACES } from "../packages/core/paths/spaces";
import { loginAsDefault, reloadAppPage } from "./helpers";

const railOrder = (page: Page) =>
  page
    .locator("[data-slot='app-rail'] [data-rail-item]")
    .evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.railItem));

async function dragOnto(page: Page, from: string, to: string) {
  const rail = page.locator("[data-slot='app-rail']");
  const source = await rail.locator(`[data-rail-item='${from}']`).boundingBox();
  const target = await rail.locator(`[data-rail-item='${to}']`).boundingBox();
  if (!source || !target) throw new Error("rail item is not on screen");
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2, target.y + target.height / 2, { steps: 12 });
  await page.mouse.move(source.x + source.width / 2, target.y + target.height / 2 + 2, { steps: 2 });
  await page.mouse.up();
}

test("rail spaces reorder by drag and keep their order", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const slug = await loginAsDefault(page);
  await page.evaluate(() => localStorage.removeItem("multica_rail_order"));
  await reloadAppPage(page);

  await expect.poll(() => railOrder(page)).toEqual(RAIL_SPACES);

  // A drag that starts but moves nothing must not open Chat on release.
  const chat = await page.locator("[data-slot='app-rail'] [data-rail-item='chat']").boundingBox();
  if (!chat) throw new Error("rail item is not on screen");
  await page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2);
  await page.mouse.down();
  await page.mouse.move(chat.x + chat.width / 2, chat.y + chat.height / 2 + 10, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(await railOrder(page)).toEqual(RAIL_SPACES);
  await expect(page).toHaveURL(new RegExp(`/${slug}/issues`));

  // Dropping Chat on Work must not also open Chat.
  await dragOnto(page, "chat", "work");
  await expect.poll(() => railOrder(page)).toEqual(["applications", "chat", "work", "docs", "team", "meetings", "autopilots"]);
  await expect(page).toHaveURL(new RegExp(`/${slug}/issues`));

  await dragOnto(page, "work", "autopilots");
  const reordered = ["applications", "chat", "docs", "team", "meetings", "autopilots", "work"];
  await expect.poll(() => railOrder(page)).toEqual(reordered);

  await reloadAppPage(page);
  await expect.poll(() => railOrder(page)).toEqual(reordered);

  // A plain click after a drag still works.
  await page.locator("[data-rail-item='chat'] a").click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/chat`));
});
