import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { parseWorktreeCacheResults } from "@multica/core/types/managed-worktree";
import {
  parseWorktreeArchiveResults,
  parseWorktreeArchiveSummaries,
} from "@multica/core/types/worktree-archives";
import { requestWorktreeArchive } from "./worktree-archive-request";
import { requestWorktreeCaches } from "./worktree-cache-request";

export function registerWorktreeResources(
  request: (path: string, init?: RequestInit) => Promise<unknown>,
  trusted: (event: IpcMainInvokeEvent) => boolean,
) {
  const check = (event: IpcMainInvokeEvent) => {
    if (!trusted(event)) throw new Error("Invalid worktree management window");
  };
  const post = (path: string, body: unknown) =>
    request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const cache = async (body: unknown) => parseWorktreeCacheResults(await post("/worktrees", body));

  ipcMain.handle("daemon:preview-worktree-caches", (event, workspaceId: unknown) => {
    check(event);
    return requestWorktreeCaches({ action: "preview_cache", workspace_id: workspaceId }, cache);
  });
  ipcMain.handle("daemon:clean-worktree-caches", (event, selections: unknown, workspaceId: unknown) => {
    check(event);
    return requestWorktreeCaches({ action: "clean_cache", workspace_id: workspaceId, selections }, cache);
  });
  ipcMain.handle("daemon:list-environment-archives", async (event, workspaceId: unknown) => {
    check(event);
    if (workspaceId !== undefined && (typeof workspaceId !== "string" || !workspaceId)) {
      throw new Error("Invalid workspace id");
    }
    const query = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : "";
    return parseWorktreeArchiveSummaries(await request(`/worktrees/archives${query}`));
  });
  ipcMain.handle("daemon:environment-archive-operation", (event, input: unknown) => {
    check(event);
    return requestWorktreeArchive(input, async (body) =>
      parseWorktreeArchiveResults(await post("/worktrees/archives", body)),
    );
  });
}
