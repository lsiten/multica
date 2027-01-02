// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { scope, grantWire } from "./vscreen-fixtures";
import { parseVscreenMirrorSession } from "./vscreen-mirror";
import { parseVscreenSources } from "./vscreen-state";
import { envelope, sourceWire } from "./vscreen-fixtures";
afterEach(() => vi.unstubAllGlobals());
function viewer() {
  const binding = parseVscreenSources(
    { ...envelope, sources: [sourceWire] },
    scope,
  )?.sources[0];
  if (!binding) throw new Error("Invalid fixture");
  return { sessionId: "session-1", viewerId: "viewer-1", binding };
}
const session = {
  id: "session-1",
  workspace_id: scope.workspaceId,
  runtime_id: scope.runtimeId,
  user_id: scope.accountId,
  daemon_id: "daemon-1",
  viewer_id: "viewer-1",
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "2099-01-01T00:00:00Z",
  state: "answered",
  answer: { type: "answer", sdp: "v=0" },
  ice_config: { ice_servers: [], turn_configured: false },
  viewer_grant: grantWire,
};
describe("Vscreen viewer consumer boundary", () => {
  it("gathers scoped ICE using the real config route when starting a viewer", async () => {
    // Given
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          ice_servers: [
            { urls: "turn:relay.example.test", username: "fixture" },
          ],
          turn_configured: true,
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    // When
    const config = await new ApiClient(scope.backendIdentity)
      .vscreen(scope)
      .getIceConfig();
    // Then
    expect(fetch.mock.calls[0]?.[0]).toBe(
      `${scope.backendIdentity}/api/runtimes/runtime-1/mirror/config`,
    );
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      "X-Workspace-ID": "ws-1",
      "X-Workspace-Slug": "",
    });
    expect(config?.turnConfigured).toBe(true);
  });
  it("retains negotiated output when the daemon publishes video quality", () => {
    // Given / When
    const result = parseVscreenMirrorSession(
      {
        ...session,
        video_quality: {
          width: 1280,
          height: 720,
          fps: 30,
          bitrate: 14000000,
          max_level_idc: 31,
        },
      },
      scope,
      viewer(),
    );
    // Then
    expect(result?.videoQuality).toEqual({
      width: 1280,
      height: 720,
      fps: 30,
      bitrate: 14000000,
      maxLevelIdc: 31,
    });
  });
  it("allows initial negotiation when quality is not available yet", () => {
    // Given / When
    const result = parseVscreenMirrorSession(session, scope, viewer());
    // Then
    expect(result?.videoQuality).toBeUndefined();
    expect(result?.id).toBe("session-1");
  });
  it.each([
    { label: "an owned closure", state: "closed", user: scope.accountId, expected: "closed" },
    { label: "another viewer's closure", state: "closed", user: "other-user", expected: null },
    { label: "an answer without a grant", state: "answered", user: scope.accountId, expected: null },
  ])("scopes the wait response for $label", async ({ state, user, expected }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ...session, state, user_id: user, viewer_grant: undefined })),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await new ApiClient(scope.backendIdentity).vscreen(scope)
      .getMirrorSession(viewer(), { waitForAnswer: true });
    expect(result?.state ?? null).toBe(expected);
    expect(result?.answer).toBeUndefined();
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("wait_for_answer")).toBe("1");
  });
  it.each([
    { viewerId: "viewer-1", state: "answered", grant: grantWire, expected: { state: "answered" } },
    { viewerId: "viewer-1", state: "answered", grant: undefined, expected: null },
    { viewerId: "foreign-viewer", state: "closed", grant: undefined, expected: null },
    { viewerId: "viewer-1", state: "failed", grant: undefined, expected: { state: "failed", failureReason: "source_gone" } },
  ])("scopes playback status for $viewerId in state $state", async ({ viewerId, state, grant, expected }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      id: session.id, workspace_id: scope.workspaceId, runtime_id: scope.runtimeId,
      user_id: scope.accountId, viewer_id: viewerId, state, viewer_grant: grant,
      ...(state === "failed" && { failure_reason: "source_gone" }),
    }));
    vi.stubGlobal("fetch", fetch);

    const result = await new ApiClient(scope.backendIdentity).vscreen(scope).getMirrorPlaybackStatus(viewer());

    if (expected) expect(result).toMatchObject(expected);
    else expect(result).toBeNull();
    const query = new URL(String(fetch.mock.calls[0]?.[0])).searchParams;
    expect(query.get("status_only")).toBe("1");
    expect(query.get("wait_for_answer")).toBe("1");
  });
  it("rejects an impossible H264 quality when the response exceeds the negotiated level", () => {
    // Given / When
    const result = parseVscreenMirrorSession(
      {
        ...session,
        video_quality: {
          width: 1600,
          height: 900,
          fps: 30,
          bitrate: 14000000,
          max_level_idc: 31,
        },
      },
      scope,
      viewer(),
    );
    // Then
    expect(result).toBeNull();
  });
  it("keeps the viewer DELETE alive when the page or native window closes", async () => {
    // Given
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    // When
    await new ApiClient(scope.backendIdentity)
      .vscreen(scope)
      .closeMirrorSession(viewer());
    // Then
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: "DELETE",
      keepalive: true,
    });
  });
  it("sends an explicit video profile when opening a mirror", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify(session), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetch);

    await new ApiClient(scope.backendIdentity).vscreen(scope).createMirrorSession({
      viewerId: "viewer-1",
      offer: { type: "offer", sdp: "v=0" },
      binding: viewer().binding,
      videoProfile: "saver",
    });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      video_profile: "saver",
      transport: "video",
    });
  });
  it("maps text profile to wire-compatible clear profile with prefer_text flag only for text", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      new Response(JSON.stringify(session), { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    const api = new ApiClient(scope.backendIdentity).vscreen(scope);

    await api.createMirrorSession({
      viewerId: "viewer-1",
      offer: { type: "offer", sdp: "v=0" },
      binding: viewer().binding,
      videoProfile: "text",
    });
    const textBody = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(textBody).toMatchObject({ video_profile: "clear", prefer_text: true });
    expect(textBody).not.toHaveProperty("video_profile", "text");

    for (const videoProfile of ["auto", "clear", "smooth", "saver", undefined] as const) {
      fetch.mockClear();
      await api.createMirrorSession({
        viewerId: "viewer-1",
        offer: { type: "offer", sdp: "v=0" },
        binding: viewer().binding,
        videoProfile,
      });
      const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
      expect(body).not.toHaveProperty("prefer_text");
      expect(body.video_profile).toBe(videoProfile);
    }
  });
  it("accepts level 5.0 video quality within 2560x1440@20 and 20Mbps", () => {
    const result = parseVscreenMirrorSession(
      {
        ...session,
        video_quality: { width: 2560, height: 1440, fps: 20, bitrate: 20_000_000, max_level_idc: 50 },
      },
      scope,
      viewer(),
    );
    expect(result?.videoQuality).toEqual({
      width: 2560, height: 1440, fps: 20, bitrate: 20_000_000, maxLevelIdc: 50,
    });
  });
  it.each([
    { width: 2559, height: 1440, fps: 20, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2560, height: 1439, fps: 20, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2562, height: 1440, fps: 20, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2560, height: 1442, fps: 20, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2560, height: 1440, fps: 21, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2560, height: 1440, fps: 30, bitrate: 20_000_000, max_level_idc: 50 },
    { width: 2560, height: 1440, fps: 20, bitrate: 20_000_001, max_level_idc: 50 },
    { width: 2560, height: 1440, fps: 20, bitrate: 20_000_001, max_level_idc: 40 },
    { width: 1600, height: 900, fps: 30, bitrate: 20_000_001, max_level_idc: 40 },
    { width: 1920, height: 900, fps: 30, bitrate: 20_000_000, max_level_idc: 40 },
    { width: 1600, height: 900, fps: 31, bitrate: 20_000_000, max_level_idc: 40 },
    { width: 1280, height: 720, fps: 30, bitrate: 14_000_001, max_level_idc: 31 },
    { width: 1282, height: 720, fps: 30, bitrate: 14_000_000, max_level_idc: 31 },
    { width: 640, height: 360, fps: 20, bitrate: 2_000_000, max_level_idc: 51 },
  ])("rejects out-of-bounds video quality $quality", (quality) => {
    const result = parseVscreenMirrorSession({ ...session, video_quality: quality }, scope, viewer());
    expect(result).toBeNull();
  });
  it("opts into ordered moves only with a valid capability and binds each sample to its lease", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ state: "controlling", control_id: "lease", ordered_moves: "true", ordered_scroll: 1 }))
      .mockResolvedValueOnce(Response.json({ state: "controlling", control_id: "lease", ordered_moves: true }))
      .mockResolvedValueOnce(Response.json({ clipboard: null }));
    vi.stubGlobal("fetch", fetch);
    const control = new ApiClient(scope.backendIdentity).vscreen(scope);
    const malformed = await control.getAgentDesktopControl();
    expect(malformed.orderedMoves).toBeUndefined();
    expect(malformed.orderedScroll).toBeUndefined();
    expect((await control.getAgentDesktopControl()).orderedMoves).toBe(true);
    const stream = "d873c084-9067-4cd8-91e8-56c1f917b151";
    await control.sendAgentDesktopControlInput("lease", {
      source: { kind: "physical", sourceId: "display:1" }, action: "move", x: 0.3, y: 0.4,
    }, undefined, undefined, { sequence: 7, stream });
    const init = fetch.mock.calls[2]?.[1];
    expect(new Headers(init?.headers).get("X-Mirror-Control-ID")).toBe("lease");
    expect(JSON.parse(String(init?.body))).toMatchObject({ move_order: { control_id: "lease", sequence: 7, stream } });
  });

  it("binds uploads to both the viewer and the lease, and refuses an unbound input", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ clipboard: null }));
    vi.stubGlobal("fetch", fetch);
    const control = new ApiClient(scope.backendIdentity).vscreen(scope);
    const source = { kind: "physical" as const, sourceId: "display:1" };
    await control.sendAgentDesktopControlInput("lease", {
      source,
      action: "upload",
      upload: { id: "upload", name: "fixture.txt", size: 1, offset: 0, data: "YQ==" },
    }, "viewer");
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("X-Mirror-Viewer")).toBe("viewer");
    expect(headers.get("X-Mirror-Control-ID")).toBe("lease");
    await expect(control.sendAgentDesktopControlInput("", { source, action: "press", key: "tab" }))
      .rejects.toThrow("Control lease unavailable");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("identifies the exact session lease or pending request on viewer release", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const control = new ApiClient(scope.backendIdentity).vscreen(scope).taskDesktopControl("viewer");
    await control.stop({ controlId: "lease/1" });
    await control.stop({ requestId: "pending/1" });
    expect(fetch.mock.calls.map(([url]) => String(url).split("/viewer/")[1])).toEqual([
      "control?expected_control_id=lease%2F1", "control?expected_request_id=pending%2F1",
    ]);
    for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ method: "DELETE", keepalive: true });
  });

  it("parses control approval and sends normalized pointer input", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        state: "approval_pending",
        request_id: "request-1",
        requester_id: "member-1",
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ clipboard: null })));
    vi.stubGlobal("fetch", fetch);
    const control = new ApiClient(scope.backendIdentity).vscreen(scope);

    const status = await control.getAgentDesktopControl();
    const controller = new AbortController();
    await control.sendAgentDesktopControlInput("lease", {
      source: { kind: "physical", sourceId: "display:1" },
      action: "click",
      x: 0.25,
      y: 0.75,
      button: "left",
    }, undefined, controller.signal);
    controller.abort();
    expect(fetch.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    const headers = new Headers(fetch.mock.calls[1]?.[1]?.headers);
    expect(headers.get("X-Mirror-Control-ID")).toBe("lease");
    expect(headers.has("X-Mirror-Viewer")).toBe(false);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).not.toHaveProperty("move_order");

    expect(status).toMatchObject({
      state: "approval_pending",
      requestId: "request-1",
      requesterId: "member-1",
    });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      source: { kind: "physical", source_id: "display:1" },
      action: "click",
      x: 0.25,
      y: 0.75,
    });
  });
});

describe("Legacy viewer scope", () => {
  it("keeps v1 request fields and explicit workspace routing without adding v2 selection", async () => {
    // Given
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(JSON.stringify(session)));
    vi.stubGlobal("fetch", fetch);
    // When
    const result = await new ApiClient(scope.backendIdentity)
      .vscreen(scope)
      .legacy.createSession({
        viewer_id: "viewer-1",
        offer: { type: "offer", sdp: "v=0" },
      });
    // Then
    expect(result.runtime_id).toBe(scope.runtimeId);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { "X-Workspace-ID": scope.workspaceId, "X-Workspace-Slug": "" },
      body: JSON.stringify({
        viewer_id: "viewer-1",
        offer: { type: "offer", sdp: "v=0" },
      }),
    });
  });
  it("rejects a foreign legacy viewer response when the account changes", async () => {
    // Given
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ...session, user_id: "other" })),
    );
    vi.stubGlobal("fetch", fetch);
    // When
    const result = await new ApiClient(scope.backendIdentity)
      .vscreen(scope)
      .legacy.getSession({ sessionId: "session-1", viewerId: "viewer-1" }, { waitForAnswer: true });
    // Then
    expect(result.id).toBe("");
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("wait_for_answer")).toBe("1");
  });
  it("invalidates captured v1 requests when the active account is replaced", async () => {
    // Given
    const api = new ApiClient(scope.backendIdentity);
    const previous = api.vscreen(scope).legacy;
    api.vscreen({ ...scope, accountId: "user-2" });
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    // When
    const result = previous.getSession({
      sessionId: "session-1",
      viewerId: "viewer-1",
    });
    // Then
    await expect(result).rejects.toMatchObject({ name: "VscreenScopeError" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
