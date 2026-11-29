// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { noopLogger } from "../logger";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { ApiClient } from "./client";
import { setSchemaLogger } from "./schema";
import { WorkspaceItemContractError } from "./workspace-item";

const ws = "d659c2df-5518-4164-b32d-3ea24ec5fd8f";
const request = {
  runtime_id: "6b7567ed-ddb9-4fd9-a726-730ace275bd3", project_resource_id: "eb4fd229-98b7-4164-8c37-a2516a5f677e",
  path: "/checkout", relative_path: "docs/readme.md",
};
const selectedItem = {
  path: request.relative_path, directory: false, size: 18, file_id: "fd125285-978f-4fc0-90ef-428e484f9fd5",
  directory_id: "a".repeat(64), directory_revision: 4, content_revision: "b".repeat(64),
};

afterEach(() => {
  vi.unstubAllGlobals();
  setCurrentWorkspace(null, null);
  setSchemaLogger(noopLogger);
});

it("resolves one relative workspace entry through an explicitly scoped authenticated request", async () => {
  setCurrentWorkspace("wrong-ambient-workspace", "unused-id");
  const fetch = vi.fn(() => Promise.resolve(Response.json(selectedItem)));
  vi.stubGlobal("fetch", fetch);
  const api = new ApiClient("https://api.test");
  api.setToken("test-token");

  await expect(api.resolveWorkspaceItem(ws, request)).resolves.toEqual(selectedItem);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.test/api/local-reviews/workspace-item", expect.objectContaining({
    method: "POST", body: JSON.stringify(request), headers: expect.objectContaining({
      Authorization: "Bearer test-token", "X-Workspace-ID": ws, "X-Workspace-Slug": "",
    }),
  }));
});

it("rejects malformed and differently selected identities and redacts the malformed response", async () => {
  const warn = vi.fn();
  setSchemaLogger({ ...noopLogger, warn });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...selectedItem, directory: "private-response" }))
    .mockResolvedValueOnce(Response.json({ ...selectedItem, path: "docs/different.md" }))
    .mockResolvedValueOnce(Response.json({ ...selectedItem, content_revision: "B".repeat(64) }));
  vi.stubGlobal("fetch", fetch);
  const api = new ApiClient("https://api.test");

  await expect(api.resolveWorkspaceItem(ws, request)).rejects.toBeInstanceOf(WorkspaceItemContractError);
  await expect(api.resolveWorkspaceItem(ws, request)).rejects.toBeInstanceOf(WorkspaceItemContractError);
  await expect(api.resolveWorkspaceItem(ws, request)).rejects.toBeInstanceOf(WorkspaceItemContractError);
  await expect(api.resolveWorkspaceItem(ws, { ...request, relative_path: "../escaped" })).rejects.toBeInstanceOf(WorkspaceItemContractError);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ received: "[redacted]" }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private-response");
});

it("does not return a selected identity after client auth is replaced", async () => {
  let complete: ((response: Response) => void) | undefined;
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>((resolve) => { complete = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const api = new ApiClient("https://api.test");
  api.setToken("original");
  const result = api.resolveWorkspaceItem(ws, request);
  api.setToken("updated");
  expect(fetch.mock.lastCall?.[1].signal?.aborted).toBe(true);
  complete?.(Response.json(selectedItem));
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
});
