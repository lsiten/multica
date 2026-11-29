// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readWorkspaceChildDirectory, readWorkspaceDirectory, readWorkspaceRootDirectory } from "./workspace-directory-query";
const read = vi.hoisted(()=>vi.fn());
const readPeer = vi.hoisted(() => vi.fn());
vi.mock("../../platform/local-review-pages",()=>({requestReviewPage:read}));
vi.mock("../../platform/workspace-review-metadata", () => ({ readWarmWorkspaceDirectory: readPeer }));
beforeEach(()=>{read.mockReset(); readPeer.mockReset();});
afterEach(() => vi.unstubAllGlobals());
const input={workspace_id:"ws",project_resource_id:"resource",path:"/project",runtime_id:"runtime"};
it("reads one immediate-child page without fetching the next page",async()=>{
 read.mockResolvedValueOnce({path:"/project",recursive:false,entries:[{path:".audit",directory:true,size:0}],next_offset:500,has_more:true,truncated:false});
 read.mockResolvedValueOnce({path:"/project",recursive:false,entries:[{path:"00-项目管理",directory:true,size:0}],next_offset:501,has_more:false,truncated:false});
 const result=await readWorkspaceDirectory(input,".",new AbortController().signal);
 expect(result.entries.map(entry=>entry.path)).toEqual([".audit"]);
 expect(read.mock.calls.map(([request])=>({relative:request.relative_path,offset:request.offset,recursive:request.recursive}))).toEqual([{relative:".",offset:0,recursive:false}]);
});
it("does not present a capped recursive result as a complete directory",async()=>{
 read.mockResolvedValueOnce({path:"/project",entries:[],truncated:true});
 await expect(readWorkspaceDirectory(input,".",new AbortController().signal)).rejects.toThrow(/Update/);
});

it("accepts an explicitly requested empty final page when a directory changes between reads",async()=>{
 read.mockResolvedValueOnce({path:"/project",recursive:false,entries:[],next_offset:500,has_more:false,truncated:false});
 expect((await readWorkspaceDirectory(input,".",new AbortController().signal,500)).entries).toHaveLength(0);
 expect(read.mock.calls[0]?.[0].offset).toBe(500);
});

it("preserves the peer listing revision when the next page switches to the API", async () => {
  const signal = new AbortController().signal;
  const revision = "a".repeat(64);
  const peer = { workspaceId: "ws", target: { scope: "directory", runtime_id: "runtime", project_resource_id: "resource", path: "/project" } } as const;
  readPeer.mockResolvedValueOnce({
    path: "src", entries: [{ path: "src/a.ts", size: 10, directory: false }],
    next_offset: 3, has_more: true, next_cursor: "cursor", listing_revision: revision,
  }).mockResolvedValueOnce(null);
  read.mockResolvedValueOnce({
    path: "/project", entries: [{ path: "src/b.ts", size: 20, directory: false }],
    next_offset: 4, has_more: false, recursive: false, listing_revision: revision,
  });

  const first = await readWorkspaceChildDirectory(input, { path: "src", offset: 0, peer }, signal);
  expect(first.next).toEqual({ offset: 3, cursor: "cursor", revision });
  const second = await readWorkspaceChildDirectory(input, { path: "src", offset: 3, cursor: "cursor", revision, peer }, signal);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ relative_path: "src", offset: 3, snapshot_id: revision }), signal);
  expect(second.entries.map((entry) => entry.path)).toEqual(["src/b.ts"]);
});

it("reads a stale root continuation through the API with the same revision", async () => {
  const signal = new AbortController().signal;
  const revision = "a".repeat(64);
  const peer = { workspaceId: "ws", target: { scope: "checkout", runtime_id: "runtime", project_resource_id: "resource", path: "/project" } } as const;
  const authority = { path: "/project", entries: [], recursive: false, truncated: false,
    directory_id: "b".repeat(64), file_operations_supported: true, listing_revision: revision };
  const entry = { path: "cached-page.txt", directory: false, size: 3 };
  readPeer.mockResolvedValueOnce({
    path: "", entries: [{ ...entry, path: "different-snapshot.txt" }],
    next_offset: 2, has_more: false, listing_revision: "c".repeat(64),
  });
  read.mockResolvedValueOnce({ ...authority, entries: [entry], next_offset: 2, has_more: false });

  const page = await readWorkspaceRootDirectory(input, { authority, peer, offset: 1, cursor: "old", revision }, signal);

  expect(page.entries).toEqual([entry]);
  expect(read).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ relative_path: ".", offset: 1, snapshot_id: revision }), signal);
});

it("uses owning-runtime IPC for directory continuation and keeps its rows metadata-only", async () => {
  const signal = new AbortController().signal;
  const revision = "a".repeat(64);
  const localRead = vi.fn().mockResolvedValue({
    path: "/project", recursive: false, entries: [{ path: "src/a.ts", size: 10, directory: false,
      file_id: "26d9d04d-5c45-40b6-bb58-c60e7d59433c", modified_at_ms: 1_700_000_000_000 }],
    next_offset: 3, has_more: true, listing_revision: revision,
  });
  vi.stubGlobal("window", { daemonAPI: { readLocalReviewPage: localRead } });
  const taskInput = { ...input, project_resource_id: undefined, task_id: "task" };
  const page = await readWorkspaceChildDirectory(taskInput, { path: "src", offset: 1, revision, preferLocal: true }, signal);
  expect(localRead).toHaveBeenCalledWith(expect.objectContaining({
    action: "workspace_files", scope: "run", relative_path: "src", recursive: false, offset: 1, snapshot_id: revision,
  }), expect.any(String));
  expect(page.entries).toEqual([{
    path: "src/a.ts", size: 10, directory: false, modified_at_ms: 1_700_000_000_000, metadataOnly: true,
  }]);
  expect(page.next).toEqual({ offset: 3, revision });
  expect(read).not.toHaveBeenCalled();
  expect(readPeer).not.toHaveBeenCalled();

  localRead.mockResolvedValueOnce(null);
  read.mockResolvedValue({ path: "/project", entries: [], recursive: false, next_offset: 3, has_more: false });
  await readWorkspaceChildDirectory(taskInput, { path: "src", ...page.next, offset: 3, preferLocal: true }, signal);
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ relative_path: "src", offset: 3, snapshot_id: revision }), signal);
});
