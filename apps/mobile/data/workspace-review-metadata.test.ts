// @vitest-environment node
import { InfiniteQueryObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "./api";
import type { ProjectDirectorySource } from "./project-directory";
import { invalidateSessionEpoch } from "./session-epoch";
import { connectWorkspaceReviewPeer, setWorkspaceReviewAppBackgrounded, workspaceReviewPeer } from "./workspace-review-peers";
import {
  directoryEntriesOptions, directoryPreviewOptions, directoryRowIdentityOptions, invalidateProjectDirectories,
} from "./queries/project-directory";
import { checkoutBranchesOptions, checkoutHistoryOptions } from "./queries/checkout-git";
import { nextWorkspacePreviewOffset, projectFilePreviewRangesOptions } from "./queries/project-file-preview-ranges";
import { runtimeListOptions } from "./queries/runtimes";

const fixture = vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
  return { native: true, directoryPosition: false, historyPosition: false, directoryAuthority: false, holdChannelOpen: false,
    offerRejection: undefined as "capacity" | "throttled" | undefined,
    previewRevision: "2".repeat(64), previewSize: 8, frame: vi.fn(), nativeLoad: vi.fn<() => Promise<void>>() };
});
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "fixture" }));
vi.mock("./native-workspace-rtc", () => ({
  canUseNativePeerConnection: () => fixture.native,
  loadNativePeerConnection: async () => {
    await fixture.nativeLoad();
    return Peer;
  },
}));

class Channel extends EventTarget {
  readyState = "connecting";
  send(value: string) {
    const message = JSON.parse(value);
    const result = fixture.frame(message);
    if (result) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: message.id, result }) }));
  }
  close() { this.readyState = "closed"; }
}

class Peer extends EventTarget {
  static instances: Peer[] = [];
  iceGatheringState = "complete";
  readonly channel = new Channel();
  localDescription = { type: "offer", sdp: "v=0\r\n" };
  remoteApplied = false;

  constructor() {
    super();
    Peer.instances.push(this);
  }

  createDataChannel(label: string, options: unknown) {
    expect(label).toBe("workspace-review-v1");
    expect(options).toEqual({ id: 2, negotiated: true, ordered: true });
    return this.channel;
  }
  async createOffer() { return this.localDescription; }
  async setLocalDescription() {}
  async setRemoteDescription() {
    this.remoteApplied = true;
    if (!fixture.holdChannelOpen) this.openChannel();
  }
  openChannel() {
    this.channel.readyState = "open";
    this.channel.dispatchEvent(new Event("open"));
  }
  close() { this.channel.close(); }
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rootId = "1".repeat(64);
const fileId = uuid(5);
const boundRevision = "2".repeat(64);
const source = {
  workspaceId: uuid(1), userId: "fixture-owner", workspaceSlug: "fixture", projectId: uuid(2),
  resourceId: uuid(3), runtimeId: uuid(4), rootPath: "/fixture/project",
} as const satisfies ProjectDirectorySource;
const file = { path: "src/readme.md", directory: false, size: 8, modified_at_ms: 1_700_000_000_000 } as const;
const content = { text: "content!", encoding: "utf8", offset: 0, next_offset: 8, size: 8, has_more: false };
const rootDirectory = {
  path: source.rootPath, entries: [{ path: "src", directory: true, size: 0 }],
  directory_id: rootId, recursive: false, next_offset: 1, has_more: false,
  file_operations_supported: true, file_operation_identity_supported: true,
};
const record = { sha: "a".repeat(40), subject: "Readme" };
const history = { head: record.sha, commits: [record], next_offset: 1, has_more: false };
const previousHistory = { ...history, commits: [{ sha: "b".repeat(40), subject: "Previous commit" }], next_offset: 2 };
const nextDirectoryFile = { ...file, path: "next.md" };

function installFixture(delayedRefresh?: Promise<void>, fallbackRevision = boundRevision, cancelReads = false,
  refreshStatus?: number, refreshWait?: string, relayInstance?: string) {
  const observed: { path: string; body: unknown }[] = [];
  let refreshes = 0;
  fixture.frame.mockImplementation(({ op, cursor, path }) => {
    if (op === "directories.list" && path === "") {
      return { path: "", entries: rootDirectory.entries, next_offset: 1, has_more: false };
    }
    if (op === "directories.list") return cursor
      ? { path: "src", entries: [{ ...file, path: "src/second.md" }], next_offset: 2, has_more: false }
      : { path: "src", entries: [file], next_offset: 1, has_more: true, next_cursor: "childCursor" };
    if (op === "file.preview") return {
      path: file.path, content_revision: fixture.previewRevision,
      content: fixture.previewRevision === boundRevision ? content : { ...content, text: "changed!" },
    };
    if (op === "git.history") return cursor
      ? { ...history, commits: [{ ...record, sha: "b".repeat(40) }], next_offset: 2 }
      : { ...history, has_more: true, next_cursor: "historyCursor" };
    if (op === "git.branches") return { branches: ["main"], has_more: false };
    return null;
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const requestUrl = new URL(url);
    const path = requestUrl.pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    observed.push({ path, body });
    if (path.endsWith("/mirror/config") || path.endsWith("/workspace-peer") || path.endsWith("/workspace-item")) {
      const headers = new Headers(init.headers);
      expect(headers.get("Authorization")).toBe("Bearer fixture-bearer");
      expect(headers.get("X-Workspace-ID")).toBe(source.workspaceId);
      expect(headers.get("X-Workspace-Slug")).toBe("");
    }
    if (path.endsWith("/mirror/config")) return Response.json({ ice_servers: [] });
    if (path.endsWith("/workspace-peer")) {
      if (body.action !== "offer") expect(requestUrl.searchParams.get("relay_instance")).toBe(relayInstance ?? null);
      if (body.action === "close") return new Response(null, { status: 204 });
      if (body.action === "refresh") {
        if (++refreshes === 1 && refreshStatus) {
          return Response.json({ error: "refresh failed" }, {
            status: refreshStatus, headers: refreshWait ? { "Retry-After": refreshWait } : undefined,
          });
        }
        await delayedRefresh;
      }
      if (body.action === "offer") {
        expect(requestUrl.searchParams.get("claim_affinity")).toBe("1");
        expect(requestUrl.searchParams.get("parallel_reads")).toBe("1");
        expect(requestUrl.searchParams.get("directory_positions")).toBe("1");
        expect(requestUrl.searchParams.get("history_positions")).toBe("1");
        if (fixture.offerRejection) {
          const rejection = fixture.offerRejection;
          fixture.offerRejection = undefined;
          return rejection === "capacity"
            ? Response.json({ code: "workspace_review_peer_capacity_reached" }, { status: 429 })
            : Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "7" } });
        }
      }
      return Response.json({
        session_id: uuid(7),
        ...(relayInstance && { relay_instance: relayInstance }),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        ...(body.action === "offer" ? {
          sdp: { type: "answer", sdp: "v=0\r\n" }, parallel_reads: true, cancel_reads: cancelReads,
          ...(fixture.directoryPosition ? { directory_positions: true } : {}),
          ...(fixture.historyPosition ? { history_positions: true } : {}),
          ...(fixture.directoryAuthority ? { directory_authority: { directory_id: rootId, file_operations_supported: true } } : {}),
        } : {}),
      });
    }
    if (path.endsWith("/workspace-item")) return Response.json({
      ...file, size: fixture.previewSize, file_id: fileId, directory_id: rootId, directory_revision: 1, content_revision: fixture.previewRevision,
    });
    if (body?.action === "git_history") return Response.json({
      page: body.offset === 1 && body.head === history.head ? previousHistory :
        fixture.historyPosition && !body.offset ? { ...history, has_more: true } : history,
    });
    if (body?.action === "file_content") return Response.json({ page: {
      path: file.path, file_id: fileId, directory_id: rootId, content_revision: fallbackRevision, content,
    } });
    if (body?.action === "workspace_files" && body.relative_path === "src") {
      return Response.json({ page: { ...rootDirectory, entries: [file] } });
    }
    if (body?.action === "workspace_files" && body.offset === 1 && body.snapshot_id === boundRevision) {
      return Response.json({ page: { ...rootDirectory, listing_revision: boundRevision, next_offset: 2, entries: [nextDirectoryFile] } });
    }
    return Response.json({ page: fixture.directoryPosition
      ? { ...rootDirectory, listing_revision: boundRevision, has_more: true }
      : rootDirectory });
  }));
  return observed;
}

const client = new QueryClient();
function cachePreviewRuntime() {
  client.setQueryData(runtimeListOptions(source.workspaceId).queryKey, [{
    id: source.runtimeId, daemon_id: "fixture-host", owner_id: source.userId, workspace_id: source.workspaceId,
    name: "Fixture", runtime_mode: "local", provider: "codex", launch_header: "", device_info: "",
    visibility: "private", status: "online", last_seen_at: null, created_at: "", updated_at: "",
    metadata: { capabilities: [
      "workspace-review-peer-v1", "workspace-review-preview-v1", "workspace-review-preview-ranges-v1", "workspace-item-v1",
    ] },
  }]);
}

it.each(["history", "branches"] as const)("reads the App initial Git %s on the cold scoped peer", async (kind) => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.holdChannelOpen = true;
  const pending = kind === "history" ? client.fetchInfiniteQuery(checkoutHistoryOptions(source)) : client.fetchQuery(checkoutBranchesOptions(source));
  await vi.advanceTimersByTimeAsync(0);
  expect(Peer.instances[0]?.remoteApplied).toBe(true);
  expect(fixture.frame).not.toHaveBeenCalled();
  expect(wire.some(({ path }) => path.endsWith("/execute"))).toBe(false);
  Peer.instances[0]?.openChannel();
  expect(await pending).toMatchObject(kind === "history" ? { pages: [{ ...history, has_more: true }], pageParams: [{ offset: 0 }] } : ["main"]);
  expect(wire.some(({ path }) => path.endsWith("/execute"))).toBe(false);
  expect(fixture.frame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: kind === "history" ? "git.history" : "git.branches" }));
});

it("shares one cold offer and sends both reads when the directory and Git open together", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.directoryAuthority = true;
  fixture.holdChannelOpen = true;

  const listing = client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  const commits = client.fetchInfiniteQuery(checkoutHistoryOptions(source));
  await vi.advanceTimersByTimeAsync(0);
  expect(Peer.instances).toHaveLength(1);
  expect(Peer.instances[0]?.remoteApplied).toBe(true);
  expect(fixture.frame).not.toHaveBeenCalled();

  Peer.instances[0]?.openChannel();
  expect((await listing).pages[0]).toMatchObject({ entries: rootDirectory.entries, metadataOnly: true });
  expect((await commits).pages[0]).toMatchObject({ commits: [record] });
  expect(fixture.frame.mock.calls.map(([request]) => request.op).sort()).toEqual(["directories.list", "git.history"]);
  expect(wire.map(({ path }) => path)).toEqual([
    `/api/runtimes/${source.runtimeId}/mirror/config`,
    "/api/local-reviews/workspace-peer",
  ]);
});

beforeEach(() => {
  Peer.instances = [];
  fixture.native = true;
  fixture.directoryPosition = false;
  fixture.directoryAuthority = false;
  fixture.historyPosition = false;
  fixture.holdChannelOpen = false;
  fixture.offerRejection = undefined;
  fixture.previewRevision = boundRevision;
  fixture.previewSize = file.size;
  fixture.nativeLoad.mockReset().mockResolvedValue(undefined);
  fixture.frame.mockReset();
  api.setToken("fixture-bearer");
});

it("starts the ICE request while the native WebRTC module is still loading", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.directoryAuthority = true;
  const nativeModule = Promise.withResolvers<void>();
  fixture.nativeLoad.mockReturnValueOnce(nativeModule.promise);

  const pending = client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  void pending.catch(() => undefined);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(wire.map(({ path }) => path)).toEqual([`/api/runtimes/${source.runtimeId}/mirror/config`]);
    expect(Peer.instances).toHaveLength(0);
  } finally {
    nativeModule.resolve();
  }

  expect((await pending).pages[0]).toMatchObject({ entries: rootDirectory.entries, metadataOnly: true });
  expect(wire.map(({ path }) => path)).toEqual([
    `/api/runtimes/${source.runtimeId}/mirror/config`,
    "/api/local-reviews/workspace-peer",
  ]);
});

it.each(["account change", "offline"] as const)("sends no offer after %s while preparing a native peer", async (interruption) => {
  vi.useFakeTimers();
  const wire = installFixture();
  const nativeModule = Promise.withResolvers<void>();
  fixture.nativeLoad.mockReturnValueOnce(nativeModule.promise);
  expect(workspaceReviewPeer(source)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(wire).toHaveLength(1);
  if (interruption === "account change") invalidateSessionEpoch();
  else onlineManager.setOnline(false);

  nativeModule.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(Peer.instances).toHaveLength(0);
  expect(wire.map(({ path }) => path)).toEqual([`/api/runtimes/${source.runtimeId}/mirror/config`]);
});

it("reads the App first directory page over a relay-bearing offer while ICE gathering is incomplete", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.directoryAuthority = true;
  const original = Peer.prototype.setLocalDescription;
  vi.spyOn(Peer.prototype, "setLocalDescription").mockImplementationOnce(async function (this: Peer) {
    await original.call(this);
    this.iceGatheringState = "gathering";
    this.localDescription.sdp += "a=candidate:1 1 udp 16777215 192.0.2.2 42000 typ relay\r\n";
  });
  const pending = client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer"))).toHaveLength(1);
  const listing = await pending;
  expect(listing.pages[0]).toMatchObject({
    entries: rootDirectory.entries, directoryId: rootId, operationsSupported: true, metadataOnly: true,
  });
  expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "directories.list", path: "" }));
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(0);
});

it.each(["capacity", "throttled"] as const)("recovers App Git metadata on demand after %s clears", async (rejection) => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.offerRejection = rejection;
  const first = checkoutHistoryOptions(source);
  expect((await client.fetchInfiniteQuery(first)).pages[0]).toEqual(history);

  const other = { ...source, resourceId: uuid(18), rootPath: "/another-checkout" };
  const during = client.fetchInfiniteQuery(checkoutHistoryOptions(other));
  void during.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(Peer.instances).toHaveLength(1);
  await during;
  await vi.advanceTimersByTimeAsync(rejection === "capacity" ? 2_000 : 7_000);
  const offers = () => wire.filter(({ path, body }) => path.endsWith("/workspace-peer") &&
    typeof body === "object" && body && "action" in body && body.action === "offer");
  expect(offers()).toHaveLength(1);

  client.removeQueries({ queryKey: first.queryKey });
  expect((await client.fetchInfiniteQuery(first)).pages[0]).toMatchObject({ ...history, has_more: true });
  expect(offers()).toHaveLength(2);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(2);
});

it.each(["opens", "times out"] as const)("pins an App cold preview while the channel %s", async (mode) => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.holdChannelOpen = true;
  const result = client.fetchQuery(directoryPreviewOptions(source, file.path));
  await vi.advanceTimersByTimeAsync(2_999);
  expect(Peer.instances[0]?.remoteApplied).toBe(true);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(0);
  expect(fixture.frame).not.toHaveBeenCalled();
  if (mode === "opens") Peer.instances[0]?.openChannel();
  else await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({ ...content, downloadPin: { fileId, contentRevision: boundRevision } });
  const bodies = wire.filter(({ path }) => path.endsWith("/execute"));
  if (mode === "opens") {
    expect(fixture.frame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "file.preview", path: file.path, content_revision: boundRevision }));
    expect(bodies).toHaveLength(0);
  } else {
    expect(fixture.frame).not.toHaveBeenCalled();
    expect(bodies).toMatchObject([{ body: { action: "file_content", file_id: fileId, snapshot_id: boundRevision } }]);
  }
});

it.each(["resume", "cancel", "interrupt"] as const)("handles %s for an explicitly requested preview range while the peer reopens", async (action) => {
  vi.useFakeTimers();
  const wire = installFixture();
  fixture.previewSize = 8195;
  cachePreviewRuntime();
  const prefix = "界".repeat(1365);
  const second = "🙂" + "x".repeat(4092);
  let stale = true;
  let paused = false;
  fixture.frame.mockImplementation(({ preview_offset }) => {
    const offset = preview_offset ?? 0;
    if (offset === 4095 && paused) return undefined;
    if (offset === 4095 && stale && action === "resume") return { file_changed: true };
    const next = offset === 0 ? 4095 : offset === 4095 ? 8191 : 8195;
    return {
      path: file.path,
      content_revision: offset === 4095 && stale ? "3".repeat(64) : boundRevision,
      content: { encoding: "utf8", offset, next_offset: next, size: fixture.previewSize,
        has_more: next < fixture.previewSize, text: offset === 0 ? prefix : offset === 4095 ? second : "end!" },
    };
  });
  workspaceReviewPeer(source);
  await vi.waitFor(() => expect(workspaceReviewPeer(source)).toBeDefined());
  const preview = await client.fetchQuery(directoryPreviewOptions(source, file.path));
  expect(preview?.text).toBe(prefix);
  if (!preview) throw new Error("Missing first preview page");
  const observer = new InfiniteQueryObserver(client, projectFilePreviewRangesOptions(source, {
    pin: preview.downloadPin, offset: nextWorkspacePreviewOffset(preview),
  }));
  const stop = observer.subscribe(() => {});
  expect(fixture.frame).toHaveBeenCalledTimes(1);

  try {
    const stalePage = await observer.fetchNextPage();
    expect(stalePage.isError).toBe(true);
    if (action === "resume") expect(stalePage.error?.message).toContain("Workspace file changed");
    stale = false;
    if (action === "resume") {
      // The first read renewed the lease once. Allow the renewed lease to expire.
      await vi.advanceTimersByTimeAsync(106_000);
      expect(Peer.instances[0]?.channel.readyState).toBe("closed");
    } else if (action === "cancel") {
      setWorkspaceReviewAppBackgrounded(true);
      setWorkspaceReviewAppBackgrounded(false);
    }
    fixture.holdChannelOpen = true;
    paused = action === "interrupt";
    const continuation = observer.fetchNextPage();
    if (action === "interrupt") {
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.frame).toHaveBeenCalledTimes(3);
      paused = false;
      Peer.instances[0]?.channel.dispatchEvent(new Event("close"));
    }
    await vi.waitFor(() => expect(Peer.instances[1]?.remoteApplied).toBe(true));
    expect(observer.getCurrentResult().isFetching).toBe(true);
    expect(fixture.frame).toHaveBeenCalledTimes(action === "interrupt" ? 3 : 2);
    if (action === "cancel") stop();
    Peer.instances.at(-1)?.openChannel();
    const resumed = await continuation;
    if (action === "cancel") {
      expect(resumed.data).toBeUndefined();
      expect(fixture.frame).toHaveBeenCalledTimes(2);
      return;
    }
    expect(resumed.data?.pages.map(({ text }) => text)).toEqual([second]);
    expect((await observer.fetchNextPage()).data?.pages.map(({ text }) => text)).toEqual([second, "end!"]);
    expect(observer.getCurrentResult().hasNextPage).toBe(false);
    expect(fixture.frame.mock.calls.slice(1).map(([frame]) => [frame.preview_offset, frame.content_revision])).toEqual([
      [4095, boundRevision], ...(action === "interrupt" ? [[4095, boundRevision]] : []),
      [4095, boundRevision], [8191, boundRevision],
    ]);
    expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(1);
    expect(wire.filter(({ path }) => path.endsWith("/execute") || path.includes("/download"))).toHaveLength(0);
  } finally {
    stop();
  }
});
afterEach(() => {
  onlineManager.setOnline(true);
  setWorkspaceReviewAppBackgrounded(false);
  invalidateSessionEpoch();
  client.clear();
  api.setToken(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["warm", "expired", "legacy"] as const)("loads the next App directory page with a %s peer after the API first page", async (connection) => {
  vi.useFakeTimers();
  fixture.directoryPosition = true;
  const wire = installFixture();
  fixture.frame.mockImplementation(({ directory_offset, listing_revision }) => directory_offset === 1 && listing_revision === boundRevision
    ? { path: "", entries: [nextDirectoryFile], next_offset: 2, has_more: false, listing_revision: boundRevision }
    : undefined);
  const options = directoryEntriesOptions(source, "");
  await client.fetchInfiniteQuery(options);
  await vi.advanceTimersByTimeAsync(connection === "warm" ? 0 : 61_000);
  if (connection !== "warm") expect(Peer.instances[0]?.channel.readyState).toBe("closed");
  if (connection === "legacy") fixture.directoryPosition = false;
  const root = new InfiniteQueryObserver(client, options);
  const continuation = await root.fetchNextPage();
  expect(continuation.data?.pages[1]).toMatchObject({ directoryId: rootId, entries: [nextDirectoryFile] });
  expect(continuation.data?.pages[1]?.metadataOnly).toBe(connection === "legacy" ? undefined : true);
  const commands = wire.filter(({ path }) => path.endsWith("/execute"));
  expect(commands).toHaveLength(connection === "legacy" ? 2 : 1);
  if (connection === "legacy") expect(commands[1]?.body).toMatchObject({ offset: 1, snapshot_id: boundRevision });
  expect(Peer.instances).toHaveLength(connection === "warm" ? 1 : 2);
});

it("keeps the App's first page when the peer reports a stale continuation", async () => {
  vi.useFakeTimers();
  fixture.directoryPosition = true;
  const wire = installFixture();
  fixture.frame.mockImplementation(({ directory_offset }) => directory_offset === 1 ? { directory_changed: true } : undefined);
  const options = directoryEntriesOptions(source, "");
  await client.fetchInfiniteQuery(options);
  await vi.advanceTimersByTimeAsync(0);
  const root = new InfiniteQueryObserver(client, options);
  const continuation = await root.fetchNextPage();
  expect(continuation.error?.message).toBe("Directory changed. Refresh to continue.");
  expect(continuation.data?.pages).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
});

it.each(["warm", "expired", "legacy", "disconnected", "interrupted"] as const)("continues App Git history started through HTTPS with a %s peer", async (connection) => {
  vi.useFakeTimers();
  fixture.historyPosition = true;
  const wire = installFixture();
  let holdContinuation = connection === "interrupted";
  fixture.frame.mockImplementation(({ op, history_offset, ref }) =>
    op === "git.branches" ? { branches: ["main"], has_more: false }
      : op === "git.history" && history_offset === 1 && ref === history.head && !holdContinuation ? previousHistory : undefined);
  const options = checkoutHistoryOptions(source);
  await client.fetchInfiniteQuery(options);
  await vi.advanceTimersByTimeAsync(connection === "expired" || connection === "legacy" ? 61_000 : 0);
  if (connection === "disconnected" || connection === "interrupted") {
    await expect(client.fetchQuery(checkoutBranchesOptions(source))).resolves.toEqual(["main"]);
    if (connection === "disconnected") Peer.instances[0]?.channel.dispatchEvent(new Event("close"));
    expect(Peer.instances).toHaveLength(1);
  }
  if (connection !== "warm" && connection !== "interrupted") expect(Peer.instances[0]?.channel.readyState).toBe("closed");
  if (connection === "legacy") fixture.historyPosition = false;
  const observer = new InfiniteQueryObserver(client, options);

  const next = observer.fetchNextPage();
  if (connection === "interrupted") {
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ history_offset: 1, ref: history.head }));
    holdContinuation = false;
    Peer.instances[0]?.channel.dispatchEvent(new Event("close"));
  }
  expect((await next).data?.pages[1]).toEqual(previousHistory);
  const commands = wire.filter(({ path }) => path.endsWith("/execute"));
  expect(commands).toHaveLength(connection === "legacy" ? 2 : 1);
  if (connection === "legacy") expect(commands[1]?.body).toMatchObject({ offset: 1, head: history.head });
  expect(Peer.instances).toHaveLength(connection === "warm" ? 1 : 2);
});

it("restarts an interrupted native branch list on its replacement without relaying metadata", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.directoryAuthority = true;
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  let replacing = false;
  fixture.frame.mockImplementation(({ op, cursor }) => {
    if (op !== "git.branches" || cursor) return undefined;
    return replacing ? { branches: ["main"], has_more: false } :
      { branches: ["old"], has_more: true, next_cursor: "oldCursor", listing_revision: "a".repeat(64) };
  });
  const pending = client.fetchQuery(checkoutBranchesOptions(source));
  await vi.advanceTimersByTimeAsync(0);
  expect(fixture.frame).toHaveBeenLastCalledWith(expect.objectContaining({ op: "git.branches", cursor: "oldCursor" }));
  replacing = true;
  Peer.instances[0]?.channel.dispatchEvent(new Event("close"));

  await expect(pending).resolves.toEqual(["main"]);
  expect(fixture.frame).toHaveBeenLastCalledWith({ id: 1, op: "git.branches", limit: 100 });
  expect(Peer.instances).toHaveLength(2);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toEqual([]);
});

it("keeps the original App Git history after the runtime reports a rewritten history", async () => {
  vi.useFakeTimers();
  fixture.historyPosition = true;
  const wire = installFixture();
  fixture.frame.mockImplementation(({ op, history_offset }) =>
    op === "git.history" && history_offset === 1 ? { git_history_changed: true } : undefined);
  const options = checkoutHistoryOptions(source);
  await client.fetchInfiniteQuery(options);
  await vi.advanceTimersByTimeAsync(0);
  const history = new InfiniteQueryObserver(client, options);
  const continuation = await history.fetchNextPage();
  expect(continuation.error?.message).toBe("Git history changed. Reload history to continue.");
  expect(continuation.data?.pages).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
});

it.each(["transport close", "read timeout"] as const)("recovers a previously used metadata channel on demand after %s", async (reason) => {
  vi.useFakeTimers();
  const wire = installFixture();
  const options = directoryEntriesOptions(source, "");
  await client.fetchInfiniteQuery(options);
  await vi.advanceTimersByTimeAsync(0);
  const root = new InfiniteQueryObserver(client, options);
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);
  if (reason === "transport close") Peer.instances[0]?.channel.dispatchEvent(new Event("close"));
  else fixture.frame.mockReturnValueOnce(undefined);
  const interrupted = root.refetch();
  if (reason === "read timeout") {
    await vi.advanceTimersByTimeAsync(2_500);
    expect((await interrupted).data?.pages[0]?.metadataOnly).toBe(true);
    expect(Peer.instances).toHaveLength(2);
    expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
    return;
  }
  expect((await interrupted).data?.pages[0]?.metadataOnly).toBeUndefined();
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(Peer.instances).toHaveLength(1);
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);
  expect(Peer.instances).toHaveLength(2);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(3);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "offer" }),
    expect.objectContaining({ action: "close" }),
    expect.objectContaining({ action: "offer" }),
  ]);
});

it("keeps the native file lane warm when a negotiated Git read times out", async () => {
  vi.useFakeTimers();
  const wire = installFixture(undefined, boundRevision, true);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(0);
  fixture.frame.mockReturnValueOnce(undefined);

  const git = client.fetchInfiniteQuery(checkoutHistoryOptions(source));
  await vi.advanceTimersByTimeAsync(2_500);
  expect((await git).pages[0]).toEqual(history);
  expect(fixture.frame).toHaveBeenLastCalledWith({ id: 1, op: "cancel" });

  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]).toMatchObject({ entries: [file], metadataOnly: true });
  Peer.instances[0]?.channel.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ id: 1, error: "failed" }),
  }));
  expect(Peer.instances).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "workspace_files" }),
    expect.objectContaining({ action: "git_history" }),
  ]);
});

it("falls back for a timed-out native directory read while Git finishes on the same peer", async () => {
  vi.useFakeTimers();
  const wire = installFixture(undefined, boundRevision, true);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(0);

  fixture.frame.mockReturnValueOnce(undefined);
  const folder = client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  await vi.advanceTimersByTimeAsync(2_000);
  fixture.frame.mockReturnValueOnce(undefined);
  const git = client.fetchInfiniteQuery(checkoutHistoryOptions(source));
  await vi.advanceTimersByTimeAsync(500);
  expect((await folder).pages[0]).toMatchObject({ entries: [file] });
  expect(fixture.frame).toHaveBeenLastCalledWith({ id: 1, op: "cancel" });

  const channel = Peer.instances[0]?.channel;
  const peerHistory = { ...history, commits: [{ ...record, subject: "Direct" }] };
  channel?.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ id: 2, result: peerHistory }),
  }));
  expect((await git).pages[0]).toEqual(peerHistory);
  channel?.dispatchEvent(new MessageEvent("message", {
    data: JSON.stringify({ id: 1, error: "failed" }),
  }));
  expect(Peer.instances).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "workspace_files" }),
    expect.objectContaining({ action: "workspace_files", relative_path: "src" }),
  ]);
});

it("renews a recently used directory peer before the next folder opens", async () => {
  vi.useFakeTimers();
  const wire = installFixture(undefined, undefined, false, undefined, undefined, "a".repeat(32));
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(20_000);
  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);

  await vi.advanceTimersByTimeAsync(42_000);
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));

  expect(child.pages[0]?.entries).toEqual([file]);
  expect(child.pages[0]?.metadataOnly).toBe(true);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "offer", scope: "checkout" }),
    expect.objectContaining({ action: "refresh", session_id: uuid(7) }),
  ]);
});

it("lets an unused directory peer expire without refreshing it", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));

  await vi.advanceTimersByTimeAsync(62_000);

  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "offer", scope: "checkout" }),
    expect.objectContaining({ action: "close", session_id: uuid(7) }),
  ]);
});

it.each([503, 429])("keeps browsing on the native peer through one renewal HTTP %s", async (status) => {
  vi.useFakeTimers();
  const wire = installFixture(undefined, boundRevision, false, status, status === 429 ? "7" : undefined);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(20_000);
  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);

  await vi.advanceTimersByTimeAsync(25_000);
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);
  if (status === 429) {
    await vi.advanceTimersByTimeAsync(6_999);
    const git = await client.fetchInfiniteQuery(checkoutHistoryOptions(source));
    expect(git.pages[0]?.commits).toEqual([record]);
    expect(wire.filter(({ path, body }) => path.endsWith("/workspace-peer") &&
      (body as { action?: string }).action === "refresh")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9_001);
  } else await vi.advanceTimersByTimeAsync(16_000);
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]).toMatchObject({ entries: [file], metadataOnly: true });
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "offer" }),
    expect.objectContaining({ action: "refresh", session_id: uuid(7) }),
    expect.objectContaining({ action: "refresh", session_id: uuid(7) }),
  ]);
});

it("defers native peer signaling while the client is offline and renews the same session online", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  onlineManager.setOnline(false);
  expect(workspaceReviewPeer(source)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(wire).toEqual([]);

  onlineManager.setOnline(true);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(20_000);
  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);
  onlineManager.setOnline(false);
  await vi.advanceTimersByTimeAsync(30_000);
  const signals = () => wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body);
  expect(signals()).toEqual([expect.objectContaining({ action: "offer" })]);

  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(11_000);
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]).toMatchObject({ entries: [file], metadataOnly: true });
  expect(signals()).toEqual([
    expect.objectContaining({ action: "offer" }),
    expect.objectContaining({ action: "refresh", session_id: uuid(7) }),
  ]);
  expect(Peer.instances).toHaveLength(1);
});

it.each(["original project", "different project"] as const)("opens the directory on a fresh native peer for the %s after the lease expires during suspension", async (destination) => {
  vi.useFakeTimers();
  const wire = installFixture();
  cachePreviewRuntime();
  fixture.directoryAuthority = true;
  const options = { runtime: undefined, signal: new AbortController().signal };
  const other = { ...source, projectId: uuid(10), resourceId: uuid(11), rootPath: "/fixture/other" };
  expect(await connectWorkspaceReviewPeer(source, options)).toBeDefined();
  expect(await connectWorkspaceReviewPeer(other, options)).toBeDefined();

  vi.setSystemTime(Date.now() + 61_000);
  const project = destination === "original project" ? source : { ...source, projectId: uuid(12), resourceId: uuid(13), rootPath: "/fixture/new" };
  const listing = client.fetchInfiniteQuery(directoryEntriesOptions(project, ""));
  void listing.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(Peer.instances).toHaveLength(3);

  expect((await listing).pages[0]).toMatchObject({ entries: rootDirectory.entries, metadataOnly: true });
  expect(wire.some(({ path }) => path.endsWith("/execute"))).toBe(false);
  expect(Peer.instances.slice(0, 2).map(({ channel }) => channel.readyState)).toEqual(["closed", "closed"]);
});

it("loads a bounded branch continuation over the same native peer", async () => {
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  const revision = "a".repeat(64);
  fixture.frame.mockReturnValueOnce({
    branches: ["refs/heads/dev"], has_more: true, next_cursor: "branchesCursor", listing_revision: revision,
  }).mockReturnValueOnce({
    branches: ["refs/heads/main"], has_more: false, listing_revision: revision,
  });

  await expect(client.fetchQuery(checkoutBranchesOptions(source))).resolves.toEqual(["refs/heads/dev", "refs/heads/main"]);
  expect(fixture.frame).toHaveBeenLastCalledWith({ id: 2, op: "git.branches", limit: 100, cursor: "branchesCursor" });
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
});

it("closes the shared read peer in the background and reconnects only for a foreground read", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  const signals = () => wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await client.fetchInfiniteQuery(checkoutHistoryOptions(source));
  await vi.advanceTimersByTimeAsync(20_000);
  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);
  expect(workspaceReviewPeer(source)).toBeDefined();

  setWorkspaceReviewAppBackgrounded(true);
  expect(workspaceReviewPeer(source)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(signals()).toEqual([
    expect.objectContaining({ action: "offer", scope: "checkout" }),
    expect.objectContaining({ action: "close", session_id: uuid(7) }),
  ]);

  setWorkspaceReviewAppBackgrounded(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(signals()).toHaveLength(2);
  await root.refetch();
  await vi.advanceTimersByTimeAsync(0);
  expect(signals().slice(2)).toEqual([expect.objectContaining({ action: "offer", scope: "checkout" })]);
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]?.metadataOnly).toBe(true);
});

it("releases the expired directory peer even when its refresh has not answered", async () => {
  vi.useFakeTimers();
  const refresh = Promise.withResolvers<void>();
  const wire = installFixture(refresh.promise);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.advanceTimersByTimeAsync(20_000);
  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  expect((await root.refetch()).data?.pages[0]?.metadataOnly).toBe(true);

  await vi.advanceTimersByTimeAsync(41_000);
  refresh.resolve();
  await vi.advanceTimersByTimeAsync(0);
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));

  expect(child.pages[0]?.entries).toEqual([file]);
  expect(child.pages[0]?.metadataOnly).toBeUndefined();
  expect(wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "offer", scope: "checkout" }),
    expect.objectContaining({ action: "refresh", session_id: uuid(7) }),
    expect.objectContaining({ action: "close", session_id: uuid(7) }),
  ]);
});

it("keeps the authoritative root on HTTPS and moves warm child metadata, selected preview and Git to the peer", async () => {
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  expect(fixture.frame).not.toHaveBeenCalled();
  expect(wire.map(({ path }) => path).sort()).toEqual([
    "/api/local-reviews/execute", "/api/local-reviews/workspace-peer",
    `/api/runtimes/${source.runtimeId}/mirror/config`,
  ]);

  const root = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
  const reopened = await root.refetch();
  expect(reopened.data?.pages[0]).toMatchObject({
    entries: rootDirectory.entries, metadataOnly: true, operationsSupported: true, directoryId: rootId,
  });
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]).toMatchObject({ entries: [file], metadataOnly: true, operationsSupported: true, directoryId: rootId });
  const pages = new InfiniteQueryObserver(client, directoryEntriesOptions(source, "src"));
  const next = await pages.fetchNextPage();
  expect(next.data?.pages[1]?.entries).toEqual([{ ...file, path: "src/second.md" }]);
  expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "directories.list", path: "src", cursor: "childCursor" }));
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(0);

  const picked = await client.fetchQuery(directoryRowIdentityOptions(source, { ...file, directoryId: rootId }));
  expect(picked?.file_id).toBe(fileId);
  const preview = await client.fetchQuery(directoryPreviewOptions(source, file.path, {
    fileId, directoryId: rootId, size: file.size,
  }));
  expect(preview).toMatchObject({
    ...content, downloadPin: { path: file.path, fileId, directoryId: rootId, contentRevision: boundRevision },
  });
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(2);
  expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "file.preview", path: file.path, content_revision: boundRevision, limit: 4096 }));

  await client.fetchInfiniteQuery(checkoutHistoryOptions(source));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  const checkout = new InfiniteQueryObserver(client, checkoutHistoryOptions(source));
  const commits = await checkout.refetch();
  expect(commits.data?.pages[0]?.commits).toEqual([record]);
  expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "git.history", limit: 50 }));
  expect((await checkout.fetchNextPage()).data?.pages[1]?.next_offset).toBe(2);
  expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "git.history", cursor: "historyCursor" }));
  const branches = await client.fetchQuery(checkoutBranchesOptions(source));
  expect(branches).toEqual(["main"]);
  const requests = wire.filter(({ path }) => path.endsWith("/execute"));
  expect(requests.map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "workspace_files", recursive: false }),
  ]);
  const offers = wire.filter(({ path }) => path.endsWith("/workspace-peer")).map(({ body }) => body);
  expect(offers).toEqual([{
    action: "offer", project_resource_id: source.resourceId, runtime_id: source.runtimeId,
    path: source.rootPath, scope: "checkout", sdp: { type: "offer", sdp: "v=0\r\n" },
  }]);
});

it("reauthorizes each preview and reuses only the matching body across project and chat entry points", async () => {
  const wire = installFixture();
  const linked = { ...source, chatSessionId: uuid(11) };
  const selection = { directoryId: rootId, size: file.size };
  const open = (directory: ProjectDirectorySource) =>
    client.fetchQuery(directoryPreviewOptions(directory, file.path, selection));
  const bodies = () => fixture.frame.mock.calls.map(([frame]) => frame).filter(({ op }) => op === "file.preview");
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => expect(workspaceReviewPeer(source)).toBeDefined());
  expect(bodies()).toHaveLength(0);

  expect(await open(source)).toMatchObject({ text: content.text, downloadPin: { fileId, contentRevision: boundRevision } });
  expect(await open(linked)).toMatchObject({ text: content.text, downloadPin: { fileId, contentRevision: boundRevision } });
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(2);
  expect(bodies()).toHaveLength(1);

  await invalidateProjectDirectories(client, source, [{ runtimeId: source.runtimeId, rootPath: source.rootPath, paths: [file.path] }]);
  expect(await open(linked)).toMatchObject({ text: content.text });
  expect(bodies()).toHaveLength(2);

  fixture.previewRevision = "c".repeat(64);
  expect(await open(linked)).toMatchObject({ text: "changed!", downloadPin: { fileId, contentRevision: fixture.previewRevision } });
  expect(bodies()).toHaveLength(3);

  invalidateSessionEpoch();
  await vi.waitFor(() => expect(workspaceReviewPeer(source)).toBeDefined());
  expect(await open(source)).toMatchObject({ text: "changed!" });
  expect(bodies()).toHaveLength(4);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(5);
  expect(wire.map(({ body }) => body).filter((body) =>
    body && typeof body === "object" && "action" in body && body.action === "file_content")).toEqual([]);
  expect(wire.some(({ path }) => path.endsWith("/workspace-download"))).toBe(false);
});

it("keeps legacy HTTPS when the native module is absent", async () => {
  fixture.native = false;
  const wire = installFixture();

  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await client.fetchQuery(directoryPreviewOptions(source, file.path));

  expect(wire.map(({ path }) => path)).toEqual(["/api/local-reviews/execute", "/api/local-reviews/execute"]);
  expect(fixture.frame).not.toHaveBeenCalled();
});

it("opens a seventh App checkout by retiring an old idle peer", async () => {
  vi.useFakeTimers();
  const wire = installFixture();
  const targets = Array.from({ length: 7 }, (_, index) => ({
    ...source, resourceId: uuid(20 + index), rootPath: `${source.rootPath}/${index}`,
  }));
  const [recent, oldest, , , , , next] = targets;
  if (!recent || !oldest || !next) throw new Error("Missing checkout fixture");
  for (const target of targets.slice(0, 6)) {
    await client.fetchInfiniteQuery(checkoutHistoryOptions(target));
    await vi.advanceTimersByTimeAsync(1);
  }
  await vi.advanceTimersByTimeAsync(6_000);
  const active = new InfiniteQueryObserver(client, checkoutHistoryOptions(recent));
  await active.refetch();
  await client.fetchInfiniteQuery(checkoutHistoryOptions(next));
  await vi.advanceTimersByTimeAsync(0);
  const newHistory = new InfiniteQueryObserver(client, checkoutHistoryOptions(next));
  expect((await newHistory.refetch()).data?.pages[0]?.has_more).toBe(true);

  expect(wire.filter(({ path, body }) => path.endsWith("/workspace-peer") &&
    body !== null && typeof body === "object" && "action" in body && body.action === "close"))
    .toEqual([expect.objectContaining({ body: expect.objectContaining({ project_resource_id: oldest.resourceId }) })]);
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(7);
});

it("uses authoritative directory listings when the runtime cannot resolve peer rows by identity", async () => {
  const wire = installFixture();
  client.setQueryData(["runtimes", source.workspaceId], [{
    id: source.runtimeId, daemon_id: "legacy-host", owner_id: source.userId, workspace_id: source.workspaceId,
    runtime_mode: "local", status: "online", metadata: { capabilities: ["workspace-review-peer-v1"] },
  }]);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  const child = await client.fetchInfiniteQuery(directoryEntriesOptions(source, "src"));
  expect(child.pages[0]?.metadataOnly).toBeUndefined();
  expect(wire.map(({ path }) => path)).toEqual(["/api/local-reviews/execute", "/api/local-reviews/execute"]);
  expect(fixture.frame).not.toHaveBeenCalled();
});

it("skips peer negotiation for a known older runtime and preserves HTTPS Git history", async () => {
  const wire = installFixture();
  client.setQueryData(["runtimes", source.workspaceId], [{
    id: source.runtimeId, daemon_id: "legacy-host", owner_id: source.userId, workspace_id: source.workspaceId,
    runtime_mode: "local", status: "online", metadata: { capabilities: [] },
  }]);

  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  const commits = await client.fetchInfiniteQuery(checkoutHistoryOptions(source));

  expect(commits.pages[0]?.commits).toEqual([record]);
  expect(wire.map(({ path }) => path)).toEqual(["/api/local-reviews/execute", "/api/local-reviews/execute"]);
  expect(fixture.frame).not.toHaveBeenCalled();
});

it("refuses to preview a different file when the selected stable identity changed", async () => {
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });

  await expect(client.fetchQuery(directoryPreviewOptions(source, file.path, { fileId: uuid(10), directoryId: rootId }))).resolves.toBeNull();

  expect(fixture.frame).not.toHaveBeenCalled();
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(1);
});

it.each([boundRevision, "a".repeat(64)])("pins HTTPS fallback to the authorized peer preview revision when the runtime reply has revision %s", async (revision) => {
  const wire = installFixture(undefined, revision);
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  fixture.frame.mockReturnValue({ path: file.path, content_revision: "b".repeat(64), content });

  const preview = await client.fetchQuery(directoryPreviewOptions(source, file.path, { fileId, directoryId: rootId }));
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/execute")).map(({ body }) => body)).toEqual([
    expect.objectContaining({ action: "workspace_files" }),
    expect.objectContaining({ action: "file_content", file_id: fileId, snapshot_id: boundRevision, relative_path: file.path }),
  ]);
  if (revision === boundRevision) {
    expect(preview).toMatchObject({ ...content, downloadPin: { contentRevision: boundRevision, fileId } });
  } else {
    expect(preview).toBeNull();
  }
});

it("does not relay a preview whose original version changed on the peer", async () => {
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  fixture.frame.mockReturnValue({ file_changed: true });

  await expect(client.fetchQuery(directoryPreviewOptions(source, file.path, { fileId, directoryId: rootId })))
    .rejects.toThrow("Workspace file changed. Open it again to read the current version.");
  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
});

it("aborts an in-flight peer preview on account teardown without relaying its body", async () => {
  const wire = installFixture();
  await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
  await vi.waitFor(() => { expect(workspaceReviewPeer(source)).toBeDefined(); });
  fixture.frame.mockReturnValue(null);
  const check = expect(client.fetchQuery(directoryPreviewOptions(source, file.path, { fileId, directoryId: rootId })))
    .rejects.toThrow("workspace review session changed");
  await vi.waitFor(() => {
    expect(fixture.frame).toHaveBeenCalledWith(expect.objectContaining({ op: "file.preview" }));
  });

  invalidateSessionEpoch();
  await check;

  expect(wire.filter(({ path }) => path.endsWith("/execute"))).toHaveLength(1);
  expect(wire.filter(({ path }) => path.endsWith("/workspace-item"))).toHaveLength(1);
});
