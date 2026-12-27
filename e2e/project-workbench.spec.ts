import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("project workbench binds its Lead Agent and persists a chat turn across panel navigation and reload", async ({ page }) => {
  test.setTimeout(120_000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const workspace = (await api.getWorkspaces()).find((entry) => entry.slug === slug);
    expect(workspace).toBeDefined();
    test.skip(!workspace?.feature_flags?.multica_v1, "Project workbench requires the Multica 1.0 layout");
    const project = await api.createProject("Workbench browser smoke");
    const issue = await api.createIssue("Workbench browser issue", { project_id: project.id });
    const { agentId } = await api.createProgressFixture(issue.id, "completed");
    const agentName = new RegExp(agentId);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${slug}/projects/${project.id}?tab=chat`, { waitUntil: "domcontentloaded" });
    const workbench = page.getByTestId("project-workbench");
    await expect(workbench).toBeVisible({ timeout: 30_000 });
    const chooser = workbench.getByTestId("project-lead-chooser");
    await expect(chooser).toBeVisible();
    const binding = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith(`/projects/${project.id}`) && response.request().method() === "PUT",
    );
    await chooser.getByRole("option", { name: agentName }).click();
    const bound = await binding;
    expect(bound.ok(), await bound.text()).toBe(true);
    const { chat_session_id: sessionId } = await bound.json();
    expect(sessionId).toBeTruthy();
    await expect(workbench.getByTestId("project-lead-agent-trigger")).toHaveAccessibleName(agentName);

    const composer = workbench.locator('[data-mc="chat-input"]:visible [contenteditable="true"]').first();
    await composer.fill("Review the workbench smoke issue");
    const sent = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith(`/chat/sessions/${sessionId}/messages`) && response.request().method() === "POST",
    );
    await workbench.getByRole("button", { name: /^(Send|Steer|Queue message)$/ }).click();
    const received = await sent;
    expect(received.ok(), await received.text()).toBe(true);
    await expect(workbench.getByText("Review the workbench smoke issue", { exact: true })).toBeVisible();

    const toggle = workbench.getByRole("button", { name: "Toggle right sidebar" });
    if (await workbench.getByTestId("project-workbench-tab-issues").isVisible()) {
      await toggle.click();
      await expect(workbench.getByTestId("project-workbench-tab-issues")).toBeHidden();
    }
    await toggle.click();
    await expect(workbench.getByTestId("project-workbench-tab-issues")).toBeVisible({ timeout: 5_000 });
    await workbench.getByTestId("project-workbench-tab-issues").click();
    await expect(workbench.getByText(issue.title, { exact: true })).toBeVisible();
    await workbench.getByTestId("project-workbench-tab-overview").click();
    await expect(workbench.getByTestId("project-workbench-tab-overview")).toHaveAttribute("aria-selected", "true");
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(workbench.getByText("Review the workbench smoke issue", { exact: true })).toBeVisible({ timeout: 20_000 });
  } finally {
    await api.cleanup();
  }
});

test("resizing the workbench preserves an open information response", async ({ page }) => {
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const workspace = (await api.getWorkspaces()).find((entry) => entry.slug === slug);
    expect(workspace).toBeDefined();
    test.skip(!workspace?.feature_flags?.multica_v1, "Project workbench requires the Multica 1.0 layout");
    const project = await api.createProject("Workbench viewport smoke");
    const issue = await api.createIssue("Workbench information", { status: "in_progress", project_id: project.id });
    await api.createProgressFixture(issue.id, "completed", {
      kind: "needs_information",
      summary: "Please provide the deployment target.",
      missing: ["Deployment target"],
    });
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/${slug}/projects/${project.id}?project_tab=attention`, { waitUntil: "domcontentloaded" });
    const row = page.getByRole("region", { name: "Needs attention", exact: true }).locator(`[data-progress-issue-id="${issue.id}"]`);
    await row.getByRole("button", { name: "Provide information", exact: true }).click();
    await row.getByRole("textbox", { name: "Deployment target", exact: true }).fill("test cluster");
    await expect(row.getByRole("button", { name: "Submit operation" })).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(row.getByRole("textbox", { name: "Deployment target", exact: true })).toHaveValue("test cluster", { timeout: 5_000 });
    await row.getByRole("button", { name: "Submit operation", exact: true }).click();
    await expect.poll(async () => (await api.fixtureRuns(issue.id)).length).toBe(2);
  } finally {
    await api.cleanup();
  }
});
