// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { registerWorktreeResources } from "./worktree-resource-ipc";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
  },
}));
const sender = {};
const request = vi.fn().mockResolvedValue([]);
const call = async (action: string, ...args: unknown[]) => handlers.get("daemon:" + action)!(sender, ...args);
beforeEach(() => {
  request.mockClear();
  registerWorktreeResources(request, (event) => event === sender);
});

it("forwards all four worktree commands through the validated daemon transport", async () => {
  const environmentId = "a".repeat(64);
  const revision = "b".repeat(64);
  await call("preview-worktree-caches", "ws");
  await call("clean-worktree-caches", [{ environmentId, revision }], "ws");
  await call("list-environment-archives", "ws");
  await call("environment-archive-operation", { action: "restore", archiveId: revision, workspaceId: "ws" });
  expect(request.mock.calls.map(([url, init]) => [url, init && JSON.parse(init.body)])).toEqual([
    ["/worktrees", { action: "preview_cache", workspace_id: "ws" }],
    [
      "/worktrees",
      {
        action: "clean_cache",
        workspace_id: "ws",
        selections: [{ environment_id: environmentId, revision }],
      },
    ],
    ["/worktrees/archives?workspace_id=ws", undefined],
    ["/worktrees/archives", { action: "restore", workspace_id: "ws", archive_id: revision }],
  ]);
});
it("rejects untrusted senders and invalid selections before dispatch", async () => {
  for (const handle of handlers.values()) {
    await expect((async () => handle({}))()).rejects.toThrow("Invalid worktree management window");
  }
  await expect(call("clean-worktree-caches", [{ environmentId: "/path" }])).rejects.toThrow();
  await expect(
    call("environment-archive-operation", { action: "restore", archiveId: "/path" }),
  ).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
