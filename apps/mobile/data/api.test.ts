// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "./api";
import { invalidateSessionEpoch } from "./session-epoch";

// api.ts refuses to load without a base URL; set it before the import runs.
vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});

// The real store pulls in expo-secure-store; the client only reads the slug
// and id.
const workspace = vi.hoisted(() => ({ slug: null as string | null, id: null as string | null }));
vi.mock("@/data/workspace-store", () => ({
  getCurrentSlug: () => workspace.slug,
  getCurrentWorkspaceId: () => workspace.id,
}));

// The server counts a request against the workspace's rate limit by its id
// (MUL-11336); a per-call slug for another workspace does not carry it along.
describe("workspace headers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    workspace.slug = null;
    workspace.id = null;
  });

  it("sends the current workspace's id with its slug", async () => {
    workspace.slug = "acme";
    workspace.id = "ws-1";
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await api.listAgents();
    await api.updateNotificationPreferences({}, "other");
    const [current, other] = fetchMock.mock.calls.map((call) => call[1]?.headers as Record<string, string>);
    expect(current).toMatchObject({ "X-Workspace-Slug": "acme", "X-Workspace-ID": "ws-1" });
    expect(other?.["X-Workspace-Slug"]).toBe("other");
    expect(other).not.toHaveProperty("X-Workspace-ID");
  });
});

describe("API session ownership", () => {
  afterEach(() => {
    api.setToken(null);
    api.setOptions({ onUnauthorized: undefined });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["renewal", "account switch", "logout"] as const)("ignores an old 401 after %s", async (transition) => {
    let respond!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unauthorized = vi.fn();
    api.setOptions({ onUnauthorized: unauthorized });
    api.setToken("old-token");
    const pending = api.deleteComment("comment-1");
    const rejected = expect(pending).rejects.toMatchObject({ status: 401 });
    if (transition !== "renewal") invalidateSessionEpoch();
    if (transition !== "logout") api.setToken("new-token");
    respond(new Response("{}", { status: 401 }));
    await rejected;
    expect(unauthorized).not.toHaveBeenCalled();
    expect(api.getToken()).toBe(transition === "logout" ? "old-token" : "new-token");
  });

  it("ends the session when its current credential is rejected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unauthorized = vi.fn();
    api.setOptions({ onUnauthorized: unauthorized });
    api.setToken("current-token");
    await expect(api.deleteComment("comment-1")).rejects.toMatchObject({ status: 401 });
    expect(unauthorized).toHaveBeenCalledOnce();
  });
});


describe("native notification API boundaries", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("treats malformed configuration as unavailable and never accepts a malformed registration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: "yes", topics: [42] })));
    await expect(api.getMobilePushConfiguration()).resolves.toEqual({ enabled: false, topics: [], environments: [] });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ registered: "yes" })));
    await expect(api.registerMobilePushDevice({ token: "abcd", topic: "test.app", environment: "sandbox" })).rejects.toThrow("Push registration failed");
  });

  it("marks a push's source workspace read and rejects a malformed read receipt", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: "inbox-1", workspace_id: "workspace-2", type: "mentioned" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.markInboxRead("inbox-1", "other-workspace")).resolves.toMatchObject({ workspace_id: "workspace-2", id: "inbox-1" });
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/inbox/inbox-1/read"), expect.objectContaining({ headers: expect.objectContaining({ "X-Workspace-Slug": "other-workspace" }) }));
    fetchMock.mockResolvedValueOnce(Response.json({ id: 42 }));
    await expect(api.markInboxRead("inbox-1", "other-workspace")).rejects.toThrow("Inbox read response invalid");

  });
});

describe("api.searchIssues", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [true, true],
    ["yes", undefined],
  ])("asks for partial results and reads comments_incomplete %j as %j", async (raw, want) => {
    const fetchMock = vi.fn(async () => Response.json({ issues: [], comments_incomplete: raw }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await api.searchIssues({ q: "bug", allow_partial: true });
    expect(res).toEqual({ issues: [], comments_incomplete: want });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/api/issues/search?q=bug&allow_partial=true",
      expect.any(Object),
    );
  });
});

describe("api.listAgents", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [undefined, "/api/agents"],
    [{ includeArchived: false }, "/api/agents"],
    [{ includeArchived: true }, "/api/agents?include_archived=true"],
  ])("with %j requests %s", async (opts, path) => {
    const fetchMock = vi.fn(async () => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.listAgents(opts)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`https://api.example.test${path}`, expect.any(Object));
  });
});

// The server leaves guests out of the member list unless the caller declares
// it can render them; useIsGuest reads the caller's own row from that list.
describe("api.listMembers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("advertises the guest capability", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await api.listMembers("ws-1");
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["X-Client-Capabilities"]).toBe("workspace-guests-v1");
  });
});

describe("api.deleteComment", () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // #8296: servers that keep a deleted comment's replies also route
  // /keep-replies; older servers do not, so a keep-replies delete that reaches
  // one fails instead of deleting the replies too.
  it.each([
    [{ keepReplies: true }, "https://api.example.test/api/comments/comment-1/keep-replies"],
    [{ keepReplies: false }, "https://api.example.test/api/comments/comment-1"],
    [undefined, "https://api.example.test/api/comments/comment-1"],
  ])("with %j sends DELETE %s", async (opts, url) => {
    await api.deleteComment("comment-1", opts);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method: "DELETE" }));
  });
});


describe("api.listIssues requester compatibility", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([false, true])("checks server support before returning Created rows (supported=%s)", async (supported) => {
    const fetchMock = vi.fn(async (_url: string) => Response.json({ issues: [], total: 0, ...(supported ? { created_by_user_id: "me" } : {}) }));
    vi.stubGlobal("fetch", fetchMock);
    await api.listIssues({ created_by_user_id: "me" });
    expect(fetchMock).toHaveBeenCalledTimes(supported ? 1 : 2);
    if (!supported) expect(String(fetchMock.mock.calls[1]?.[0])).toContain("creator_id=me");
  });
});

describe("api.sendChatMessage steering", () => {
  const accepted = {
    message_id: "message-1",
    task_id: "task-1",
    created_at: "2026-11-16T00:00:00Z",
  };

  afterEach(() => vi.unstubAllGlobals());

  // The server decides whether a send can join the running reply; the client
  // only states intent. Default sends ask to steer, the explicit queue does not.
  it.each([
    [undefined, true],
    [{ attachmentIds: ["attachment-1"] }, true],
    [{ queue: false }, true],
    [{ queue: true }, false],
  ])("with %j sends steer=%s", async (opts, steer) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json(accepted, { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.sendChatMessage("session-1", "use the new path", opts);

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.steer).toBe(steer);
    expect(body.content).toBe("use the new path");
  });
});

describe("native workspace download signaling", () => {
  const source = {
    runtime_id: "00000000-0000-4000-8000-000000000001",
    file_id: "00000000-0000-4000-8000-000000000002",
    project_resource_id: "00000000-0000-4000-8000-000000000003",
    path: "/project",
  };
  const response = {
    session_id: "download-session",
    sdp: { type: "offer", sdp: "v=0" },
    size: 4,
    sha256: "c".repeat(64),
    expires_at: "2026-11-29T01:00:00Z",
    ice: { ice_servers: [], turn_configured: false },
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the exact workspace header and requests lease and windowed transfer only on the offer", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.signalWorkspaceDownload("workspace-1", { ...source, action: "offer" })).resolves.toEqual(response);
    const renew = { ...source, action: "renew", session_id: "download-session" } as const;
    await expect(api.signalWorkspaceDownload("workspace-1", renew)).resolves.toBeUndefined();
    const requests = fetchMock.mock.calls.map(([url, init]) =>
      [new URL(String(url)).search, init?.headers, JSON.parse(String(init?.body))],
    );
    expect(requests).toEqual([
      ["?lease=1&windowed=1", expect.objectContaining({ "X-Workspace-ID": "workspace-1", "X-Workspace-Slug": "" }), { ...source, action: "offer" }],
      ["", expect.objectContaining({ "X-Workspace-ID": "workspace-1", "X-Workspace-Slug": "" }), renew],
    ]);
  });

  it("rejects an invalid manifest and omits signaling secrets from the parse diagnostic", async () => {
    const diagnostic = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      ...response, sha256: "invalid",
      ice: { ice_servers: [{ urls: ["turn:example.test"], credential: "secret-fixture" }], turn_configured: true },
    })));
    await expect(api.signalWorkspaceDownload("workspace-1", { ...source, action: "offer" })).rejects.toThrow("Invalid workspace download offer");
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining("workspace-downloads"), expect.objectContaining({ received: "[redacted]" }));
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("secret-fixture");
  });

  it("preserves the server wait on a throttled renewal response", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", {
      status: 429,
      headers: { "Retry-After": "7" },
    })));
    await expect(api.signalWorkspaceDownload("workspace-1", {
      ...source, action: "renew", session_id: "download-session",
    })).rejects.toMatchObject({ status: 429, retryAfterMs: 7_000 });
  });
});
