// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiClient, setApiInstance } from "@multica/core/api";
import { readGitBranches, readGitHistory, readGitManifest, readReviewFile, readReviewRepositories } from "./local-review-pages";
import { readWarmWorkspaceDirectory, readWarmWorkspaceFilePreview } from "./workspace-review-metadata";
import { onlineManager } from "@tanstack/react-query";
import { readPeerWorkspaceContent } from "../chat/components/workspace-content-search-peer";
import { readWorkspaceChildDirectory } from "../chat/components/workspace-directory-query";

const auth = vi.hoisted(() => ({ status: "authenticated", user: { id: "account" } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: { getState: () => auth, subscribe: () => () => undefined } }));

const ws = "5a1755a1-5889-4c56-88b8-762d1cf1865a";
const task = "219dc2af-ba55-4b4e-a11f-4b811ed20b46";
const runtime = "09b3675e-d4d9-44cc-992c-1e33f6860d00";
const session = "5aac2b7d-f6e7-4abc-9978-14349957ece2";
const fixture = { workspace_id: ws, runtime_id: runtime, task_id: task, path: "/project/checkout", scope: "checkout" } as const;
const directoryScope = { workspaceId: ws, target: { runtime_id: runtime, task_id: task, path: fixture.path, scope: "checkout" } } as const;
const head = "a".repeat(40);
const changedHead = "b".repeat(40);
const legacyHistory = { head, commits: [{ sha: head, subject: "HTTPS" }], next_offset: 1, has_more: false };
const legacyRepositories = { repositories: ["/legacy"] };
const gitComparison = { ...fixture, git_scope: "branch", target: "main", git_metadata_only: true } as const;
const gitComparisonVersion = "d".repeat(64);
const gitPatchVersion = "e".repeat(64);
const gitPath = "src/main.ts";
const gitPage = (versionId: string, extra: Record<string, unknown> = {}) => ({
  version_id: versionId,
  header: { repository: fixture.path, branch: "work", target: "main", head, base: head, target_head: head, committed: true, dirty: false },
  review: { snapshot_id: versionId, state: "draft", comment: "", merged_commit: "" },
  page: { files: [{ path: gitPath, status: "M", preview: "text", additions: 1, deletions: 0 }],
    total_files: 1, next_offset: 1, has_more: false, additions: 1, deletions: 0 },
  ...extra,
});
const directory = {
  path: "src", entries: [{ path: "src/main.ts", size: 17, directory: false, modified_at_ms: 1_700_000_000_000 }],
  has_more: true, next_offset: 3, next_cursor: "dir-cursor",
};

class TestChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  readonly send = vi.fn<(message: string) => void>();
  readonly close = vi.fn(() => { this.readyState = "closed"; });

  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  reply(result: unknown, id: number) {
    this.emit(JSON.stringify({ id, result }));
  }
}

class TestPeer extends EventTarget {
  static peers: TestPeer[] = [];
  static holdChannelOpen = false;
  readonly channel = new TestChannel();
  iceGatheringState: RTCIceGatheringState = "new";
  localDescription?: RTCSessionDescriptionInit;
  readonly createDataChannel = vi.fn(() => this.channel);
  readonly close = vi.fn();

  constructor(readonly configuration: RTCConfiguration) {
    super();
    TestPeer.peers.push(this);
  }

  readonly createOffer = async (): Promise<RTCSessionDescriptionInit> => ({ type: "offer", sdp: "offer before gathering" });
  readonly setLocalDescription = async (offer: RTCSessionDescriptionInit) => { this.localDescription = offer; };
  readonly setRemoteDescription = async () => {
    if (!TestPeer.holdChannelOpen) this.openChannel();
  };

  openChannel() {
    this.channel.readyState = "open";
    this.channel.dispatchEvent(new Event("open"));
  }

  completeIce() {
    this.localDescription = { type: "offer", sdp: "complete browser offer" };
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
}

function server({ status = 200, parallelReads = false, cancelReads = false, refreshStatus, refreshWait, historyPositions, directoryPositions, offerRejection, relayInstance }: {
  readonly status?: number;
  readonly parallelReads?: boolean;
  readonly cancelReads?: boolean;
  readonly refreshStatus?: number;
  readonly refreshWait?: string;
  readonly historyPositions?: boolean;
  readonly directoryPositions?: boolean;
  readonly offerRejection?: "capacity" | "throttled";
  readonly relayInstance?: string;
} = {}) {
  const controls: Array<{ action: string; sdp?: RTCSessionDescriptionInit }> = [];
  const relays: Array<{ action: string; offset: number; head?: string }> = [];
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url, init) => {
    if (url.endsWith("/mirror/config")) return Response.json({ ice_servers: [{ urls: ["turn:relay.example.test"], credential: "secret", username: "user" }], turn_configured: true, ice_transport_policy: "relay" });
    const requestUrl = new URL(url);
    if (requestUrl.pathname.endsWith("/workspace-peer")) {
      const input = JSON.parse(String(init.body));
      if (input.action !== "offer") expect(requestUrl.searchParams.get("relay_instance")).toBe(relayInstance ?? null);
      controls.push(input);
      if (offerRejection && input.action === "offer" && controls.length === 1) {
        return offerRejection === "capacity"
          ? Response.json({ code: "workspace_review_peer_capacity_reached" }, { status: 429 })
          : Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "7" } });
      }
      if (input.action === "close") return new Response(null, { status: 204 });
      if (input.action === "refresh" && refreshStatus && controls.filter(({ action }) => action === "refresh").length === 1) {
        return Response.json({ error: "refresh failed" }, {
          status: refreshStatus, headers: refreshWait ? { "Retry-After": refreshWait } : undefined,
        });
      }
      if (status !== 200) return Response.json({ error: "unsupported" }, { status });
      const lease = { session_id: session, expires_at: new Date(Date.now() + 60_000).toISOString(), ...(relayInstance && { relay_instance: relayInstance }) };
      if (input.action === "offer" && historyPositions) expect(requestUrl.searchParams.get("history_positions")).toBe("1");
      return Response.json(input.action === "offer" ? { ...lease, sdp: { type: "answer", sdp: "runtime answer" },
        ...(parallelReads && { parallel_reads: true }), ...(cancelReads && { cancel_reads: true }),
        ...(historyPositions && { history_positions: true }), ...(directoryPositions && { directory_positions: true }) } : lease);
    }
    if (url.endsWith("/workspace-item")) return Response.json({
      path: "src/main.ts", file_id: task, directory_id: "a".repeat(64), directory_revision: 1,
      content_revision: "b".repeat(64), directory: false, size: 3,
    });
    if (url.endsWith("/api/config")) return Response.json({ local_review_paging_supported: true });
    const input = JSON.parse(String(init.body));
    relays.push(input);
    if (input.action === "branches") return Response.json({ branches: ["refs/heads/fallback"] });
    const page = input.action === "git_history" ? {
      ...legacyHistory, head: input.head ?? head, next_offset: input.offset + 1,
      has_more: historyPositions !== undefined && input.offset === 0,
    }
      : input.action === "git_manifest" ? gitPage(gitComparisonVersion, { git_metadata_only: true }) : legacyRepositories;
    return Response.json({ page });
  });
  vi.stubGlobal("fetch", fetch);
  return { controls, relays, fetch };
}

async function openPeer(index = 0) {
  await vi.advanceTimersByTimeAsync(0);
  const peer = TestPeer.peers[index];
  if (!peer?.localDescription) throw new Error("Missing workspace metadata offer");
  peer.completeIce();
  await vi.advanceTimersByTimeAsync(0);
  return peer;
}

let client: ApiClient;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  TestPeer.peers = [];
  TestPeer.holdChannelOpen = false;
  vi.stubGlobal("RTCPeerConnection", TestPeer);
  client = new ApiClient("https://api.test");
  client.setToken("account-token");
  setApiInstance(client);
});

afterEach(() => {
  onlineManager.setOnline(true);
  setApiInstance(new ApiClient("https://api.test"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("serves the cold repository request during ICE gathering and later uses complete anchored metadata", async () => {
  const { controls, relays } = server();
  await expect(readReviewRepositories(fixture)).resolves.toEqual(legacyRepositories);
  expect(controls).toEqual([]);
  const peer = await openPeer();
  const read = readReviewRepositories(fixture);
  peer.channel.reply({ repositories: ["", "packages/app"], has_more: false }, 1);
  await expect(read).resolves.toEqual({ repositories: [fixture.path, `${fixture.path}/packages/app`] });

  const unsafe = readReviewRepositories(fixture);
  peer.channel.reply({ repositories: ["../private"], has_more: false }, 2);
  await expect(unsafe).resolves.toEqual(legacyRepositories);
  expect(relays.map(({ action }) => action)).toEqual(["repositories", "repositories"]);
  expect(controls[0]?.sdp).toEqual({ type: "offer", sdp: "complete browser offer" });
  expect(peer.configuration).toMatchObject({ iceTransportPolicy: "relay", iceServers: [{ urls: ["turn:relay.example.test"] }] });
  expect(peer.createDataChannel).toHaveBeenCalledExactlyOnceWith("workspace-review-v1", { id: 2, negotiated: true, ordered: true });
});

it("reads the initial repository list and history on the scoped peer when the Git panel opts in", async () => {
  const { controls, relays } = server();
  const repositories = readReviewRepositories(fixture, undefined, { waitForGitPeer: true });
  const peer = await openPeer();
  expect(relays).toHaveLength(0);
  expect(peer.channel.send).toHaveBeenCalledWith(expect.stringContaining('"op":"git.repositories"'));
  peer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(repositories).resolves.toEqual({ repositories: [fixture.path] });
  const first = readGitHistory(fixture, undefined, { waitForGitPeer: true });
  peer.channel.reply(legacyHistory, 2);
  await expect(first).resolves.toEqual(legacyHistory);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  expect(relays).toHaveLength(0);
});

it.each(["original project", "different project"] as const)("reads Git on a fresh peer for the %s after the lease expires during sleep", async (destination) => {
  const { relays } = server();
  const otherScope = { ...directoryScope, target: { ...directoryScope.target, path: "/other-checkout" } };
  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  const first = await openPeer();
  await readWarmWorkspaceDirectory(otherScope, { path: "src" });
  const second = await openPeer(1);

  // Advance the wall clock without dispatching the old peers' timers.
  vi.setSystemTime(Date.now() + 61_000);
  const project = destination === "original project" ? fixture : { ...fixture, path: "/new-checkout" };
  const repositories = readReviewRepositories(project, undefined, { waitForGitPeer: true });
  void repositories.catch(() => undefined);
  const replacement = await openPeer(2);
  replacement.channel.reply({ repositories: [""], has_more: false }, 1);

  await expect(repositories).resolves.toEqual({ repositories: [project.path] });
  expect(relays).toHaveLength(0);
  expect(first.channel.readyState).toBe("closed");
  expect(second.channel.readyState).toBe("closed");
});

it.each(["capacity", "throttled"] as const)("retries cold Git reads on demand after %s clears", async (offerRejection) => {
  const { controls, relays } = server({ offerRejection });
  const pending = readReviewRepositories(fixture, undefined, { waitForGitPeer: true });
  await openPeer();
  await expect(pending).resolves.toEqual(legacyRepositories);

  const during = readReviewRepositories({ ...fixture, path: "/another-checkout" }, undefined, { waitForGitPeer: true });
  void during.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(TestPeer.peers).toHaveLength(1);
  await expect(during).resolves.toEqual(legacyRepositories);
  await vi.advanceTimersByTimeAsync(offerRejection === "capacity" ? 2_000 : 7_000);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);

  const retry = readReviewRepositories(fixture, undefined, { waitForGitPeer: true });
  void retry.catch(() => undefined);
  const peer = await openPeer(1);
  peer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(retry).resolves.toEqual({ repositories: [fixture.path] });
  expect(relays.map(({ action }) => action)).toEqual(["repositories", "repositories"]);
});

it("suppresses an in-progress ICE offer for a throttled runtime while another runtime can negotiate", async () => {
  const { controls, relays } = server({ offerRejection: "throttled" });
  const first = readReviewRepositories(fixture, undefined, { waitForGitPeer: true });
  const sibling = readReviewRepositories({ ...fixture, path: "/another-checkout" }, undefined, { waitForGitPeer: true });
  await openPeer();
  const pendingPeer = await openPeer(1);
  await expect(Promise.all([first, sibling])).resolves.toEqual([legacyRepositories, legacyRepositories]);
  expect(pendingPeer.close).toHaveBeenCalledOnce();
  expect(controls).toHaveLength(1);

  const otherRuntime = { ...fixture, runtime_id: "188c37f3-bff1-4bc7-aa02-8208c37fc44a" };
  const independent = readReviewRepositories(otherRuntime, undefined, { waitForGitPeer: true });
  const peer = await openPeer(2);
  peer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(independent).resolves.toEqual({ repositories: [fixture.path] });
  expect(controls).toEqual([
    expect.objectContaining({ action: "offer", runtime_id: runtime }),
    expect.objectContaining({ action: "offer", runtime_id: otherRuntime.runtime_id }),
  ]);
  expect(relays).toHaveLength(2);
});

it("keeps the first Git read on the peer when relay is usable before gathering completes", async () => {
  const { controls, relays } = server();
  const pending = readReviewRepositories(fixture, undefined, { waitForGitPeer: true });
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  const peer = TestPeer.peers[0];
  if (!peer) throw new Error("Missing workspace metadata offer");
  const sdp = "v=0\r\na=candidate:1 1 udp 16777215 192.0.2.2 42000 typ relay\r\n";
  peer.localDescription = { type: "offer", sdp };
  peer.iceGatheringState = "gathering";
  peer.dispatchEvent(new Event("icecandidate"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(controls).toEqual([expect.objectContaining({ action: "offer", sdp: { type: "offer", sdp } })]);
  peer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(pending).resolves.toEqual({ repositories: [fixture.path] });
  expect(relays).toEqual([]);
});

it.each(["deadline", "cancel"] as const)("settles an explicit Git read while a cold channel is pending at %s", async (mode) => {
  const { relays } = server();
  TestPeer.holdChannelOpen = true;
  const abort = new AbortController();
  const repositories = readReviewRepositories(fixture, abort.signal, { waitForGitPeer: true });
  const peer = await openPeer();
  await vi.advanceTimersByTimeAsync(2_999);
  expect(peer.channel.send).not.toHaveBeenCalled();
  expect(relays).toHaveLength(0);
  if (mode === "cancel") {
    const canceled = expect(repositories).rejects.toMatchObject({ name: "AbortError" });
    abort.abort();
    await canceled;
    expect(relays).toHaveLength(0);
  } else {
    await vi.advanceTimersByTimeAsync(1);
    await expect(repositories).resolves.toEqual(legacyRepositories);
    expect(relays.map(({ action }) => action)).toEqual(["repositories"]);
  }
  peer.openChannel();
  expect(peer.channel.send).not.toHaveBeenCalled();
});

it.each(["current", "older", "changed"] as const)("reads the complete repository inventory on a %s runtime", async (mode) => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const revision = "a".repeat(64);
  const read = readReviewRepositories(fixture);
  channel.reply({
    repositories: ["apps/first"], has_more: true, next_cursor: "moreRepos",
    ...(mode === "older" ? {} : { listing_revision: revision }),
  }, 1);
  await vi.advanceTimersByTimeAsync(0);
  if (mode !== "older" && channel.send.mock.calls.length === 2) {
    channel.reply({
      repositories: ["apps/second"], has_more: false,
      listing_revision: mode === "current" ? revision : "b".repeat(64),
    }, 2);
  }
  await expect(read).resolves.toEqual(mode === "current" ? {
    repositories: [`${fixture.path}/apps/first`, `${fixture.path}/apps/second`],
  } : legacyRepositories);
  expect(relays.map(({ action }) => action)).toEqual(mode === "current" ? ["repositories"] : ["repositories", "repositories"]);
  if (mode !== "older") expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"cursor":"moreRepos"'));
});

it("prefers the owning desktop runtime's review IPC even when a scoped metadata peer is warm", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const local = { repositories: ["/local/checkout"] };
  vi.stubGlobal("window", { daemonAPI: { readLocalReviewPage: async () => local } });

  await expect(readReviewRepositories(fixture)).resolves.toEqual(local);
  expect(channel.send).not.toHaveBeenCalled();
  expect(relays).toHaveLength(1);
});

it.each(["upgraded", "older", "mismatched"] as const)("continues API Git history on a %s peer", async (mode) => {
  const { relays } = server({ historyPositions: mode !== "older" });
  const first = await readGitHistory(fixture);
  expect(first).toMatchObject({ head, has_more: true });
  const { channel } = await openPeer();
  const history = readGitHistory({ ...fixture, head: first.head, offset: first.next_offset });
  const throughPeer = { ...legacyHistory, commits: [{ sha: changedHead, subject: "P2P next page" }], next_offset: 2 };

  if (mode !== "older") {
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 1, op: "git.history", limit: 100, ref: head, history_offset: 1,
    });
    channel.reply({ ...throughPeer, head: mode === "mismatched" ? changedHead : head }, 1);
  }
  if (mode === "upgraded") {
    await expect(history).resolves.toEqual(throughPeer);
    expect(relays.map(({ offset }) => offset)).toEqual([0]);
  } else {
    await expect(history).resolves.toMatchObject({ head, next_offset: 2, commits: legacyHistory.commits });
    expect(relays.map(({ offset, head }) => [offset, head])).toEqual([[0, undefined], [1, first.head]]);
    if (mode === "older") expect(channel.send).not.toHaveBeenCalled();
  }
});

it("ends a rewritten Git history continuation without falling back to HTTPS", async () => {
  const { relays } = server({ historyPositions: true });
  const first = await readGitHistory(fixture);
  const { channel } = await openPeer();
  const continuation = readGitHistory({ ...fixture, head: first.head, offset: first.next_offset });
  const rejected = expect(continuation).rejects.toThrow("Git history changed. Reload history to continue.");
  channel.reply({ git_history_changed: true }, 1);
  await rejected;
  expect(relays.map(({ offset }) => offset)).toEqual([0]);
});

it.each(["directory", "history", "cancel", "credential change", "transport close"] as const)("replaces the peer for an anchored %s request", async (mode) => {
  const { controls, relays } = server({ directoryPositions: true, historyPositions: true });
  await readGitHistory(fixture);
  const oldPeer = await openPeer();
  if (mode === "transport close") {
    const used = readReviewRepositories(fixture);
    oldPeer.channel.reply({ repositories: [""], has_more: false }, 1);
    await expect(used).resolves.toEqual({ repositories: [fixture.path] });
    oldPeer.channel.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(0);
    expect(TestPeer.peers).toHaveLength(1);
  } else {
    await vi.advanceTimersByTimeAsync(61_000);
  }
  expect(oldPeer.channel.readyState).toBe("closed");

  TestPeer.holdChannelOpen = true;
  const abort = new AbortController();
  const revision = "b".repeat(64);
  const continuation = mode === "history"
    ? readGitHistory({ ...fixture, head, offset: 1 }, abort.signal)
    : readWarmWorkspaceDirectory(directoryScope, { path: "src", cursor: "retired-peer", offset: 1, revision }, abort.signal);
  const replacement = await openPeer(1);
  expect(replacement.channel.send).not.toHaveBeenCalled();
  expect(relays).toHaveLength(1);
  if (mode === "cancel" || mode === "credential change") {
    const rejected = expect(continuation).rejects.toMatchObject({ name: "AbortError" });
    if (mode === "cancel") abort.abort();
    else client.setToken("replacement-token");
    await rejected;
    replacement.openChannel();
    expect(replacement.channel.send).not.toHaveBeenCalled();
    expect(relays).toHaveLength(1);
    return;
  }

  replacement.openChannel();
  await vi.advanceTimersByTimeAsync(0);
  const outbound = JSON.parse(replacement.channel.send.mock.lastCall?.[0] ?? "{}");
  if (mode === "history") {
    expect(outbound).toMatchObject({ op: "git.history", ref: head, history_offset: 1 });
    const page = { ...legacyHistory, next_offset: 2, commits: [{ sha: changedHead, subject: "Next commit" }] };
    replacement.channel.reply(page, 1);
    await expect(continuation).resolves.toEqual(page);
  } else {
    expect(outbound).toMatchObject({ op: "directories.list", path: "src", directory_offset: 1, listing_revision: revision });
    expect(outbound).not.toHaveProperty("cursor");
    const page = { ...directory, listing_revision: revision };
    replacement.channel.reply(page, 1);
    await expect(continuation).resolves.toEqual(page);
  }
  expect(relays).toHaveLength(1);
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close", "offer"]);
});

it("keeps the failure cooldown when the immediate replacement cannot serve a read", async () => {
  const { controls, relays } = server({ historyPositions: true });
  await readGitHistory(fixture);
  const oldPeer = await openPeer();
  const usePeer = readReviewRepositories(fixture);
  oldPeer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(usePeer).resolves.toEqual({ repositories: [fixture.path] });
  oldPeer.channel.dispatchEvent(new Event("close"));

  TestPeer.holdChannelOpen = true;
  const nextPage = { ...fixture, head, offset: 1 };
  const interrupted = readGitHistory(nextPage);
  const replacement = await openPeer(1);
  replacement.channel.dispatchEvent(new Event("close"));
  await expect(interrupted).resolves.toEqual({ ...legacyHistory, next_offset: 2 });
  await expect(readGitHistory(nextPage)).resolves.toEqual({ ...legacyHistory, next_offset: 2 });
  expect(TestPeer.peers).toHaveLength(2);
  expect(relays.slice(1)).toEqual([
    expect.objectContaining({ action: "git_history", head, offset: 1 }),
    expect.objectContaining({ action: "git_history", head, offset: 1 }),
  ]);
  expect(controls.filter(({ action }) => action === "offer")).toHaveLength(2);
});

it("retries an interrupted text search on the replacement peer without asking for file bodies", async () => {
  const { controls, relays } = server();
  await readGitHistory(fixture);
  const oldPeer = await openPeer();
  const prime = readReviewRepositories(fixture);
  oldPeer.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(prime).resolves.toEqual({ repositories: [fixture.path] });

  const search = readPeerWorkspaceContent({
    scope: directoryScope, term: "needle", files: [{ path: gitPath }],
  }, new AbortController().signal);
  const observed = search.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(oldPeer.channel.send).toHaveBeenCalledTimes(2);
  oldPeer.channel.dispatchEvent(new Event("close"));

  const replacement = await openPeer(1);
  expect(replacement.channel.send).toHaveBeenCalledOnce();
  replacement.channel.reply({ files: [{
    path: gitPath, failed: false, truncated: false, content_revision: "c".repeat(64),
    matches: [{ line: 1, offset: 0, snippet: "needle here", snippet_offset: 0, match_length: 6, window_offset: 0, column: 1 }],
  }] }, 1);
  await expect(observed).resolves.toMatchObject({
    matches: [{ path: gitPath, location: { text: "needle", line: 1 } }], scannedFiles: 1,
  });
  expect(controls.filter(({ action }) => action === "offer")).toHaveLength(2);
  expect(relays).toHaveLength(1);
});

it.each(["directory", "history", "preview"] as const)("replays an in-flight %s read at the same position", async (kind) => {
  const { controls, relays } = server({ directoryPositions: true, historyPositions: true });
  await readGitHistory(fixture);
  const old = await openPeer();
  const priming = readReviewRepositories(fixture);
  old.channel.reply({ repositories: [""], has_more: false }, 1);
  await priming;
  const revision = "b".repeat(64);
  const selection = { workspaceId: ws, runtimeId: runtime, taskId: task, root: fixture.path, path: "src/main.ts", waitForPeer: true };
  const request = kind === "directory" ? readWarmWorkspaceDirectory(directoryScope, { path: "src", offset: 1, revision })
    : kind === "history" ? readGitHistory({ ...fixture, offset: 1, head })
      : readWarmWorkspaceFilePreview(selection, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(old.channel.send).toHaveBeenCalledTimes(2);
  old.channel.dispatchEvent(new Event("close"));
  const replacement = await openPeer(1);
  const wire = JSON.parse(replacement.channel.send.mock.lastCall?.[0] ?? "{}");
  if (kind === "directory") {
    expect(wire).toMatchObject({ op: "directories.list", directory_offset: 1, listing_revision: revision });
    replacement.channel.reply({ ...directory, listing_revision: revision }, 1);
    await expect(request).resolves.toMatchObject({ listing_revision: revision, entries: directory.entries });
  } else if (kind === "history") {
    expect(wire).toMatchObject({ op: "git.history", history_offset: 1, ref: head });
    const page = { ...legacyHistory, next_offset: 2, commits: [{ sha: changedHead, subject: "Previous commit" }] };
    replacement.channel.reply(page, 1);
    await expect(request).resolves.toEqual(page);
  } else {
    expect(wire).toMatchObject({ op: "file.preview", path: selection.path, content_revision: revision });
    replacement.channel.reply({
      path: selection.path, content_revision: revision,
      content: { text: "git", encoding: "utf8", offset: 0, next_offset: 3, has_more: false, size: 3 },
    }, 1);
    await expect(request).resolves.toMatchObject({ kind: "preview", page: { content: { text: "git" } } });
  }
  expect(controls.filter(({ action }) => action === "offer")).toHaveLength(2);
  expect(relays).toHaveLength(1);
});

it("preserves pinned checkout history across warm pages and falls back when HEAD moves", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const first = readGitHistory(fixture);
  const firstPage = { head, commits: [{ sha: head, subject: "warm first" }], next_offset: 1, has_more: true };
  channel.reply({ ...firstPage, next_cursor: "cursor_1" }, 1);
  await expect(first).resolves.toEqual(firstPage);

  const second = readGitHistory({ ...fixture, head, offset: 1 });
  const secondPage = { head, commits: [{ sha: "c".repeat(40), subject: "warm second" }], next_offset: 2, has_more: true };
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({ id: 2, op: "git.history", cursor: "cursor_1", limit: 100 });
  channel.reply({ ...secondPage, next_cursor: "cursor_2" }, 2);
  await expect(second).resolves.toEqual(secondPage);

  const third = readGitHistory({ ...fixture, head, offset: 2 });
  channel.reply({ ...secondPage, head: changedHead, next_offset: 3, has_more: false }, 3);
  await expect(third).resolves.toEqual({ ...legacyHistory, next_offset: 3 });
  expect(relays).toHaveLength(2);
  expect(relays[1]).toMatchObject({ action: "git_history", offset: 2, head });
});

it("shares a checkout peer between directory metadata and Git while keeping nested checkouts separate", async () => {
  const { controls, relays } = server();
  await expect(readWarmWorkspaceDirectory(directoryScope, { path: "src" })).resolves.toBeNull();
  const { channel } = await openPeer();
  const read = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  channel.reply({ ...directory, directory_id: "untrusted", file_operations_supported: true }, 1);
  await expect(read).resolves.toEqual(directory);
  await expect(readWarmWorkspaceDirectory(directoryScope, { path: "lib", cursor: "dir-cursor" })).resolves.toBeNull();
  expect(channel.send).toHaveBeenCalledTimes(1);
  const second = readWarmWorkspaceDirectory(directoryScope, { path: "src", cursor: "dir-cursor" });
  channel.reply({ ...directory, entries: [{ path: "lib/outside", size: 1, directory: false }], next_offset: 4, has_more: false, next_cursor: undefined }, 2);
  await expect(second).resolves.toBeNull();

  const git = readReviewRepositories(fixture);
  expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"op":"git.repositories"'));
  channel.reply({ repositories: [""], has_more: false }, 3);
  await expect(git).resolves.toEqual({ repositories: [fixture.path] });
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);

  const nestedCheckout = { ...fixture, path: `${fixture.path}/nested` };
  await expect(readReviewRepositories(nestedCheckout)).resolves.toEqual(legacyRepositories);
  await openPeer(1);
  expect(channel.send).toHaveBeenCalledTimes(3);
  expect(controls.map(({ action }) => action)).toEqual(["offer", "offer"]);
  expect(relays).toHaveLength(1);
});

it("reports a changed folder continuation without replaying it through the API", async () => {
  const { relays } = server({ directoryPositions: true });
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const revision = "a".repeat(64);
  const reading = readWorkspaceChildDirectory({ ...fixture, scope: "run" }, {
    path: "src", offset: 2, revision, peer: directoryScope,
  }, new AbortController().signal);
  const rejected = expect(reading).rejects.toThrow("Directory changed. Refresh to continue.");
  expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"directory_offset":2'));
  channel.reply({ directory_changed: true }, 1);
  await rejected;
  expect(relays).toHaveLength(1);
});

it.each(["complete", "changed", "legacy"] as const)("loads a %s peer branch list without exposing a partial result", async (outcome) => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const reading = readGitBranches(fixture);
  const revision = "a".repeat(64);
  channel.reply({
    branches: ["refs/heads/dev"], has_more: true, next_cursor: "branchesCursor",
    ...(outcome !== "legacy" && { listing_revision: revision }),
  }, 1);
  await vi.advanceTimersByTimeAsync(0);
  if (outcome !== "legacy") {
    expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"cursor":"branchesCursor"'));
    channel.reply({
      branches: ["refs/heads/main"], has_more: false,
      listing_revision: outcome === "changed" ? "b".repeat(64) : revision,
    }, 2);
  }
  const direct = outcome === "complete";
  await expect(reading).resolves.toEqual({ branches: direct ? ["refs/heads/dev", "refs/heads/main"] : ["refs/heads/fallback"] });
  expect(relays.map(({ action }) => action)).toEqual(direct ? ["repositories"] : ["repositories", "branches"]);
});

it.each(["branches", "repositories"] as const)("restores the %s list and directory through one replacement peer", async (kind) => {
  const { controls, relays } = server({ parallelReads: true });
  await readGitHistory(fixture);
  const old = await openPeer();
  const prime = readReviewRepositories(fixture);
  old.channel.reply({ repositories: [""], has_more: false }, 1);
  await prime;

  const reading = kind === "branches" ? readGitBranches(fixture) : readReviewRepositories(fixture);
  old.channel.reply({ [kind]: ["old"], has_more: true, listing_revision: "a".repeat(64), next_cursor: "oldCursor" }, 2);
  await vi.advanceTimersByTimeAsync(0);
  expect(old.channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"cursor":"oldCursor"'));
  const folder = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  void folder.catch(() => undefined);
  old.channel.dispatchEvent(new Event("close"));

  await vi.advanceTimersByTimeAsync(0);
  const replacement = await openPeer(1);
  const requests = replacement.channel.send.mock.calls.map(([value]) => JSON.parse(value));
  const list = requests.find(({ op }) => op === `git.${kind}`);
  const directoryRequest = requests.find(({ op }) => op === "directories.list");
  expect(list).toBeDefined();
  expect(list).not.toHaveProperty("cursor");
  expect(directoryRequest).toMatchObject({ path: "src" });
  replacement.channel.reply({ [kind]: ["fresh"], has_more: false }, list.id);
  replacement.channel.reply(directory, directoryRequest.id);
  await expect(reading).resolves.toEqual(kind === "branches" ? { branches: ["fresh"] } : { repositories: [`${fixture.path}/fresh`] });
  await expect(folder).resolves.toEqual(directory);
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close", "offer"]);
  expect(relays.map(({ action }) => action)).toEqual(["git_history"]);
});

it("opens a directory while a slow Git read is still waiting on the same peer", async () => {
  const { controls, relays } = server({ parallelReads: true });
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const history = readGitHistory(fixture);
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({ id: 1, op: "git.history" });

  const folder = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({ id: 2, op: "directories.list" });
  await vi.advanceTimersByTimeAsync(300);
  channel.reply(directory, 2);
  await expect(folder).resolves.toEqual(directory);
  channel.reply(legacyHistory, 1);
  await expect(history).resolves.toEqual(legacyHistory);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  expect(relays.map(({ action }) => action)).toEqual(["repositories"]);
});

it("falls back only for the timed-out Git read and keeps its file lane usable", async () => {
  const { controls, relays } = server({ parallelReads: true, cancelReads: true });
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const history = readGitHistory(fixture);
  await vi.advanceTimersByTimeAsync(2_000);
  const folder = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  await vi.advanceTimersByTimeAsync(500);

  await expect(history).resolves.toEqual(legacyHistory);
  expect(channel.send).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, op: "cancel" }));
  channel.reply(directory, 2);
  await expect(folder).resolves.toEqual(directory);

  const resumed = readGitHistory(fixture);
  expect(channel.send).toHaveBeenCalledTimes(3);
  // An already completed response can race with its cancellation. It
  // releases the lane but cannot replace the selected HTTPS result.
  channel.reply({ ...legacyHistory, commits: [{ ...legacyHistory.commits[0], subject: "late" }] }, 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"id":3'));
  const recovered = { ...legacyHistory, commits: [{ ...legacyHistory.commits[0], subject: "recovered" }] };
  channel.reply(recovered, 3);
  await expect(resumed).resolves.toEqual(recovered);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  expect(relays.map(({ action }) => action)).toEqual(["repositories", "git_history"]);
});

it("keeps an in-flight Git read on its peer when directory metadata times out", async () => {
  const { controls, relays } = server({ parallelReads: true, cancelReads: true });
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const folder = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  await vi.advanceTimersByTimeAsync(2_000);
  const history = readGitHistory(fixture);

  await vi.advanceTimersByTimeAsync(500);
  await expect(folder).resolves.toBeNull();
  expect(channel.send).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, op: "cancel" }));
  const peerHistory = { ...legacyHistory, commits: [{ sha: head, subject: "Direct" }] };
  channel.reply(peerHistory, 2);
  await expect(history).resolves.toEqual(peerHistory);

  channel.emit(JSON.stringify({ id: 1, error: "failed" }));
  const resumed = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  channel.reply(directory, 3);
  await expect(resumed).resolves.toEqual(directory);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  expect(relays.map(({ action }) => action)).toEqual(["repositories"]);
});

it("drains distinct reads on an older peer in order without sharing it across workspaces", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const original = readReviewRepositories(fixture);
  const otherWorkspace = { ...fixture, workspace_id: "bd61c46a-fa41-4db9-8bd2-8c25c092b37d" };
  await expect(readReviewRepositories(otherWorkspace)).resolves.toEqual(legacyRepositories);
  const history = readGitHistory(fixture);
  expect(channel.send).toHaveBeenCalledTimes(1);
  channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(original).resolves.toEqual({ repositories: [fixture.path] });
  expect(channel.send).toHaveBeenLastCalledWith(expect.stringContaining('"op":"git.history"'));
  const peerHistory = { ...legacyHistory, commits: [{ sha: head, subject: "Direct" }] };
  channel.reply(peerHistory, 2);
  await expect(history).resolves.toEqual(peerHistory);
  expect(relays).toHaveLength(2);
});

it("does not send a queued Git read after its caller cancels", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const original = readReviewRepositories(fixture);
  const controller = new AbortController();
  const canceled = expect(readGitHistory(fixture, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await canceled;

  channel.reply({ repositories: [""], has_more: false }, 1);
  await original;
  expect(channel.send).toHaveBeenCalledOnce();
  expect(relays).toHaveLength(1);
});

it("uses HTTPS when the peer stays busy past the short queue budget", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const original = readReviewRepositories(fixture);
  const history = readGitHistory(fixture);
  expect(relays).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(300);
  await expect(history).resolves.toEqual(legacyHistory);
  channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(original).resolves.toEqual({ repositories: [fixture.path] });
  expect(channel.send).toHaveBeenCalledOnce();
  expect(relays).toHaveLength(2);
});

it.each(["wrong ID", "binary", "oversized UTF-8"])("closes a malformed warm response (%s) and uses HTTPS", async (kind) => {
  const { relays, controls } = server();
  await readReviewRepositories(fixture);
  const peer = await openPeer();
  const read = readReviewRepositories(fixture);
  if (kind === "wrong ID") peer.channel.reply({ repositories: [], has_more: false }, 4);
  else if (kind === "binary") peer.channel.emit(new Uint8Array([1]).buffer);
  else peer.channel.emit(JSON.stringify({ id: 1, result: { repositories: [], has_more: false, extra: "界".repeat(11_000) } }));
  await expect(read).resolves.toEqual(legacyRepositories);
  await expect(readReviewRepositories(fixture)).resolves.toEqual(legacyRepositories);
  expect(peer.close).toHaveBeenCalledOnce();
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close"]);
  expect(relays).toHaveLength(3);
});

it("lets a replacement caller reuse an aborted query's in-flight frame without closing the peer", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const peer = await openPeer();
  const controller = new AbortController();
  const read = readReviewRepositories(fixture, controller.signal);
  controller.abort();
  await expect(read).rejects.toMatchObject({ name: "AbortError" });

  const replacement = readReviewRepositories(fixture);
  peer.channel.reply({ repositories: ["fresh"], has_more: false }, 1);
  await expect(replacement).resolves.toEqual({ repositories: [fixture.path + "/fresh"] });
  expect(peer.channel.send).toHaveBeenCalledOnce();
  expect(peer.close).not.toHaveBeenCalled();
  expect(relays).toHaveLength(1);
});

it("discards an in-flight response after credential replacement without rerouting it", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const peer = await openPeer();
  const controller = new AbortController();
  const read = readReviewRepositories(fixture, controller.signal);
  const rejected = expect(read).rejects.toMatchObject({ name: "AbortError" });
  client.setToken("replacement-token");
  peer.channel.reply({ repositories: ["late"], has_more: false }, 1);
  await rejected;
  expect(peer.close).toHaveBeenCalledOnce();
  expect(relays).toHaveLength(1);
});

it("refreshes a recently used lease, bounds its lifetime, and leaves idle peers alone", async () => {
  const { controls } = server({ relayInstance: "a".repeat(32) });
  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  const active = await openPeer();
  await readReviewRepositories({ ...fixture, path: `${fixture.path}/idle` });
  const idle = await openPeer(1);

  for (let id = 1; id <= 9; id++) {
    await vi.advanceTimersByTimeAsync(30_000);
    const read = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
    active.channel.reply(directory, id);
    await expect(read).resolves.toEqual(directory);
  }
  expect(idle.close).toHaveBeenCalledOnce();
  expect(active.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(active.close).toHaveBeenCalledOnce();
  expect(controls.map(({ action }) => action)).toEqual([
    "offer", "offer", "refresh", "close", "refresh", "refresh", "refresh", "refresh", "refresh", "close",
  ]);
});

it("opens a new checkout by retiring the oldest idle peer and keeps a recent read", async () => {
  const { controls, relays } = server();
  const targets = Array.from({ length: 7 }, (_, index) => ({ ...fixture, path: `${fixture.path}/${index}` }));
  const [recent, oldest, , , , , next] = targets;
  if (!recent || !oldest || !next) throw new Error("Missing checkout fixture");
  for (const [index, target] of targets.slice(0, 6).entries()) {
    await readReviewRepositories(target);
    await openPeer(index);
    await vi.advanceTimersByTimeAsync(1);
  }
  await expect(readReviewRepositories(next)).resolves.toEqual(legacyRepositories);
  await vi.advanceTimersByTimeAsync(0);
  expect(TestPeer.peers).toHaveLength(6);
  await vi.advanceTimersByTimeAsync(6_000);
  const active = TestPeer.peers[0];
  if (!active) throw new Error("Missing recent peer");
  const activeRead = readReviewRepositories(recent);
  await readReviewRepositories(next);
  active.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(activeRead).resolves.toEqual({ repositories: [recent.path] });
  const replacement = await openPeer(6);
  const newRead = readReviewRepositories(next);
  replacement.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(newRead).resolves.toEqual({ repositories: [next.path] });

  expect(controls.filter(({ action }) => action === "close")).toEqual([expect.objectContaining({ path: oldest.path })]);
  expect(relays.filter(({ action }) => action === "repositories")).toHaveLength(8);
});

it.each(["before expiry", "after expiry"] as const)("pauses signaling while offline and recovers a used directory peer %s", async (timing) => {
  const { controls } = server();
  onlineManager.setOnline(false);
  await expect(readWarmWorkspaceDirectory(directoryScope, { path: "src" })).resolves.toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(TestPeer.peers).toHaveLength(0);
  onlineManager.setOnline(true);
  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  const peer = await openPeer();
  await vi.advanceTimersByTimeAsync(20_000);
  const initial = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  peer.channel.reply(directory, 1);
  await expect(initial).resolves.toEqual(directory);

  onlineManager.setOnline(false);
  await vi.advanceTimersByTimeAsync(timing === "before expiry" ? 30_000 : 41_000);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(0);
  if (timing === "before expiry") {
    expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh"]);
    await vi.advanceTimersByTimeAsync(11_000);
    const reused = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
    peer.channel.reply(directory, 2);
    await expect(reused).resolves.toEqual(directory);
  } else {
    expect(peer.close).toHaveBeenCalledOnce();
    expect(controls.map(({ action }) => action)).toEqual(["offer"]);
    await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
    await openPeer(1);
    expect(controls.map(({ action }) => action)).toEqual(["offer", "offer"]);
  }
});

it("abandons an ICE preflight when the client goes offline before sending the offer", async () => {
  const { controls } = server();
  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  await vi.advanceTimersByTimeAsync(0);
  onlineManager.setOnline(false);
  const preflight = await openPeer();
  expect(controls).toEqual([]);
  expect(preflight.close).toHaveBeenCalledOnce();

  onlineManager.setOnline(true);
  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  await openPeer(1);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
});

it.each([
  { status: 503, refreshWait: undefined },
  { status: 403, refreshWait: undefined },
  { status: 429, refreshWait: "7" },
  { status: 503, refreshWait: "20" },
])("handles renewal HTTP $status with Retry-After $refreshWait on the existing peer", async ({ status, refreshWait }) => {
  const { controls, relays } = server({ refreshStatus: status, refreshWait });
  await readReviewRepositories(fixture);
  const peer = await openPeer();
  const initial = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  peer.channel.reply(directory, 1);
  await expect(initial).resolves.toEqual(directory);

  await vi.advanceTimersByTimeAsync(45_000);
  if (status === 403) {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh", "close"]);
    return;
  }
  const duringRetry = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  peer.channel.reply(directory, 2);
  await expect(duringRetry).resolves.toEqual(directory);
  if (refreshWait === "20") {
    await vi.advanceTimersByTimeAsync(14_999);
    expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh"]);
    const beforeExpiry = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
    peer.channel.reply(directory, 3);
    await expect(beforeExpiry).resolves.toEqual(directory);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.close).toHaveBeenCalledOnce();
    expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh", "close"]);
    expect(relays).toHaveLength(1);
    return;
  }
  if (refreshWait === "7") {
    await vi.advanceTimersByTimeAsync(6_999);
    expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh"]);
    await vi.advanceTimersByTimeAsync(9_001);
  } else await vi.advanceTimersByTimeAsync(16_000);
  const extended = readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  peer.channel.reply(directory, 3);
  await expect(extended).resolves.toEqual(directory);
  expect(controls.map(({ action }) => action)).toEqual(["offer", "refresh", "refresh"]);
  expect(relays).toHaveLength(1);
});

it("uses HTTPS for each scope without repeatedly preflighting an unsupported runtime", async () => {
  const { controls, relays } = server({ status: 501 });
  await expect(readReviewRepositories(fixture)).resolves.toEqual(legacyRepositories);
  await openPeer();
  await expect(readReviewRepositories({ ...fixture, path: "/project/checkout/packages/app" })).resolves.toEqual(legacyRepositories);
  expect(controls.map(({ action }) => action)).toEqual(["offer"]);
  expect(TestPeer.peers).toHaveLength(1);
  expect(relays).toHaveLength(2);
});

it.each(["transport close", "read timeout", "invalid frame"] as const)("retries a previously used peer on demand after %s", async (reason) => {
  const { controls, relays } = server();
  await readReviewRepositories(fixture);
  const first = await openPeer();
  const initial = readReviewRepositories(fixture);
  first.channel.reply({ repositories: [""], has_more: false }, 1);
  await expect(initial).resolves.toEqual({ repositories: [fixture.path] });

  if (reason === "transport close") {
    first.channel.dispatchEvent(new Event("close"));
    await expect(readReviewRepositories(fixture)).resolves.toEqual(legacyRepositories);
  } else {
    const interrupted = readReviewRepositories(fixture);
    if (reason === "read timeout") {
      await vi.advanceTimersByTimeAsync(2_500);
      const replacement = await openPeer(1);
      replacement.channel.reply({ repositories: ["recovered"], has_more: false }, 1);
      await expect(interrupted).resolves.toEqual({ repositories: [fixture.path + "/recovered"] });
      expect(controls.map(({ action }) => action)).toEqual(["offer", "close", "offer"]);
      expect(relays).toHaveLength(1);
      return;
    }
    first.channel.emit(new Uint8Array([1]).buffer);
    await expect(interrupted).resolves.toEqual(legacyRepositories);
    expect(relays).toHaveLength(2);
  }
  await vi.advanceTimersByTimeAsync(5_000);
  expect(TestPeer.peers).toHaveLength(1);
  await expect(readReviewRepositories(fixture)).resolves.toEqual(legacyRepositories);
  await vi.advanceTimersByTimeAsync(0);
  if (reason === "invalid frame") {
    expect(TestPeer.peers).toHaveLength(1);
    expect(controls.map(({ action }) => action)).toEqual(["offer", "close"]);
    return;
  }
  const second = await openPeer(1);
  const resumed = readReviewRepositories(fixture);
  second.channel.reply({ repositories: ["reconnected"], has_more: false }, 1);
  await expect(resumed).resolves.toEqual({ repositories: [fixture.path + "/reconnected"] });
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close", "offer"]);
  expect(relays).toHaveLength(3);
});

it("lets a preview replace an idle peer without opening peers for cold previews", async () => {
  const { controls } = server();
  const selection = { workspaceId: ws, runtimeId: runtime, taskId: task, root: fixture.path, path: "src/main.ts" };
  const preview = () => readWarmWorkspaceFilePreview(selection, new AbortController().signal);
  await expect(preview()).resolves.toBeNull();
  expect(TestPeer.peers).toHaveLength(0);

  await readWarmWorkspaceDirectory(directoryScope, { path: "src" });
  await openPeer();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close"]);
  await expect(preview()).resolves.toBeNull();
  const replacement = await openPeer(1);
  const result = preview();
  await vi.advanceTimersByTimeAsync(0);
  replacement.channel.reply({
    path: selection.path, content_revision: "b".repeat(64),
    content: { text: "git", encoding: "utf8", offset: 0, next_offset: 3, has_more: false, size: 3 },
  }, 1);
  await expect(result).resolves.toMatchObject({ kind: "preview", page: { content: { text: "git" } } });
  expect(controls.map(({ action }) => action)).toEqual(["offer", "close", "offer"]);
});

it.each(["time out", "abort"] as const)("handles a first preview when its opening channel causes the wait to %s", async (mode) => {
  const { fetch } = server();
  const abort = new AbortController();
  TestPeer.holdChannelOpen = true;
  const preview = readWarmWorkspaceFilePreview({
    workspaceId: ws, runtimeId: runtime, taskId: task, root: fixture.path, path: "src/main.ts", waitForPeer: true,
  }, abort.signal);
  const peer = await openPeer();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/workspace-item"))).toHaveLength(1);
  const settled = vi.fn();
  void preview.then(settled, settled);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(settled).not.toHaveBeenCalled();
  if (mode === "abort") {
    const rejected = expect(preview).rejects.toMatchObject({ name: "AbortError" });
    abort.abort();
    await rejected;
  } else {
    await vi.advanceTimersByTimeAsync(1);
    await expect(preview).resolves.toEqual({ kind: "identity", fileId: task, revision: "b".repeat(64) });
  }
  peer.openChannel();
  expect(peer.channel.send).not.toHaveBeenCalled();
});

it.each(["warm", "interrupted"] as const)("reads an explicitly selected Git patch on a %s peer", async (mode) => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();

  const comparison = readGitManifest(gitComparison);
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({ id: 1, op: "git.review.capabilities" });
  channel.reply({ git_review: true }, 1);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
    id: 2, op: "git.review", action: "git_manifest", git_scope: "branch", target: "main", limit: 100,
  });
  channel.reply(gitPage(gitComparisonVersion, { git_metadata_only: true }), 2);
  await expect(comparison).resolves.toMatchObject({ version_id: gitComparisonVersion });

  const selected = readGitManifest({ ...fixture, version_id: gitComparisonVersion, target: "main", file_path: gitPath });
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
    id: 3, version_id: gitComparisonVersion, file_path: gitPath,
  });
  const grant = Math.floor(Date.now() / 1000 + 120).toString(16).padStart(16, "0") + "a".repeat(64);
  channel.reply(gitPage(gitPatchVersion, { parent_version_id: gitComparisonVersion, git_grant: grant }), 3);
  await expect(selected).resolves.toMatchObject({ version_id: gitPatchVersion });

  const read = readReviewFile({ ...fixture, version_id: gitPatchVersion, target: "main", file_path: gitPath, limit: 200 });
  expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
    id: 4, op: "git.review", action: "file", version_id: gitPatchVersion, target: "main", file_path: gitPath, limit: 100, offset: 0,
  });
  let replyChannel = channel;
  let id = 4;
  if (mode === "interrupted") {
    channel.dispatchEvent(new Event("close"));
    replyChannel = (await openPeer(1)).channel;
    expect(JSON.parse(replyChannel.send.mock.lastCall?.[0] ?? "{}")).toEqual({ id: 1, op: "git.review.capabilities" });
    replyChannel.reply({ git_review: true }, 1);
    await vi.advanceTimersByTimeAsync(0);
    id = 2;
    expect(JSON.parse(replyChannel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
      id, op: "git.review", action: "file", version_id: gitPatchVersion, file_path: gitPath, offset: 0, git_grant: grant,
    });
  }
  replyChannel.reply({ version_id: gitPatchVersion, path: gitPath, preview: "text", page: {
    lines: [{ kind: "add", text: "selected change" }], next_line: 1, has_more: false,
  } }, id);
  await expect(read).resolves.toMatchObject({ path: gitPath, preview: "text" });
  expect(relays.map(({ action }) => action)).toEqual(["repositories"]);
});

it("uses the authorized fallback after a legacy probe and keeps other metadata on the same peer", async () => {
  const { relays } = server();
  await readReviewRepositories(fixture);
  const { channel } = await openPeer();
  const comparison = readGitManifest(gitComparison);
  channel.emit(JSON.stringify({ id: 1, error: "bad_request" }));
  await expect(comparison).resolves.toMatchObject({ version_id: gitComparisonVersion });
  await readGitManifest(gitComparison);
  expect(channel.send).toHaveBeenCalledTimes(1);

  const repositories = readReviewRepositories(fixture);
  channel.reply({ repositories: [""], has_more: false }, 2);
  await expect(repositories).resolves.toEqual({ repositories: [fixture.path] });
  expect(relays.map(({ action }) => action)).toEqual(["repositories", "git_manifest", "git_manifest"]);
});
