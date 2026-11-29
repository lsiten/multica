// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ProjectResource, RuntimeDevice } from "@multica/core/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { createProjectHandoffStatusPolling } from "./project-handoff-status-polling";
import {
  beginGitAttempt, gitAttemptKey, resetGitAttempt, runGitAttempt, useProjectGitAttempts,
} from "./project-git-handoff-attempt";
import {
  createGitHandoffRequest, gitDestinationCheckouts, gitSourceCheckouts, gitTargetHeadOptions,
} from "./project-git-handoff";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "wrong-workspace" }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: { getState: () => ({ user: { id: "owner" } }) } }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const workspaceId = uuid(1);
const base = "a".repeat(40);
const head = "b".repeat(40);
const source = {
  workspaceId, workspaceSlug: "auth-workspace", userId: "owner", rootPath: "/fixture/source",
  runtimeId: uuid(2), projectId: uuid(3), resourceId: uuid(4), chatSessionId: "chat-1",
} as const;
const repoId = uuid(5);
const destination = { ...source, rootPath: "/fixture/destination", runtimeId: uuid(6), projectId: uuid(7), resourceId: uuid(8) };
const targetRepoId = uuid(9);

function resource(spec: { readonly id: string; readonly projectId: string; readonly type: ProjectResource["resource_type"]; readonly ref: Record<string, string> }): ProjectResource {
  return {
    id: spec.id, project_id: spec.projectId, workspace_id: workspaceId, resource_type: spec.type,
    resource_ref: spec.ref, label: null, position: 0, created_at: "", created_by: null,
  };
}
function runtime(spec: { readonly id: string; readonly daemon: string; readonly owner?: string }): RuntimeDevice {
  return {
    id: spec.id, daemon_id: spec.daemon, workspace_id: workspaceId, name: spec.daemon, runtime_mode: "local",
    provider: "", launch_header: "", status: "online", device_info: "", owner_id: spec.owner ?? "owner",
    visibility: "public", metadata: { capabilities: ["workspace-git-handoff-v1"] }, last_seen_at: null, created_at: "", updated_at: "",
  };
}

const sourceResources = [
  resource({ id: source.resourceId, projectId: source.projectId, type: "local_directory", ref: { local_path: source.rootPath, daemon_id: "source-daemon" } }),
  resource({ id: repoId, projectId: source.projectId, type: "github_repo", ref: { url: "git@example.test:team/repo.git" } }),
] as const;
const targetResources = [
  resource({ id: destination.resourceId, projectId: destination.projectId, type: "local_directory", ref: { local_path: destination.rootPath, daemon_id: "dest-daemon" } }),
  resource({ id: targetRepoId, projectId: destination.projectId, type: "github_repo", ref: { url: "https://EXAMPLE.test/team/repo" } }),
] as const;
const runtimes = [
  runtime({ id: source.runtimeId, daemon: "source-daemon" }),
  runtime({ id: destination.runtimeId, daemon: "dest-daemon" }),
] as const;
const fixtureCheckouts = () => {
  const [origin] = gitSourceCheckouts(source, sourceResources, runtimes);
  if (!origin) throw new TypeError("Expected the registered source checkout");
  const [target] = gitDestinationCheckouts(origin, { projectId: destination.projectId, resources: targetResources }, runtimes);
  if (!target) throw new TypeError("Expected an eligible registered target");
  return { origin, target };
};

const client = new QueryClient();
beforeEach(() => api.setToken("fake-token"));
afterEach(() => {
  vi.useRealTimers();
  client.clear();
  api.setToken(null);
  useProjectGitAttempts.setState({}, true);
  vi.unstubAllGlobals();
});

it("recovers the original Git receipt after a requested wait while its destination remains offline", async () => {
  vi.useFakeTimers();
  const { origin, target } = fixtureCheckouts();
  const request = createGitHandoffRequest(origin, target, { base, head });
  const key = request ? beginGitAttempt(source, request) : undefined;
  if (!request || !key) throw new TypeError("Expected an immutable Git handoff");
  const ref = `refs/multica/handoffs/${request.id}`;
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: request.id, state: "receiving" }))
    .mockResolvedValueOnce(Response.json({}, { status: 503, headers: { "Retry-After": "6" } }))
    .mockResolvedValueOnce(Response.json({ id: request.id, state: "copied", isolated_ref: ref }));
  vi.stubGlobal("fetch", fetchMock);
  await runGitAttempt({ key, action: "start" });
  const polling = createProjectHandoffStatusPolling(
    (signal) => runGitAttempt({ key, action: "status", signal }),
    () => useProjectGitAttempts.getState()[key]?.statusRetryAt,
  );
  polling.setForeground(true);
  polling.setEnabled(true);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  polling.setAvailability({ online: false, destination: "offline" }, true);
  await vi.advanceTimersByTimeAsync(1_000);
  polling.setAvailability({ online: true, destination: "offline" }, true);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(useProjectGitAttempts.getState()[key]?.receipt).toMatchObject({ id: request.id, state: "copied", isolated_ref: ref });
  await vi.advanceTimersByTimeAsync(30_000);
  const path = "/api/local-reviews/git-handoffs";
  expect(fetchMock.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method ?? "GET"])).toEqual([
    [path, "POST"], [`${path}/${request.id}`, "GET"], [`${path}/${request.id}`, "GET"],
  ]);
  polling.setForeground(false);
});

it("resumes the original Git status read after interrupting it in the background", async () => {
  vi.stubGlobal("crypto", undefined);
  vi.useFakeTimers();
  const { origin, target } = fixtureCheckouts();
  const request = createGitHandoffRequest(origin, target, { base, head });
  if (!request) throw new TypeError("Expected valid Git request");
  const key = beginGitAttempt(source, request);
  if (!key) throw new TypeError("Expected pinned Git attempt");
  const receiving = { id: request.id, state: "receiving" };
  const ref = `refs/multica/handoffs/${request.id}`;
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
    id: request.id, state: "copied", isolated_ref: ref,
  }))
    .mockResolvedValueOnce(Response.json(receiving))
    .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
  vi.stubGlobal("fetch", fetchMock);
  await runGitAttempt({ key, action: "start" });
  const polling = createProjectHandoffStatusPolling((signal) => runGitAttempt({ key, action: "status", signal }));
  polling.setEnabled(true);
  polling.setForeground(true);
  try {
    await vi.advanceTimersByTimeAsync(2_500);
    expect(useProjectGitAttempts.getState()[key]?.pending).toBe("status");
    polling.setForeground(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useProjectGitAttempts.getState()[key]).toMatchObject({ receipt: receiving, pending: undefined, activity: { idleReads: 0 } });

    polling.setForeground(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(useProjectGitAttempts.getState()[key]?.receipt?.isolated_ref).toBe(ref);
    expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
      ["/api/local-reviews/git-handoffs", "POST"],
      [`/api/local-reviews/git-handoffs/${request.id}`, "GET"],
      [`/api/local-reviews/git-handoffs/${request.id}`, "GET"],
    ]);
  } finally {
    polling.setForeground(false);
  }
});

it("counts only idle receipts during a long Git handoff", async () => {
  const { origin, target } = fixtureCheckouts();
  const request = createGitHandoffRequest(origin, target, { base, head });
  if (!request) throw new TypeError("Expected valid Git request");
  const key = beginGitAttempt(source, request);
  if (!key) throw new TypeError("Expected pinned Git attempt");
  const receipt = { id: request.id, state: "receiving" };
  let bytes = 0;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    ...receipt, progress: { received_bytes: ++bytes, total_bytes: 200 },
  })));
  await runGitAttempt({ key, action: "start" });
  for (let read = 0; read < 25; read++) await runGitAttempt({ key, action: "status" });
  expect(useProjectGitAttempts.getState()[key]?.activity).toEqual({ idleReads: 0, receivedBytes: bytes });

  vi.stubGlobal("fetch", vi.fn(async () => Response.json(receipt))
    .mockResolvedValueOnce(Response.json({ ...receipt, progress: { received_bytes: bytes - 1, total_bytes: 200 } }))
    .mockResolvedValueOnce(Response.json({ ...receipt, progress: { received_bytes: bytes, total_bytes: 200 } })));
  for (let read = 0; read < 20; read++) await runGitAttempt({ key, action: "status" });
  expect(useProjectGitAttempts.getState()[key]?.activity).toEqual({ idleReads: 20, receivedBytes: bytes });
  expect(useProjectGitAttempts.getState()[key]?.receipt?.progress).toEqual({ received_bytes: bytes, total_bytes: 200 });
});

it("loads only selected target HEAD and submits the pinned checkout, base and commit by metadata", async () => {
  const wire: { path: string; method: string; body: unknown }[] = [];
  let id = "";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const data: unknown = init.body ? JSON.parse(String(init.body)) : undefined;
    wire.push({ path, method: init.method ?? "GET", body: data });
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer fake-token");
    if (path.endsWith("/execute")) {
      expect(headers.get("X-Workspace-Slug")).toBe(source.workspaceSlug);
      return Response.json({ page: { head: base, commits: [], next_offset: 0, has_more: false } });
    }
    expect(headers.get("X-Workspace-ID")).toBe(workspaceId);
    return Response.json({ id, state: init.method === "POST" ? "receiving" : "copied",
      ...(init.method ? {} : { isolated_ref: `refs/multica/handoffs/${id}` }) });
  }));
  const unchosen = new QueryObserver(client, gitTargetHeadOptions(undefined));
  const unmount = unchosen.subscribe(() => {});
  const { origin, target } = fixtureCheckouts();
  expect(wire).toEqual([]);
  const current = await client.fetchQuery(gitTargetHeadOptions(target));
  if (!current) throw new TypeError("Expected current target HEAD");
  const request = createGitHandoffRequest(origin, target, { base: current, head });
  if (!request) throw new TypeError("Expected valid, distinct Git object IDs");
  id = request.id;
  const key = beginGitAttempt(source, request);
  if (!key) throw new TypeError("Expected pinned Git attempt");
  expect(wire).toHaveLength(1);
  await runGitAttempt({ key, action: "start" });
  await runGitAttempt({ key, action: "status" });

  expect(wire).toEqual([
    { path: "/api/local-reviews/execute", method: "POST", body: expect.objectContaining({
      path: destination.rootPath, runtime_id: destination.runtimeId, project_resource_id: destination.resourceId,
      action: "git_history", scope: "checkout", offset: 0, limit: 1,
    }) },
    { path: "/api/local-reviews/git-handoffs", method: "POST", body: {
      id, source: {
        runtime_id: source.runtimeId, repository_resource_id: repoId, project_resource_id: source.resourceId, path: source.rootPath,
      }, destination: {
        runtime_id: destination.runtimeId, repository_resource_id: targetRepoId,
        project_resource_id: destination.resourceId, path: destination.rootPath,
      }, base_oid: base, head_oid: head,
    } },
    { path: `/api/local-reviews/git-handoffs/${id}`, method: "GET", body: undefined },
  ]);
  expect(useProjectGitAttempts.getState()[key]?.receipt?.isolated_ref).toBe(`refs/multica/handoffs/${id}`);
  unmount();
});

it("rejects wrong ownership, absent or ambiguous repository, and an invalid base", () => {
  const { origin, target } = fixtureCheckouts();
  const scope = { projectId: destination.projectId, resources: targetResources };
  const wrongRepo = { ...targetResources[1], resource_ref: { url: "https://example.test/other/repo" } };
  expect(gitDestinationCheckouts(origin, scope, [runtimes[0],
    runtime({ id: destination.runtimeId, daemon: "dest-daemon", owner: "other" })])).toEqual([]);
  expect(gitDestinationCheckouts(origin, { ...scope, resources: [targetResources[0], wrongRepo] }, runtimes)).toEqual([]);
  expect(gitDestinationCheckouts(origin, { ...scope, resources: [...targetResources, { ...wrongRepo, id: uuid(10),
    resource_ref: { url: "ssh://git@example.test/team/repo" } }] }, runtimes)).toEqual([]);
  expect(createGitHandoffRequest(origin, target, { base: head, head })).toBeUndefined();
  expect(createGitHandoffRequest(origin, target, { base: "c".repeat(64), head })).toBeUndefined();
});

it("keeps a remote Git target available when the most recent alias lacks handoff support", () => {
  const { origin } = fixtureCheckouts();
  const incompatible = {
    ...runtime({ id: uuid(12), daemon: "dest-daemon" }),
    last_seen_at: "2026-10-02T00:00:00Z",
    metadata: { capabilities: [] },
  };

  const targets = gitDestinationCheckouts(origin, { projectId: destination.projectId, resources: targetResources }, [...runtimes, incompatible]);

  expect(targets).toMatchObject([{ directory: { runtimeId: destination.runtimeId, resourceId: destination.resourceId } }]);
});

it("finds a Git sender on the registered daemon when the browsing runtime lacks handoff support", () => {
  const browsing = { ...runtimes[0], metadata: { capabilities: [] } };
  const sender = runtime({ id: uuid(13), daemon: "source-daemon" });
  const foreign = runtime({ id: uuid(14), daemon: "source-daemon", owner: "other" });
  const unrelated = runtime({ id: uuid(15), daemon: "other-daemon" });

  expect(gitSourceCheckouts(source, sourceResources, [browsing, foreign, unrelated, sender])).toMatchObject([
    { directory: { runtimeId: sender.id, resourceId: source.resourceId, rootPath: source.rootPath }, repository: { id: repoId } },
  ]);
  expect(gitSourceCheckouts(source, sourceResources, [browsing, foreign, unrelated])).toEqual([]);
});

it("pins an alias Git sender and reopens the same attempt from the browsing checkout", async () => {
  const { origin, target } = fixtureCheckouts();
  const sender = { ...origin.directory, runtimeId: uuid(13) };
  const request = createGitHandoffRequest({ ...origin, directory: sender }, target, { base, head });
  if (!request) throw new TypeError("Expected a valid Git handoff request");
  expect(beginGitAttempt(source, request, { ...sender, rootPath: "/fixture/other" })).toBeUndefined();
  expect(beginGitAttempt(source, request)).toBeUndefined();

  const key = beginGitAttempt(source, request, sender);
  expect(key).toBe(gitAttemptKey(source, head));
  expect(beginGitAttempt(source, { ...request, id: uuid(14) }, sender)).toBeUndefined();
  if (!key) throw new TypeError("Expected the original attempt key");
  const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
    id: request.id, state: "receiving",
  }));
  vi.stubGlobal("fetch", fetchMock);
  await runGitAttempt({ key, action: "start" });
  await runGitAttempt({ key, action: "status" });

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
    id: request.id, source: { runtime_id: sender.runtimeId, project_resource_id: source.resourceId, path: source.rootPath },
  });
  expect(String(fetchMock.mock.calls[1]?.[0])).toMatch(new RegExp(`${request.id}$`));
});

it.each([{ status: 503, allowed: 2 }, { status: 403, allowed: 0 }])(
  "keeps Git status recovery bounded after HTTP $status",
  async ({ status, allowed }) => {
    const { origin, target } = fixtureCheckouts();
    const request = createGitHandoffRequest(origin, target, { base, head });
    if (!request) throw new TypeError("Expected valid Git request");
    const key = beginGitAttempt(source, request);
    if (!key) throw new TypeError("Expected pinned Git attempt");
    const receiving = { id: request.id, state: "receiving" };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}, { status }))
      .mockResolvedValueOnce(Response.json(receiving));
    vi.stubGlobal("fetch", fetchMock);

    await runGitAttempt({ key, action: "start" });
    for (let read = 0; read < allowed; read++) {
      await runGitAttempt({ key, action: "status" });
      expect(useProjectGitAttempts.getState()[key]).toMatchObject({ receipt: receiving, problem: undefined });
    }
    await runGitAttempt({ key, action: "status" });
    expect(useProjectGitAttempts.getState()[key]).toMatchObject({ receipt: receiving, problem: "status_unconfirmed" });

    const ref = `refs/multica/handoffs/${request.id}`;
    fetchMock.mockResolvedValueOnce(Response.json({ id: request.id, state: "copied", isolated_ref: ref }));
    await runGitAttempt({ key, action: "status" });
    expect(useProjectGitAttempts.getState()[key]).toMatchObject({
      receipt: { id: request.id, state: "copied", isolated_ref: ref }, problem: undefined,
    });
    expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
      ["/api/local-reviews/git-handoffs", "POST"],
      ...Array.from({ length: allowed + 2 }, () => [`/api/local-reviews/git-handoffs/${request.id}`, "GET"]),
    ]);
  },
);

it("cancels the Git handoff before an overlapping status response and keeps the cancellation", async () => {
  const { origin, target } = fixtureCheckouts();
  const request = createGitHandoffRequest(origin, target, { base, head });
  if (!request) throw new TypeError("Expected valid Git request");
  const key = beginGitAttempt(source, request);
  if (!key) throw new TypeError("Expected pinned Git attempt");
  const stale = Promise.withResolvers<Response>();
  const fetchMock = vi.fn((_: string, init: RequestInit) =>
    init.method === undefined ? stale.promise :
      Promise.resolve(Response.json({ id: request.id, state: init.method === "DELETE" ? "canceled" : "receiving" })));
  vi.stubGlobal("fetch", fetchMock);
  await runGitAttempt({ key, action: "start" });

  const checking = runGitAttempt({ key, action: "status" });
  await runGitAttempt({ key, action: "cancel" });
  expect(useProjectGitAttempts.getState()[key]?.receipt?.state).toBe("canceled");
  stale.resolve(Response.json({ id: request.id, state: "receiving" }));
  await checking;

  expect(useProjectGitAttempts.getState()[key]).toMatchObject({ receipt: { state: "canceled" }, pending: undefined });
  const endpoint = "/api/local-reviews/git-handoffs";
  expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
    [endpoint, "POST"], [`${endpoint}/${request.id}`, "GET"], [`${endpoint}/${request.id}`, "DELETE"],
  ]);
});

it("keeps a malformed isolated ref unconfirmed and retries and cancels only the same request", async () => {
  const { origin, target } = fixtureCheckouts();
  const request = createGitHandoffRequest(origin, target, { base, head });
  if (!request) throw new TypeError("Expected valid Git request");
  const key = beginGitAttempt(source, request);
  if (!key) throw new TypeError("Expected pinned Git attempt");
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => Response.json({
    id: request.id, state: init.method === "DELETE" ? "canceled" : "receiving",
  })).mockResolvedValueOnce(Response.json({ id: request.id, state: "copied", isolated_ref: "refs/heads/main" }));
  vi.stubGlobal("fetch", fetchMock);

  await runGitAttempt({ key, action: "start" });
  expect(useProjectGitAttempts.getState()[key]?.receipt).toBeUndefined();
  expect(useProjectGitAttempts.getState()[key]?.problem).toBe("start_unconfirmed");
  resetGitAttempt(key);
  expect(useProjectGitAttempts.getState()[key]?.request.id).toBe(request.id);
  await runGitAttempt({ key, action: "start" });
  await runGitAttempt({ key: gitAttemptKey({ ...source, chatSessionId: "other" }, head), action: "cancel" });
  await runGitAttempt({ key, action: "cancel" });

  expect(fetchMock.mock.calls).toHaveLength(3);
  expect(fetchMock.mock.calls[0]?.[1].body).toBe(fetchMock.mock.calls[1]?.[1].body);
  expect(fetchMock.mock.calls[2]).toEqual([
    `https://api.example.test/api/local-reviews/git-handoffs/${request.id}`,
    expect.objectContaining({ method: "DELETE", body: undefined }),
  ]);
  expect(useProjectGitAttempts.getState()[key]?.receipt?.state).toBe("canceled");
  resetGitAttempt(key);
  expect(useProjectGitAttempts.getState()[key]).toBeUndefined();
});
