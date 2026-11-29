// @vitest-environment node
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import type { GitComparisonSelection, ProjectDirectorySource } from "@/data/project-directory";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { workspaceReviewPeer } from "@/data/workspace-review-peers";
import { checkoutChangePagesOptions, checkoutChangesOptions, checkoutIndexOptions, checkoutPatchOptions } from "./checkout-git";
import { runtimeListOptions } from "./runtimes";

const frame = vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
  return vi.fn();
});
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "fixture" }));
vi.mock("@/data/native-workspace-rtc", () => ({
  canUseNativePeerConnection: () => true,
  loadNativePeerConnection: async () => Peer,
}));

class Channel extends EventTarget {
  readyState = "connecting";
  send(value: string) {
    const request = JSON.parse(value);
    const body = frame(request);
    const reply = body ? { id: request.id, result: body } : { id: request.id, error: "bad_request" };
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(reply) }));
  }
  close() { this.readyState = "closed"; }
}

class Peer extends EventTarget {
  readonly iceGatheringState = "complete";
  readonly channel = new Channel();
  readonly localDescription = { type: "offer", sdp: "v=0\r\n" };
  createDataChannel() { return this.channel; }
  async createOffer() { return this.localDescription; }
  async setLocalDescription() {}
  async setRemoteDescription() { this.channel.readyState = "open"; }
  close() { this.channel.close(); }
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = {
  workspaceId: uuid(1), workspaceSlug: "fixture", userId: "owner", projectId: uuid(2),
  resourceId: uuid(3), runtimeId: uuid(4), rootPath: "/fixture/project",
} as const satisfies ProjectDirectorySource;
const parent = "a".repeat(64);
const leaf = "b".repeat(64);
const index = "c".repeat(64);
const head = "a".repeat(40);
const selectedPath = "src/selected.ts";
const file = { path: selectedPath, status: "M", preview: "text", additions: 2, deletions: 1 };
const otherFile = { ...file, path: "src/other.ts" };
const status = {
  index_id: index, head, branch: "main",
  files: [{ path: selectedPath, index_code: "M", working_code: "M", staged: true, unstaged: true,
    untracked: false, conflicted: false, unsupported: false }],
};
const header = (commit: boolean) => ({
  repository: source.rootPath, branch: "topic", target: "main",
  head, target_head: "d".repeat(40), base: "e".repeat(40), dirty: false, committed: true, commit_only: commit,
});
function manifest(data: { readonly commit: boolean; readonly offset?: number; readonly selected?: boolean }) {
  const { commit, offset = 0, selected } = data;
  const version = selected ? leaf : parent;
  const total = selected ? 1 : 2;
  return {
    version_id: version, ...(selected ? { parent_version_id: parent } : offset === 0 ? { git_metadata_only: true } : {}),
    header: header(commit), review: { snapshot_id: version, state: "draft", comment: "", merged_commit: "" },
    page: { files: [selected || offset ? file : otherFile], total_files: total, next_offset: offset + 1,
      has_more: offset + 1 < total, additions: 2, deletions: 1 },
  };
}
const patchPage = (offset: number) => ({
  version_id: leaf, path: selectedPath, preview: "text",
  page: { lines: [{ kind: offset ? "remove" : "add", text: "selected content" }], next_line: offset + 1, has_more: !offset },
});

function captureHTTP(review?: (request: Record<string, unknown>) => unknown) {
  const reads: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const command = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path.endsWith("/mirror/config")) return Response.json({ ice_servers: [] });
    if (path.endsWith("/workspace-peer")) return command.action === "close" ? new Response(null, { status: 204 }) : Response.json({
      session_id: uuid(9), expires_at: new Date(Date.now() + 30_000).toISOString(), sdp: { type: "answer", sdp: "v=0\r\n" },
    });
    reads.push(command);
    return Response.json({ page: review?.(command) ?? null });
  }));
  return reads;
}

async function warmCheckout() {
  workspaceReviewPeer(source);
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
}

const client = new QueryClient();
beforeEach(() => { frame.mockReset(); api.setToken("checkout-token"); });
afterEach(() => {
  invalidateSessionEpoch();
  client.clear();
  api.setToken(null);
  vi.unstubAllGlobals();
});

it.each(["commit", "branch"] as const)("routes a warmed %s comparison and explicit bounded patch through one peer", async (kind) => {
  const http = captureHTTP();
  const commit = kind === "commit";
  frame.mockImplementation((command) => {
    if (command.op === "git.review.capabilities") return { git_review: true };
    if (command.action === "git_manifest") return manifest({ commit, selected: !!command.version_id });
    if (command.action === "files") return manifest({ commit, offset: command.offset });
    if (command.action === "file") return patchPage(command.offset ?? 0);
    return null;
  });
  await warmCheckout();
  const selection: GitComparisonSelection = commit ? { kind, sha: head } : { kind, target: "main" };
  const changes = checkoutChangesOptions(source, selection);

  const snapshot = await client.fetchQuery(changes);
  if (!snapshot) throw new TypeError("Expected comparison metadata");
  const next = await new InfiniteQueryObserver(client, checkoutChangePagesOptions(source, snapshot)).fetchNextPage();
  expect(next.data?.pages[1]?.page.files).toEqual([file]);
  expect(frame.mock.calls.map(([command]) => command.action ?? command.op)).toEqual(["git.review.capabilities", "git_manifest", "files"]);
  expect(frame.mock.calls[1]?.[0]).toMatchObject({ op: "git.review", git_scope: kind, limit: 50 });
  const patch = checkoutPatchOptions(source, { snapshot, path: selectedPath });
  await client.fetchInfiniteQuery(patch);
  const loaded = await new InfiniteQueryObserver(client, patch).fetchNextPage();

  expect(http).toEqual([]);
  expect(frame.mock.calls.slice(3).map(([command]) => command)).toEqual([
    expect.objectContaining({ op: "git.review", action: "git_manifest", version_id: parent, file_path: selectedPath }),
    expect.objectContaining({ op: "git.review", action: "file", version_id: leaf, file_path: selectedPath, limit: 100 }),
    expect.objectContaining({ op: "git.review", action: "file", version_id: leaf, file_path: selectedPath, limit: 100, offset: 1 }),
  ]);
  expect(loaded.data?.pages.map((page) => page?.page?.lines[0]?.kind)).toEqual(["add", "remove"]);
});

it.each(["warm", "cold"] as const)("keeps the %s index overview metadata-only and binds the selected staged file", async (connection) => {
  const http = captureHTTP();
  frame.mockImplementation((command) => {
    if (command.op === "git.review.capabilities") return { git_review: true };
    if (command.index_side === "overview") return { kind: "index", status };
    if (command.action === "index") return { kind: "index", status, staged_version_id: leaf };
    return patchPage(0);
  });
  if (connection === "warm") await warmCheckout();
  else client.setQueryData(runtimeListOptions(source.workspaceId).queryKey, [{
    id: source.runtimeId, daemon_id: "host", owner_id: source.userId, workspace_id: source.workspaceId,
    name: "Checkout runtime", runtime_mode: "local", provider: "codex", launch_header: "", device_info: "",
    visibility: "private", status: "online", last_seen_at: null, created_at: "", updated_at: "",
    metadata: { capabilities: ["workspace-review-peer-v1"] },
  }]);
  const overview = await client.fetchQuery(checkoutIndexOptions(source));
  expect(frame.mock.calls.map(([command]) => command.index_side ?? command.op)).toEqual(["git.review.capabilities", "overview"]);
  if (!overview) throw new TypeError("Expected index overview");

  await client.fetchInfiniteQuery(checkoutPatchOptions(source, { status: overview, side: "staged", path: selectedPath }));

  expect(http).toEqual([]);
  expect(frame.mock.calls[2]?.[0]).toMatchObject({ action: "index", index_side: "staged", index_id: index, head, branch: "main", file_path: selectedPath });
  expect(frame.mock.calls[3]?.[0]).toMatchObject({ action: "file", version_id: leaf, file_path: selectedPath, limit: 100 });
});

it.each(["legacy", "portable"] as const)("continues the exact snapshot on a replacement %s peer", async (mode) => {
  const http = captureHTTP((request) => request.action === "files" ? manifest({ commit: false, offset: 1 })
    : request.action === "git_manifest" ? manifest({ commit: false, selected: true }) : patchPage(0));
  const grant = Math.floor(Date.now() / 1000 + 120).toString(16).padStart(16, "0") + "a".repeat(64);
  frame.mockImplementation((command) => {
    if (command.op === "git.review.capabilities") return { git_review: true };
    if (command.action === "files") return manifest({ commit: false, offset: 1 });
    if (command.file_path && command.action === "git_manifest") return { ...manifest({ commit: false, selected: true }), git_grant: grant };
    if (command.action === "file") return patchPage(0);
    return { ...manifest({ commit: false }), ...(mode === "portable" ? { git_grant: grant } : {}) };
  });
  await warmCheckout();
  const comparison = checkoutChangesOptions(source, { kind: "branch", target: "main" });
  const snapshot = await client.fetchQuery(comparison);
  if (!snapshot) throw new TypeError("Expected comparison metadata");
  const observer = new InfiniteQueryObserver(client, checkoutChangePagesOptions(source, snapshot));
  const unsubscribe = observer.subscribe(() => {});
  workspaceReviewPeer(source)?.close(false);
  await warmCheckout();
  frame.mockClear();

  const next = await observer.fetchNextPage();
  expect(next.data?.pages[1]?.page.files).toEqual([file]);
  const patch = await client.fetchInfiniteQuery(checkoutPatchOptions(source, { snapshot, path: selectedPath }));

  if (mode === "portable") {
    expect(http).toEqual([]);
    expect(frame.mock.calls.map(([command]) => command)).toEqual([
      { id: 1, op: "git.review.capabilities" },
      expect.objectContaining({ action: "files", version_id: parent, offset: 1, git_grant: grant }),
      expect.objectContaining({ action: "git_manifest", version_id: parent, file_path: selectedPath, git_grant: grant }),
      expect.objectContaining({ action: "file", version_id: leaf, file_path: selectedPath }),
    ]);
  } else {
    expect(frame).not.toHaveBeenCalled();
    expect(http).toEqual([
      expect.objectContaining({ scope: "checkout", action: "files", version_id: parent, target: "main", offset: 1 }),
      expect.objectContaining({ scope: "checkout", action: "git_manifest", version_id: parent, file_path: selectedPath, target: "main" }),
      expect.objectContaining({ scope: "checkout", action: "file", version_id: leaf, file_path: selectedPath, target: "main", limit: 100 }),
    ]);
  }
  expect(patch.pages[0]?.page?.lines[0]?.text).toBe("selected content");
  unsubscribe();
});

it("probes a legacy peer once before using authenticated comparison fallback", async () => {
  const http = captureHTTP(() => manifest({ commit: false }));
  await warmCheckout();

  const options = checkoutChangesOptions(source, { kind: "branch", target: "main" });
  await client.fetchQuery(options);
  await new QueryObserver(client, options).refetch();

  expect(frame.mock.calls.map(([command]) => command.op)).toEqual(["git.review.capabilities"]);
  expect(http).toEqual([0, 1].map(() => expect.objectContaining({
    scope: "checkout", action: "git_manifest", git_metadata_only: true, git_scope: "branch", target: "main",
  })));
});

it("does not start a fallback after the originating account epoch was invalidated", async () => {
  const http = captureHTTP();
  await warmCheckout();
  const pending = client.fetchInfiniteQuery(checkoutPatchOptions(source, {
    snapshot: { version_id: parent, header: header(false) }, path: selectedPath,
  }));

  invalidateSessionEpoch();
  await expect(pending).rejects.toThrow("checkout review session changed");

  expect(http).toEqual([]);
  expect(frame).not.toHaveBeenCalled();
});
