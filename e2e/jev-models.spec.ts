import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { JEV_MODEL_PRESETS } from "../packages/core/types/jev";
import { TestApiClient } from "./fixtures";

test("a workspace can pin a local Jev revision without downloading weights or starting inference", async ({ page }) => {
  const id = randomUUID();
  const api = new TestApiClient();
  await api.login(`jev-${id}@multica.ai`, "Decision reviewer");
  const slug = `jev-${id}`;
  const workspace = await api.ensureWorkspace("Decision review", slug);
  expect(workspace.slug).toBe(slug);
  const unexpected: string[] = [];
  try {
    await api.markUserOnboarded();
    await page.addInitScript(token => localStorage.setItem("multica_token", token), api.getToken()!);
    await page.route(/huggingface\.co|\/jev[/-]models\b|\/v1\/system-?one\b/, route => {
      unexpected.push(new URL(route.request().url()).pathname);
      return route.abort();
    });
    await page.goto(`/${slug}/settings?tab=jev`, { waitUntil: "domcontentloaded" });
    const source = page.getByRole("combobox", { name: "Model source", exact: true });
    const model = page.getByRole("combobox", { name: "Select local model", exact: true });
    const save = page.getByRole("button", { name: "Save Jev configuration", exact: true });
    const persist = async () => {
      const request = page.waitForResponse(response =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === `/api/workspaces/${workspace.id}/jev-config`);
      await save.click();
      const response = await request;
      expect(response.ok()).toBe(true);
      await expect(save).toBeDisabled();
      return response.json();
    };

    await expect(source).toHaveValue("agent_context");
    await source.selectOption("local");
    await expect(page.getByText("Web mode cannot download host models. Open the desktop app.")).toBeVisible();
    await expect(page.getByText("Not installed", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Confirm and download" })).toHaveCount(0);
    const [small, large] = JEV_MODEL_PRESETS;
    await expect(model).toHaveValue(`${small.id}@${small.revision}`);
    await expect(model.getByRole("option", { name: /decider-2b.*v12/ })).toHaveCount(1);
    await expect(model.getByRole("option", { name: /decider-4b.*v3/ })).toHaveCount(1);
    await model.selectOption(`${large.id}@${large.revision}`);
    expect(await persist()).toMatchObject({
      workspace_id: workspace.id,
      config: { source: "local", model_id: large.id, model_revision: large.revision },
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(model).toHaveValue(`${large.id}@${large.revision}`);
    await source.selectOption("agent_context");
    const restored = await persist();
    expect(restored.config.source).toBe("agent_context");
    expect(restored.config.model_id).toBeFalsy();
    expect(restored.config.model_revision).toBeFalsy();
    expect(unexpected).toEqual([]);
  } finally {
    await api.deleteWorkspace();
  }
});
