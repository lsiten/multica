import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("reviewed tasks and acceptance stay tied to the delivered requirement", async ({ page }) => {
  test.setTimeout(90_000);
  const api = await createTestApi();
  const children: string[] = [];
  try {
    const slug = await loginAsDefault(page);
    const project = await api.createProject("Document delivery", { status: "in_progress" });
    const requirement = await api.createIssue("Offline copy", {
      kind: "requirement", project_id: project.id, status: "todo",
      description: "A saved document can be opened offline.",
    });
    const url = `/${slug}/issues/${requirement.identifier}`;
    const overview = page.getByRole("region", { name: "Requirement", exact: true });
    const openReview = async (input: Record<string, unknown>) => {
      // The disconnected runtime proposes a review via the real task-token
      // route. Only the signed-in member responds, through the issue editor.
      const request = await api.createHumanRequestFixture(requirement.id, input);
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await overview.getByRole("button", { name: "View review" }).click();
      const card = overview.locator(`[data-human-request-id="${request.id}"]`);
      await expect(card).toBeVisible();
      return {
        card,
        submit: async (label: string, decision: "approve" | "input") => {
          const pending = page.waitForResponse(response =>
            response.request().method() === "POST" &&
            response.url().endsWith(`/human-requests/${request.id}/respond`));
          await card.getByRole("button", { name: label, exact: true }).click();
          const response = await pending;
          expect(response.request().postDataJSON()).toMatchObject({ revision: request.revision, decision });
          expect(response.status()).toBe(200);
          return response.json();
        },
      };
    };
    const confirmation = await openReview({
      key: "requirement-confirm", kind: "confirmation", title: "Review the offline scope",
      action_label: "Confirm requirement", next: "Propose tasks for this version.",
    });
    await expect(confirmation.card).toContainText("A saved document can be opened offline.");
    await confirmation.submit("Confirm requirement", "approve");
    await expect(overview.getByRole("button", { name: "Approved v1" })).toBeVisible();
    await expect(overview.getByText("Ready to break down")).toBeVisible();

    const breakdown = await openReview({
      key: "requirement-breakdown", kind: "input", title: "Review the proposed work",
      action_label: "Create selected tasks", input_label: "Selected tasks", next: "Create the reviewed tasks.",
      requirement_plan: [
        { key: "save", title: "Write copy", owner: "member", deliverable: "Saved file", acceptance: "Opens offline" },
        { key: "notes", title: "Optional guide", owner: "unassigned", deliverable: "Guide", acceptance: "Readable offline" },
      ],
    });
    await breakdown.card.getByRole("textbox", { name: "Title for Write copy" }).fill("Save local copy");
    await breakdown.card.getByRole("checkbox", { name: "Include Optional guide" }).uncheck();
    const receipt = await breakdown.submit("Create selected tasks", "input");
    expect(receipt.response.created_issue_ids).toHaveLength(1);
    const child: string = receipt.response.created_issue_ids[0];
    children.push(child);
    expect(await api.getIssue(child)).toMatchObject({
      title: "Save local copy", parent_issue_id: requirement.id, project_id: project.id,
    });
    await api.updateIssue(child, { status: "done" });

    const evidence = "Reopened the saved document with networking disabled.";
    const acceptance = await openReview({
      key: "requirement-acceptance", kind: "confirmation", title: "Review evidence",
      action_label: "Accept delivery", next: "Record acceptance for this version.",
      acceptance_checks: [{ label: "Opens offline", evidence, issue_ids: [child] }],
    });
    await expect(acceptance.card).toContainText(evidence);
    await expect(acceptance.card.getByRole("link", { name: "Save local copy" }).first()).toBeVisible();
    await acceptance.submit("Accept delivery", "approve");
    await expect(overview.getByText("Delivery accepted", { exact: true })).toBeVisible();
    const reloadLifecycle = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(response =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === `/api/issues/${requirement.id}/requirement`),
        page.reload(),
      ]);
      expect(response.status()).toBe(200);
      return response.json();
    };
    expect(await reloadLifecycle()).toMatchObject({
      issue_id: requirement.id, confirmed_revision: 1, delivery_ready: true, accepted_revision: 1,
    });
    await expect(overview.getByText("Delivery accepted", { exact: true })).toBeVisible();

    await api.updateIssue(child, { status: "todo" });
    const reopened = await reloadLifecycle();
    expect(reopened).toMatchObject({ issue_id: requirement.id, confirmed_revision: 1, delivery_ready: false });
    expect(reopened).not.toHaveProperty("accepted_revision");
    await expect(overview.getByRole("button", { name: "Approved v1" })).toBeVisible();
    await expect(overview.getByText("Delivery accepted", { exact: true })).toHaveCount(0);
  } finally {
    for (const id of children) await api.deleteIssue(id);
    await api.cleanup();
  }
});

test("a project requirement stays in scope from creation to a required delivery goal", async ({ page }) => {
  test.setTimeout(120_000);
  const api = await createTestApi();
  let createdId: string | undefined;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const project = await api.createProject("Offline export", { status: "in_progress" });
    await api.createIssue("Optional format", { project_id: project.id, kind: "requirement" });
    await api.createIssue("Unrelated issue", { project_id: project.id });
    await page.goto(`/${slug}/projects/${project.id}?tab=issues&project_tab=requirements`);
    const requirements = page.getByRole("region", { name: "Requirements", exact: true });
    await expect(requirements.getByRole("link", { name: /Optional format/ })).toBeVisible();
    await expect(requirements.getByText("Unrelated issue")).toHaveCount(0);
    await requirements.getByRole("button", { name: "New requirement" }).click();
    const form = page.getByRole("dialog");
    await expect(form.getByRole("button", { name: "Requirement", exact: true })).toBeVisible();
    await form.getByRole("textbox", { name: /^Title\b|Issue title/i }).fill("Export without a network connection");
    const creation = page.waitForResponse(response =>
      response.request().method() === "POST" && response.status() === 201 &&
      new URL(response.url()).pathname.replace(/\/$/, "") === "/api/issues");
    await form.getByRole("button", { name: "Create issue", exact: true }).click();
    const created = await (await creation).json();
    createdId = created.id;
    expect(created).toMatchObject({ kind: "requirement", project_id: project.id });
    const link = requirements.getByRole("link", { name: /Export without a network connection/ });
    await expect(link).toHaveAttribute("href", `/${slug}/issues/${created.identifier}`);
    const search = requirements.getByRole("searchbox", { name: "Search requirements" });
    await search.fill(created.identifier);
    await expect(link).toBeVisible();
    await expect(requirements.getByRole("link", { name: /Optional format/ })).toHaveCount(0);
    await search.clear();
    await requirements.getByRole("button", { name: "Delivery batches" }).click();
    await page.getByRole("button", { name: "New batch" }).click();
    const batch = page.getByRole("dialog", { name: "New batch" });
    await batch.getByLabel("Batch name").fill("Offline release");
    await batch.getByLabel("Due", { exact: true }).fill("2032-11-15");
    await batch.getByRole("checkbox", { name: /Export without a network connection/ }).click();
    await expect(batch.getByRole("checkbox", { name: "Required", exact: true })).toBeChecked();
    await batch.getByRole("button", { name: "Save", exact: true }).click();
    await expect(batch).toBeHidden();
    await expect(page.getByText(/Required items accepted 0 of 1/)).toBeVisible();
    await page.getByRole("tab", { name: "Requirements", exact: true }).click();
    await requirements.getByRole("button", { name: "Required 1" }).click();
    await expect(link).toBeVisible();
    await expect(requirements.getByText("Offline release", { exact: true })).toBeVisible();
    await expect(requirements.getByRole("link", { name: /Optional format/ })).toHaveCount(0);
    await requirements.getByRole("button", { name: "Project supervision" }).click();
    const supervision = page.getByRole("region", { name: "Project supervision", exact: true });
    await supervision.getByRole("button", { name: "Supervision settings" }).click();
    const settings = page.getByRole("dialog", { name: "Supervision settings" });
    const enable = settings.getByRole("switch", { name: "Enable project supervision" });
    await expect(enable).not.toBeChecked();
    await enable.click();
    const focus = settings.getByRole("checkbox", { name: "Required deliveries only" });
    await expect(focus).not.toBeChecked();
    await focus.click();
    const saving = page.waitForResponse(response =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.endsWith(`/projects/${project.id}/supervision`));
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    const saved = await saving;
    expect(saved.ok()).toBe(true);
    expect(await saved.json()).toMatchObject({
      enabled: true,
      config: { goal_mode: "delivery" },
      snapshot: { required_total: 1, required_remaining: 1 },
    });
    await page.reload();
    await expect(supervision.getByText("Required deliveries only", { exact: true })).toBeVisible();
    await expect(supervision.getByText("Required items accepted 0 of 1", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("tab", { name: "Requirements", exact: true }).click();
    await expect(link).toBeVisible();
    await expect(requirements.getByRole("button", { name: "No open batch 1" })).toBeVisible();
    await expect.poll(() => requirements.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/issues/${created.identifier}$`));
    expect(errors).toEqual([]);
  } finally {
    if (createdId) await api.deleteIssue(createdId);
    await api.cleanup();
  }
});
