// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

const id = "11111111-1111-4111-8111-111111111111";
const ws = "22222222-2222-4222-8222-222222222222";
const isolatedRef = `refs/multica/handoffs/${id}`;
const request = {
  id,
  source: {
    runtime_id: "33333333-3333-4333-8333-333333333333",
    project_resource_id: "44444444-4444-4444-8444-444444444444",
    repository_resource_id: "55555555-5555-4555-8555-555555555555",
    path: "/source",
  },
  destination: {
    runtime_id: "66666666-6666-4666-8666-666666666666",
    project_resource_id: "77777777-7777-4777-8777-777777777777",
    repository_resource_id: "88888888-8888-4888-8888-888888888888",
    path: "/destination",
  },
  base_oid: "a".repeat(40),
  head_oid: "b".repeat(40),
};

afterEach(() => vi.unstubAllGlobals());

it("starts, checks and cancels in the selected workspace without transferring a Git payload", async () => {
  const endpoint = "https://api.example.test/api/local-reviews/git-handoffs";
  const wire = vi.fn(async (url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("X-Workspace-ID")).toBe(ws);
    if (url === endpoint && init?.method === "POST") {
      expect(JSON.parse(typeof init.body === "string" ? init.body : "")).toEqual(request);
      return new Response(JSON.stringify({ id, state: "receiving" }), { status: 202 });
    }
    if (url !== `${endpoint}/${id}` || init?.body) return new Response(null, { status: 400 });
    const receipt = init?.method === "DELETE" ? { id, state: "canceled" } : { id, state: "copied", isolated_ref: isolatedRef };
    return new Response(JSON.stringify(receipt));
  });
  vi.stubGlobal("fetch", wire);
  const client = new ApiClient("https://api.example.test");

  await expect(client.startWorkspaceGitHandoff(ws, request)).resolves.toEqual({ id, state: "receiving" });
  await expect(client.getWorkspaceGitHandoff(ws, id)).resolves.toEqual({ id, state: "copied", isolated_ref: isolatedRef });
  await expect(client.cancelWorkspaceGitHandoff(ws, id)).resolves.toEqual({ id, state: "canceled" });
});

it("reads staged Git bundle bytes without claiming publication and tolerates invalid optional progress", async () => {
  const receipt = { id, state: "receiving", progress: { received_bytes: 160, total_bytes: 160 } };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(receipt))
    .mockResolvedValueOnce(Response.json({ ...receipt, progress: { received_bytes: 161, total_bytes: 160 } })));
  const client = new ApiClient("https://api.example.test");
  await expect(client.getWorkspaceGitHandoff(ws, id)).resolves.toEqual(receipt);
  await expect(client.getWorkspaceGitHandoff(ws, id)).resolves.toMatchObject({ id, state: "receiving", progress: undefined });
});

it.each([
  { id, state: "copied" },
  { id, state: "copied", isolated_ref: "refs/heads/main" },
  { id: ws, state: "copied", isolated_ref: `refs/multica/handoffs/${ws}` },
  { id, state: "unknown", isolated_ref: isolatedRef },
])("rejects an invalid or unconfirmed publication receipt: %j", async (receipt) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(receipt))));
  await expect(new ApiClient("https://api.example.test").getWorkspaceGitHandoff(ws, id)).rejects.toThrow("Invalid Git handoff receipt");
});

it("leaves Git handoff unavailable if the API route is absent", async () => {
  const wire = vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 }));
  vi.stubGlobal("fetch", wire);

  await expect(new ApiClient("https://api.example.test").startWorkspaceGitHandoff(ws, request)).rejects.toMatchObject({ status: 404 });
  expect(wire).toHaveBeenCalledTimes(1);
});
