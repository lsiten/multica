// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

const api = new ApiClient("https://api.example.test");
const id = "0d2d93ca-ff41-4e78-ab58-1c26fca2d123";
function respond(body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  })));
}
afterEach(() => vi.unstubAllGlobals());

describe("delivery API boundary", () => {
  it("retains scoped review links and optional requirement metadata without trusting unknown assignees", async () => {
    const item = { id, identifier: "QA-2", title: "Release", phase: "acceptance", review_id: id, reviewer_id: id,
      assignee_type: "member", assignee_id: id, due_date: "2026-09-03", child_count: 2 };
    respond({ batches: [], requirements: [item, { ...item, assignee_type: "unknown", child_count: -1, review_id: "bad" }] });
    const { requirements } = await api.getProjectDelivery(id);
    expect(requirements[0]).toMatchObject(item);
    expect(requirements[1]?.assignee_type).toBeUndefined();
    expect(requirements[1]?.child_count).toBeUndefined();
    expect(requirements[1]?.review_id).toBeUndefined();
  });
  it("keeps management and newer projections optional", async () => {
    respond({ batches: [], requirements: [], can_manage: "yes" });
    const view = await api.getProjectDelivery(id);
    expect(view.can_manage).toBe(false);
    expect(view.handoffs).toEqual([]);
    expect(view.queue).toEqual([]);
  });

  it("reports broken delivery responses instead of displaying an empty project", async () => {
    respond({ batches: [], requirements: "invalid" });
    await expect(api.getProjectDelivery(id)).rejects.toThrow("Invalid delivery response");
  });

  it("rejects a response scoped to a different project before it reaches the cache", async () => {
    respond({ project_id: "1d2d93ca-ff41-4e78-ab58-1c26fca2d123", batches: [], requirements: [] });
    await expect(api.getProjectDelivery(id)).rejects.toThrow("Invalid delivery response");
  });

  it("distinguishes a receipt that does not exist from malformed receipt data", async () => {
    respond(null);
    await expect(api.getIssueWorkflowHandoff(id)).resolves.toBeNull();
    respond({ state: "sent" });
    await expect(api.getIssueWorkflowHandoff(id)).rejects.toThrow("Invalid delivery response");
  });

  it("does not confirm an invalid handoff response", async () => {
    respond({ id, state: "accepted" });
    await expect(api.acceptIssueWorkflowHandoff(id, id)).rejects.toThrow("Invalid delivery response");
  });
});
