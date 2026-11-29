// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

afterEach(() => vi.unstubAllGlobals());

const reportId = "981b0792-4fdd-45a6-9d2d-b0e6de0ba898";

it("adapts an unknown test status without reporting a pass", async () => {
  const summary = { id: reportId, created_at: "2026-11-29T00:00:00Z", status: "future", device_id: null };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify([summary]))));
  const client = new ApiClient("https://example.test");

  await expect(client.listE2EReports("workspace", "task")).resolves.toEqual([{ ...summary, status: "unknown" }]);
});

it("rejects a missing test detail and omits malformed evidence", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: reportId })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: reportId, result: { screenshot: "not a base64 image" } })));
  vi.stubGlobal("fetch", fetch);
  const client = new ApiClient("https://example.test");

  await expect(client.getE2EReport("workspace", "task", reportId)).rejects.toThrow("Invalid test report");
  await expect(client.getE2EReport("workspace", "task", reportId)).resolves.toEqual({ id: reportId, result: { screenshot: null } });
});

it("preserves ordered step outcomes and ignores step data with unknown actions", async () => {
  const steps = [
    { kind: "open", status: "passed", duration_ms: 180 },
    { kind: "assert_text", status: "failed", duration_ms: 3000 },
    { kind: "click", status: "skipped", duration_ms: 0 },
  ];
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ id: reportId, result: { steps } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      id: reportId, result: { output: "run finished", steps: [{ ...steps[0], kind: "future-action" }] },
    }))));
  const client = new ApiClient("https://example.test");

  await expect(client.getE2EReport("workspace", "task", reportId)).resolves.toMatchObject({ result: { steps } });
  await expect(client.getE2EReport("workspace", "task", reportId)).resolves.toEqual({ id: reportId, result: { output: "run finished" } });
});
