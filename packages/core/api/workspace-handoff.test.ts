// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { ApiClient } from "./client";
import type { WorkspaceHandoffRequest } from "../types/workspace-handoff";

const id = "11111111-1111-4111-8111-111111111111";
const request: WorkspaceHandoffRequest = {
  id,
  source: {
    runtime_id: "22222222-2222-4222-8222-222222222222",
    task_id: "33333333-3333-4333-8333-333333333333",
    file_id: "44444444-4444-4444-8444-444444444444",
    path: "/task",
  },
  destination: {
    runtime_id: "55555555-5555-4555-8555-555555555555",
    project_resource_id: "66666666-6666-4666-8666-666666666666",
    relative_path: "assets/sample.bin",
  },
};

afterEach(() => {
  setCurrentWorkspace(null, null);
  vi.unstubAllGlobals();
});

it("starts, reads, and cancels the requested handoff in the explicit workspace", async () => {
  setCurrentWorkspace("ambient-workspace", "ambient-id");
  const route = "/api/local-reviews/workspace-handoffs";
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (headers.get("X-Workspace-ID") !== "chosen-workspace" || headers.get("X-Workspace-Slug") !== ""
      || headers.get("Authorization") !== "Bearer test-token") return new Response(null, { status: 403 });
    const path = new URL(url).pathname;
    if (init.method === "POST" && path === route && typeof init.body === "string") {
      expect(JSON.parse(init.body)).toEqual(request);
      return Response.json({ id, state: "starting" }, { status: 202 });
    }
    if (path !== `${route}/${id}` || init.body) return new Response(null, { status: 404 });
    if (init.method === "GET") return Response.json({ id, state: "receiving" });
    return Response.json({ id, state: "canceled" });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test", { getToken: () => "test-token" });

  expect(await client.startWorkspaceHandoff("chosen-workspace", request)).toEqual({ id, state: "starting" });
  expect(await client.getWorkspaceHandoff("chosen-workspace", id)).toEqual({ id, state: "receiving" });
  expect(await client.cancelWorkspaceHandoff("chosen-workspace", id)).toEqual({ id, state: "canceled" });
  expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET", "DELETE"]);
});

it.each([
  { id, state: { claimed: "copied" } },
  { id, state: "copied", error: "target_failed" },
  { id: request.source.file_id, state: "copied" },
])("rejects a malformed or mismatched copy receipt", async (receipt) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(receipt)));
  const client = new ApiClient("https://api.example.test");
  await expect(client.getWorkspaceHandoff("workspace", id)).rejects.toThrow("Invalid workspace handoff receipt");
});

it("requests explicit move intent without changing the handoff body", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).search).toBe("?intent=move");
    expect(JSON.parse(String(init.body))).toEqual(request);
    return Response.json({ id, state: "moved", result: { moved: true, directory: false, bytes: 12 } });
  }));
  const client = new ApiClient("https://api.example.test");
  await expect(client.startWorkspaceHandoff("workspace", request, "move")).resolves.toEqual({ id, state: "moved", result: { moved: true } });
});

it("keeps completion unconfirmed for an unfamiliar server state", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ id, state: "reconciling" })));
  const client = new ApiClient("https://api.example.test");
  await expect(client.getWorkspaceHandoff("workspace", id)).resolves.toEqual({ id, state: "unknown" });
});

it("preserves valid byte progress and ignores malformed optional progress", async () => {
  const valid = { id, state: "receiving", progress: { received_bytes: 50, total_bytes: 100 } };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(valid))
    .mockResolvedValueOnce(Response.json({ ...valid, progress: { received_bytes: 101, total_bytes: 100 } })));
  const client = new ApiClient("https://api.example.test");
  await expect(client.getWorkspaceHandoff("workspace", id)).resolves.toEqual(valid);
  await expect(client.getWorkspaceHandoff("workspace", id)).resolves.toMatchObject({ id, state: "receiving", progress: undefined });
});

it("posts a bodyless move-completion request in the saved workspace and reads a verified move receipt", async () => {
  setCurrentWorkspace("ambient-workspace", "ambient-id");
  const route = `/api/local-reviews/workspace-handoffs/${id}/complete-move`;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const valid = new URL(url).pathname === route && init.method === "POST" && init.body === undefined
      && headers.get("X-Workspace-ID") === "chosen-workspace" && headers.get("X-Workspace-Slug") === ""
      && headers.get("Authorization") === "Bearer test-token";
    return valid ? Response.json({ id, state: "moved" }) : new Response(null, { status: 403 });
  }));
  const client = new ApiClient("https://api.example.test", { getToken: () => "test-token" });
  await expect(client.completeWorkspaceHandoffMove("chosen-workspace", id)).resolves.toEqual({ id, state: "moved" });
});

it("preserves a known retained-source conflict without accepting it as a completed move", async () => {
  const receipt = { id, state: "copied", error: "workspace_handoff_source_rejected" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(receipt, { status: 409 })));
  const client = new ApiClient("https://api.example.test");
  await expect(client.completeWorkspaceHandoffMove("workspace", id)).resolves.toEqual(receipt);
});

it.each([
  { id: request.source.file_id, state: "moved" },
  { id, state: "moved", error: "source_unconfirmed" },
  { id, state: "copied" },
])("rejects an invalid move completion receipt", async (receipt) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(receipt)));
  const client = new ApiClient("https://api.example.test");
  await expect(client.completeWorkspaceHandoffMove("workspace", id)).rejects.toThrow("Invalid workspace handoff move receipt");
});
