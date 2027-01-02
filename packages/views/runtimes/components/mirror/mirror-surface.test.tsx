// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type { ChatExecutionScope } from "@multica/core/chat/execution-scope";
import type { RuntimeDevice, VscreenScope } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTestResources } from "../../../test/i18n";
import { useMirrorAgentComposer } from "./mirror-agent-overlay";
import { MirrorSurface, mirrorConnectionStage } from "./mirror-surface";

const scope: VscreenScope = {
  backendIdentity: "https://fixture.invalid",
  accountId: "owner",
  workspaceId: "workspace",
  runtimeId: "runtime",
};

const runtime: RuntimeDevice = {
  id: "runtime",
  workspace_id: "workspace",
  owner_id: "owner",
  visibility: "private",
  status: "online",
  daemon_id: "daemon",
  name: "Fixture runtime",
  runtime_mode: "local",
  provider: "fixture",
  launch_header: "",
  device_info: "",
  metadata: { capabilities: ["screen-mirror-window-v1"] },
  last_seen_at: null,
  created_at: "2026-09-19T00:00:00Z",
  updated_at: "2026-09-19T00:00:00Z",
};

const source = {
  resource: {
    backendIdentity: scope.backendIdentity,
    workspaceId: scope.workspaceId,
    runtimeId: scope.runtimeId,
    uid: 501,
  },
  source: { kind: "physical" as const, sourceId: "display:1" },
  nativeEpoch: "native",
  generation: "display",
  primary: true,
  name: "Display 1",
  width: 1600,
  height: 900,
  logicalWidth: 1600,
  logicalHeight: 900,
  scale: 1,
  x: 0,
  y: 0,
  geometryRevision: 1,
};

const sourceQuery = vi.fn(async () => ({ sources: [source] }));
const windowQuery = vi.fn(async () => ({ sources: [
  source,
  { ...source, name: "Editor", source: { kind: "window", sourceId: "window:editor" }, primary: false },
  { ...source, name: "Terminal", source: { kind: "window", sourceId: "window:terminal" }, primary: false },
]}));
const chatApi = vi.hoisted(() => ({
  getChatExecutionScope: vi.fn(async (): Promise<ChatExecutionScope> => ({ project_ids: [], squads: [], requires_project: false })),
  createChatSession: vi.fn(),
  sendChatMessage: vi.fn(),
  getPendingChatTask: vi.fn(),
  listChatMessages: vi.fn(),
  listTaskMessages: vi.fn(),
}));
vi.mock("@multica/core/api", () => ({
  api: chatApi,
  getApi: () => chatApi,
  vscreenErrorReason: () => null,
}));
vi.mock("@multica/core/workspace/queries", () => ({
  squadListOptions: () => ({ queryKey: ["squads"], queryFn: async () => [] }),
  agentListOptions: () => ({
    queryKey: ["agents"],
    queryFn: async () => [{ id: "agent", name: "Test agent", runtime_id: "runtime", owner_id: "owner" }],
  }),
}));
vi.mock("@multica/core/projects/queries", () => ({
  projectListOptions: () => ({ queryKey: ["projects"], queryFn: async () => [] }),
}));
vi.mock("@multica/core/permissions", () => ({
  useCurrentMember: () => ({ role: "owner" }),
}));
vi.mock("@multica/core/runtimes", () => ({
  VSCREEN_CAPABILITIES: { window: "screen-mirror-window-v1" },
  runtimeDisplayLabel: () => "Fixture runtime",
  vscreenSourcesOptions: (_scope: VscreenScope, _pickerOpen: boolean, windows?: boolean) => ({
    queryKey: windows ? ["windows"] : ["sources"],
    queryFn: windows ? windowQuery : sourceQuery,
  }),
  agentDesktopReadinessOptions: () => ({
    queryKey: ["agent-desktop"],
    queryFn: async () => ({
      platform: "macos",
      version: "1",
      permissions: {
        accessibility: "granted",
        screenRecording: "granted",
        automation: "not_required",
      },
      surfaceCount: 1,
      ready: true,
    }),
  }),
}));
const videoFixture = vi.hoisted(() => {
  const healthy = {
    decodedWidth: 1280,
    decodedHeight: 536,
    candidateType: "host",
    jitterMs: 7,
    framesPerSecond: 24,
    bitsPerSecond: 2_000_000,
    packetLossPercent: 0.5,
    roundTripTimeMs: 25,
  };
  return {
    healthy, stats: healthy, profile: vi.fn(), state: "streaming", retryHandoff: vi.fn(), maxLevelIdc: 40,
    pendingProfile: null as string | null, failedProfile: null as string | null,
    reason: null as string | null, stream: null as MediaStream | null,
  };
});
vi.mock("./use-mirror-quality-handoff", () => ({
  useMirrorQualityHandoff: (_scope: unknown, _binding: unknown, _retry: unknown, profile: string) => {
    videoFixture.profile(profile);
    return {
      stream: videoFixture.stream,
      state: videoFixture.state,
      sessionMs: 80,
      connectedMs: 195,
      firstFrameMs: 412,
      activeProfile: videoFixture.failedProfile || videoFixture.pendingProfile ? "smooth" : profile,
      pendingProfile: videoFixture.pendingProfile,
      failedProfile: videoFixture.failedProfile,
      retryHandoff: videoFixture.retryHandoff,
      layers: videoFixture.stream
        ? [{ slot: 0, stream: videoFixture.stream, visible: true, ready: videoFixture.state === "streaming", onFrame: vi.fn() }]
        : [],
      reason: videoFixture.reason,
      quality: {
        width: videoFixture.maxLevelIdc === 31 ? 1280 : 1600,
        height: videoFixture.maxLevelIdc === 31 ? 536 : 900,
        fps: 30,
        bitrate: 4_000_000,
        maxLevelIdc: videoFixture.maxLevelIdc,
      },
      metadata: null,
      statistics: videoFixture.stats,
      onFrame: vi.fn(),
      retryNow: vi.fn(),
      cancelAutoRetry: vi.fn(),
      retryAt: null,
      retryAttempt: 0,
    };
  },
}));
let platformOpenFloating:
  | ((scope: VscreenScope, title: string) => Promise<void>)
  | undefined;
vi.mock("./mirror-platform", () => ({
  useMirrorPlatform: () => ({ openFloating: platformOpenFloating }),
}));
const mirrorControl = vi.hoisted(() => ({
  status: { state: "view_only" } as Record<string, unknown>,
  pending: false,
  error: false,
  leaseSeconds: null as number | null,
  request: vi.fn(),
  approve: vi.fn(),
  deny: vi.fn(),
  send: vi.fn(),
  stop: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("./use-mirror-control", () => ({
  useMirrorControl: () => mirrorControl,
}));

function mountSurface(compact = false, device = runtime) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const element = (identity: VscreenScope) => (
    <I18nProvider locale="en" resources={getTestResources()}>
      <QueryClientProvider client={queryClient}>
        <MirrorSurface scope={identity} runtime={device} compact={compact} />
      </QueryClientProvider>
    </I18nProvider>
  );
  const { rerender } = render(element(scope));
  return { queryClient, update: (identity = scope) => rerender(element(identity)) };
}

function renderSurface(compact = false) {
  return mountSurface(compact).queryClient;
}

class PortraitResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [{ target, contentRect: { width: 374, height: 620 } } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

describe("MirrorSurface canvas-first viewing", () => {
  beforeEach(() => {
    sourceQuery.mockClear();
    windowQuery.mockClear();
    videoFixture.stats = videoFixture.healthy;
    videoFixture.state = "streaming";
    videoFixture.maxLevelIdc = 40;
    videoFixture.failedProfile = null;
    videoFixture.pendingProfile = null;
    videoFixture.retryHandoff.mockClear();
    videoFixture.reason = null;
    videoFixture.stream = null;
    videoFixture.profile.mockClear();
    mirrorControl.status = { state: "view_only" };
    for (const method of [
      mirrorControl.request,
      mirrorControl.approve,
      mirrorControl.deny,
      mirrorControl.send,
      mirrorControl.stop,
      mirrorControl.refetch,
    ]) method.mockClear();
  });
  it("keeps a selected project on squad changes and blocks incompatible instructions", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const squads = [{ id: "both", project_ids: ["p", "q"] }, { id: "other", project_ids: ["q"] }];
    client.setQueryData(["projects"], [{ id: "p" }, { id: "q" }]);
    client.setQueryData(["squads"], squads);
    chatApi.getChatExecutionScope.mockResolvedValueOnce({
      project_ids: ["p", "q"], requires_project: true, squads,
    });
    const { result, unmount } = renderHook(() => useMirrorAgentComposer({
      enabled: true, scope, binding: source, sourceLabel: "Display", runtimeLabel: "Runtime",
    }), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    await waitFor(() => expect(result.current.available.availableSquads).toHaveLength(2));
    act(() => result.current.pickSquad("both"));
    act(() => result.current.pickProject("p"));
    act(() => result.current.setInstruction("Use project p"));
    act(() => result.current.pickSquad("other"));
    expect(result.current.context).toMatchObject({ projectId: "p", blocked: true });
    expect(result.current.canSendInstruction).toBe(false);
    act(() => result.current.pickSquad("both"));
    expect(result.current.context).toMatchObject({ projectId: "p", blocked: false });
    expect(result.current.canSendInstruction).toBe(true);
    unmount();
    client.clear();
  });

  it("refreshes the current runtime catalog when the screen picker opens", async () => {
    renderSurface();
    const trigger = screen.getByRole("button", { name: "Screen source" });
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("Display 1")));
    expect(sourceQuery).toHaveBeenCalledTimes(1);
    fireEvent.click(trigger);
    expect(await screen.findByRole("option", { name: /Display 1/ })).toBeInTheDocument();
    await waitFor(() => expect(sourceQuery).toHaveBeenCalledTimes(2));
  });
  it("lists windows only on demand, searches them and never switches a lost window to a display", async () => {
    mirrorControl.status = { state: "controlling", controlId: "old-display" };
    const client = renderSurface();
    const trigger = screen.getByRole("button", { name: "Screen source" });
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("Display 1")));
    fireEvent.click(trigger);
    expect(windowQuery).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "View application windows" }));
    const search = await screen.findByRole("searchbox", { name: "Search displays and windows" });
    expect(screen.getByRole("option", { name: /Terminal/ })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "edit" } });
    expect(screen.queryByRole("option", { name: /Terminal/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /Editor/ }));
    expect(mirrorControl.stop).toHaveBeenCalledOnce();
    expect(trigger).toHaveAttribute("title", "App window · Editor");
    expect(screen.queryByRole("button", { name: "Request control" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "AI" })).not.toBeInTheDocument();
    client.setQueryData(["windows"], { sources: [source] });
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("no longer available")));
  });

  it("shows the requested quality and active resolution during a failed switch and its retry", async () => {
    videoFixture.stream = {} as MediaStream;
    const { update } = mountSurface();
    await screen.findByText(/1280 × 536 · 24 FPS/);
    const picker = screen.getByRole("combobox", { name: "Quality" });
    videoFixture.failedProfile = "text";
    fireEvent.change(picker, { target: { value: "text" } });
    expect(picker).toHaveValue("text");
    expect(await screen.findByText("Couldn’t switch to HD text · 1280 × 536")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry switch" }));
    expect(videoFixture.retryHandoff).toHaveBeenCalledOnce();
    videoFixture.failedProfile = null;
    videoFixture.pendingProfile = "text";
    update();
    expect(screen.getByText("Switching to HD text… · 1280 × 536")).toBeInTheDocument();
    videoFixture.pendingProfile = null;
    update();
    expect(await screen.findByText("HD text unavailable · 1280 × 536")).toBeInTheDocument();
    fireEvent.change(picker, { target: { value: "auto" } });
  });

  it("reports a negotiated 720p limit on an explicit clear request without calling a small source degraded", async () => {
    videoFixture.maxLevelIdc = 31;
    const client = renderSurface();
    await screen.findByText(/1280 × 536 · 24 FPS/);
    const picker = screen.getByRole("combobox", { name: "Quality" });
    fireEvent.change(picker, { target: { value: "clear" } });
    expect(await screen.findByText("Clear unavailable · 1280 × 536")).toBeInTheDocument();
    client.setQueryData(["sources"], { sources: [{ ...source, width: 1280, height: 536 }] });
    await waitFor(() => expect(screen.queryByText("Clear unavailable · 1280 × 536")).not.toBeInTheDocument());
    fireEvent.change(picker, { target: { value: "auto" } });
  });

  it.each([
    { ...runtime, owner_id: "another-owner", visibility: "public" as const },
    { ...runtime, metadata: { capabilities: ["screen-mirror-video-v2"] } },
    { ...runtime, id: "different-runtime" },
    { ...runtime, workspace_id: "different-workspace" },
  ])("keeps window enumeration off for non-owners, older daemons and other runtimes", async (device) => {
    mountSurface(false, device);
    const trigger = screen.getByRole("button", { name: "Screen source" });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    await screen.findByRole("option", { name: /Display 1/ });
    expect(screen.queryByRole("button", { name: "View application windows" })).not.toBeInTheDocument();
    expect(windowQuery).not.toHaveBeenCalled();
  });

  it("does not carry a request for window titles to a different backend", async () => {
    const { update } = mountSurface();
    const trigger = screen.getByRole("button", { name: "Screen source" });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("button", { name: "View application windows" }));
    await screen.findByRole("option", { name: /Editor/ });
    update({ ...scope, backendIdentity: "https://other.invalid" });
    expect(screen.queryByRole("option", { name: /Editor/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View application windows" })).toBeInTheDocument();
  });

  it("follows a renewed display identity but refuses a different primary display or desktop user", async () => {
    const client = renderSurface();
    const trigger = screen.getByRole("button", { name: "Screen source" });
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("Display 1")));
    const renewed = { ...source, generation: "next", nativeEpoch: "restarted", geometryRevision: 2, name: "HiDPI" };
    client.setQueryData(["sources"], { sources: [renewed] });
    await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("HiDPI")));
    for (const replacement of [
      { ...renewed, source: { ...source.source, sourceId: "display:other" } },
      { ...renewed, resource: { ...source.resource, uid: 502 } },
    ]) {
      client.setQueryData(["sources"], { sources: [replacement] });
      await waitFor(() => expect(trigger).toHaveAttribute("title", expect.stringContaining("no longer available")));
    }
  });

  it("shows the received dimensions separately from the negotiated target and proxy decision", async () => {
    renderSurface();
    await screen.findByText(/1280 × 536 · 24 FPS/);
    fireEvent.click(screen.getByRole("button", { name: "Mirror inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
    expect(screen.getByText("1280 × 536")).toBeInTheDocument();
    for (const value of ["80 ms", "195 ms", "412 ms"]) {
      expect(screen.getByText(value)).toBeInTheDocument();
    }
    expect(screen.getByText("1600 × 900 · 30 FPS · 4.0 Mbps")).toBeInTheDocument();
    expect(screen.getByText("Direct WebRTC")).toBeInTheDocument();
    expect(screen.getByText("System routing is unverified.")).toBeInTheDocument();
  });
  it("refreshes once when the active peer reports that its screen disappeared", async () => {
    const queryClient = new QueryClient();
    const surface = () => (
      <I18nProvider locale="en" resources={getTestResources()}>
        <QueryClientProvider client={queryClient}>
          <MirrorSurface scope={scope} runtime={runtime} />
        </QueryClientProvider>
      </I18nProvider>
    );
    const view = render(surface());
    await screen.findByText("1280 × 536 · 24 FPS · 2.0 Mbps · 25 ms RTT · 0.5% loss");
    expect(sourceQuery).toHaveBeenCalledTimes(1);
    videoFixture.reason = "source_gone";
    view.rerender(surface());
    await waitFor(() => expect(sourceQuery).toHaveBeenCalledTimes(2));
    view.rerender(surface());
    expect(sourceQuery).toHaveBeenCalledTimes(2);
  });
  it("only reaches the streaming stage after frames are decoded", () => {
    const base = {
      readable: true,
      online: true,
      sourcesPending: false,
      hasSource: true,
      reason: null,
    } as const;
    expect(mirrorConnectionStage({ ...base, videoState: "closed" })).toBe(2);
    expect(mirrorConnectionStage({ ...base, videoState: "failed" })).toBe(2);
    expect(mirrorConnectionStage({ ...base, videoState: "failed", reason: "viewer_revoked" })).toBe(0);
    expect(mirrorConnectionStage({ ...base, videoState: "negotiating" })).toBe(3);
    expect(mirrorConnectionStage({ ...base, videoState: "decoding" })).toBe(4);
    expect(mirrorConnectionStage({ ...base, videoState: "streaming" })).toBe(5);
  });
  it("keeps the existing video profile through isolated loss and a quiet screen", async () => {
    const queryClient = new QueryClient();
    const surface = () => (
      <I18nProvider locale="en" resources={getTestResources()}>
        <QueryClientProvider client={queryClient}>
          <MirrorSurface scope={scope} runtime={runtime} />
        </QueryClientProvider>
      </I18nProvider>
    );
    const view = render(surface());
    await screen.findByText("1280 × 536 · 24 FPS · 2.0 Mbps · 25 ms RTT · 0.5% loss");
    const observe = (framesPerSecond: number, packetLossPercent: number) => {
      videoFixture.stats = { ...videoFixture.healthy, framesPerSecond, packetLossPercent };
      view.rerender(surface());
    };
    observe(20, 10);
    view.rerender(surface());
    observe(0, 0);
    observe(0, 0);
    observe(0, 0);
    expect(videoFixture.profile).not.toHaveBeenCalledWith("saver");
    observe(20, 10);
    observe(20, 10);
    expect(videoFixture.profile).not.toHaveBeenCalledWith("saver");
    observe(20, 10);
    expect(videoFixture.profile).toHaveBeenLastCalledWith("saver");
  });
  it.each(["decoding", "failed"])("prevents requesting control while the selected screen is %s", async (state) => {
    videoFixture.state = state;
    videoFixture.reason = state === "failed" ? "viewer_revoked" : null;
    renderSurface();
    await waitFor(() => expect(screen.getByRole("button", { name: "Screen source" })).toHaveAttribute("title", expect.stringContaining("Display 1")));
    fireEvent.click(screen.getByRole("button", { name: "Mirror inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: "Control" }));
    for (const button of screen.getAllByRole("button", { name: "Request control" })) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(mirrorControl.request).not.toHaveBeenCalled();
  });

  it("still lets a controller release an existing lease after losing video", async () => {
    videoFixture.state = "failed";
    videoFixture.reason = "viewer_revoked";
    mirrorControl.status = { state: "controlling", controlId: "observed" };
    renderSurface();
    fireEvent.click(screen.getByRole("button", { name: "Mirror inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: "Control" }));
    fireEvent.click(screen.getByRole("button", { name: "Emergency stop" }));
    expect(mirrorControl.stop).toHaveBeenCalledOnce();
    expect(mirrorControl.request).not.toHaveBeenCalled();
  });

  it("shows measured receive statistics and starts an explicit control request", async () => {
    renderSurface();
    expect(
      await screen.findByText(
        "1280 × 536 · 24 FPS · 2.0 Mbps · 25 ms RTT · 0.5% loss",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Mirror inspector" }),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Control" }));
    const requestButtons = screen.getAllByRole("button", { name: "Request control" });
    expect(requestButtons.length).toBeGreaterThan(0);
    fireEvent.click(requestButtons[0]!);
    expect(mirrorControl.request).toHaveBeenCalledOnce();
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("uses fullscreen input and keeps AI run history across viewing modes", async () => {
    const originalRequestFullscreen = HTMLElement.prototype.requestFullscreen;
    const originalExitFullscreen = Object.getOwnPropertyDescriptor(
      document,
      "exitFullscreen",
    );
    const originalFullscreenElement = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenElement",
    );
    let fullscreenElement: Element | null = null;
    const requestFullscreen = vi.fn(async () => {
      fullscreenElement = screen.getByRole("region", { name: "Runtime screen" });
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    const exitFullscreen = vi.fn(async () => {
      fullscreenElement = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
      configurable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreenElement,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });
    platformOpenFloating = vi.fn(async () => undefined);
    try {
      const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      videoFixture.stream = {} as MediaStream;
      mirrorControl.status = { state: "controlling" };
      chatApi.createChatSession.mockResolvedValue({ id: "session", workspace_id: scope.workspaceId, agent_id: "agent" });
      chatApi.sendChatMessage.mockResolvedValue({ task_id: taskId });
      chatApi.getPendingChatTask.mockResolvedValue({ task_id: taskId, status: "running" });
      chatApi.listChatMessages.mockResolvedValue([]);
      chatApi.listTaskMessages.mockResolvedValue([
        { task_id: taskId, type: "tool_use", seq: 1, tool: "desktop_click" },
      ]);
      renderSurface();
      await act(async () =>
        fireEvent.click(
          screen.getByRole("button", { name: "Open presentation view" }),
        ),
      );
      expect(platformOpenFloating).toHaveBeenCalledWith(scope, "Fixture runtime");
      const video = await screen.findByLabelText("Live screen from Fixture runtime");
      const instruction = screen.getByRole("textbox", { name: "Instruction" });
      fireEvent.keyDown(video, { key: "a" });
      expect(mirrorControl.send).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Enter full screen" }));
      expect(requestFullscreen).toHaveBeenCalledOnce();
      expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
      fireEvent.keyDown(video, { key: "a" });
      expect(mirrorControl.send).toHaveBeenCalledExactlyOnceWith({
        source: source.source, action: "press", key: "a",
      });

      expect(screen.getByRole("textbox", { name: "Instruction" })).toBe(instruction);
      fireEvent.change(instruction, { target: { value: "Open the settings" } });
      const surface = screen.getByRole("region", { name: "Runtime screen" });
      const inspectorToggle = within(surface).getByRole("button", { name: "Mirror inspector" });
      fireEvent.click(inspectorToggle);
      const sidebar = screen.getByRole("complementary", { name: "Mirror inspector" });
      const sidebarInstruction = within(sidebar).getByRole("textbox", { name: "Instruction" });
      expect(screen.getByRole("textbox", { name: "Instruction" })).toBe(sidebarInstruction);
      expect(sidebarInstruction).toHaveValue("Open the settings");
      fireEvent.click(within(surface).getByRole("button", { name: "Screen source" }));
      expect(await within(surface).findByRole("option", { name: /Display 1/ })).toBeInTheDocument();
      fireEvent.keyDown(within(surface).getByRole("option", { name: /Display 1/ }), { key: "Escape" });
      expect(within(sidebar).getByRole("tab", { name: "AI", selected: true })).toBeInTheDocument();
      fireEvent.keyDown(sidebarInstruction, { key: "b" });
      expect(mirrorControl.send).toHaveBeenCalledOnce();
      fireEvent.keyDown(sidebarInstruction, { key: "Enter", isComposing: true });
      expect(chatApi.sendChatMessage).not.toHaveBeenCalled();
      fireEvent.keyDown(sidebarInstruction, { key: "Enter" });
      const sidebarLog = await within(sidebar).findByRole("log");
      expect(await within(sidebarLog).findByText("desktop_click")).toBeInTheDocument();

      fireEvent.change(sidebarInstruction, { target: { value: "Next instruction" } });
      fireEvent.click(inspectorToggle);
      expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Instruction" })).toHaveValue("Next instruction");
      expect(await within(screen.getByRole("log")).findByText("desktop_click")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "AI" }));
      expect(screen.queryByRole("log")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "AI" }));
      expect(within(screen.getByRole("log")).getByText("desktop_click")).toBeInTheDocument();
      expect(chatApi.createChatSession).toHaveBeenCalledWith(
        expect.objectContaining({ agent_id: "agent" }),
        { workspaceId: scope.workspaceId },
      );
      expect(chatApi.sendChatMessage).toHaveBeenCalledWith(
        "session", "Open the settings", undefined, {
          workspace: { workspaceId: scope.workspaceId },
          expectedContext: { agent_id: "agent", runtime_id: "runtime", project_id: null, squad_id: null },
        }, undefined, source,
      );

      fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
      expect(exitFullscreen).toHaveBeenCalledOnce();
      expect(await screen.findByText("desktop_click")).toBeInTheDocument();
    } finally {
      Object.defineProperty(
        HTMLElement.prototype,
        "requestFullscreen",
        originalRequestFullscreen
          ? { configurable: true, value: originalRequestFullscreen }
          : { configurable: true, value: undefined },
      );
      if (originalExitFullscreen)
        Object.defineProperty(
          document,
          "exitFullscreen",
          originalExitFullscreen,
        );
      if (originalFullscreenElement)
        Object.defineProperty(
          document,
          "fullscreenElement",
          originalFullscreenElement,
        );
    }
  });

  it("opens live input from the keyboard button and commits IME text without forwarding candidates", async () => {
    videoFixture.stream = {} as MediaStream;
    mirrorControl.status = { state: "controlling" };
    mirrorControl.send.mockResolvedValue({ clipboard: null });
    renderSurface();
    await screen.findByLabelText("Live screen from Fixture runtime");
    fireEvent.click(screen.getByRole("button", {name: "Keyboard"}));
    const field = screen.getByRole("textbox", { name: "Input method" });
    expect(field).toHaveClass("opacity-0");
    expect(document.activeElement).toBe(field);
    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: "shuru" }, isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(mirrorControl.send).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field, { data: "输入" });
    fireEvent.input(field, { target: { value: "输入" } });
    expect(mirrorControl.send).toHaveBeenCalledExactlyOnceWith({ source: source.source, action: "text", text: "输入" });
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(mirrorControl.send).toHaveBeenLastCalledWith({source:source.source,action:"press",key:"delete"});
  });

  it("sends an explicit computer keyboard shortcut from the desktop panel", async () => {
    videoFixture.stream = {} as MediaStream;
    mirrorControl.status = { state: "controlling" };
    renderSurface();
    await screen.findByLabelText("Live screen from Fixture runtime");
    fireEvent.click(await screen.findByRole("button", { name: "Keyboard" }));
    fireEvent.click(screen.getByRole("button", { name: "Computer keyboard" }));
    fireEvent.click(screen.getByRole("button", { name: "Combo" }));
    fireEvent.click(screen.getByRole("button", { name: "⌘" }));
    fireEvent.click(screen.getByRole("button", { name: "C" }));
    expect(mirrorControl.send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "⌘ C" }));
    expect(mirrorControl.send).toHaveBeenCalledExactlyOnceWith({ source: source.source, action: "press", key: "cmd+c" });
  });

  describe("control handoff", () => {
    const clipboard = { readText: vi.fn<() => Promise<string>>(), writeText: vi.fn<(value: string) => Promise<void>>() };
    let descriptor: PropertyDescriptor | undefined;
    beforeEach(() => {
      mirrorControl.status = { state: "controlling", controlId: "first" };
      mirrorControl.send.mockReset();
      clipboard.readText.mockReset();
      clipboard.writeText.mockReset().mockResolvedValue(undefined);
      descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    });
    afterEach(() => {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else Reflect.deleteProperty(navigator, "clipboard");
      vi.useRealTimers();
    });
    async function openInspector() {
      const mounted = mountSurface(false, { ...runtime, visibility: "public" });
      fireEvent.click(screen.getByRole("button", { name: "Mirror inspector" }));
      fireEvent.click(screen.getByRole("tab", { name: "Control" }));
      const pull = screen.getByRole("button", { name: "Remote → browser" });
      const push = screen.getByRole("button", { name: "Browser → remote" });
      await waitFor(() => expect(pull).toBeEnabled());
      return { ...mounted, pull, push };
    }

    it.each(["lease", "display user", "account", "revocation"])("clears the clipboard preview and status on %s change", async (change) => {
      const { queryClient, update, pull } = await openInspector();
      mirrorControl.send.mockResolvedValueOnce({ clipboard: "Synthetic clipboard" });
      fireEvent.click(pull);
      expect(await screen.findByText("Clipboard updated.")).toBeInTheDocument();
      expect(screen.getByText("Synthetic clipboard")).toBeInTheDocument();
      expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith("Synthetic clipboard");
      if (change === "display user") {
        queryClient.setQueryData(["sources"], { sources: [{ ...source, resource: { ...source.resource, uid: 502 } }] });
      } else if (change === "account") {
        update({ ...scope, accountId: "other" });
      } else {
        mirrorControl.status = change === "lease" ? { state: "controlling", controlId: "next" } : { state: "ended" };
        update();
      }
      await waitFor(() => expect(screen.queryByText("Synthetic clipboard")).not.toBeInTheDocument());
      expect(screen.queryByText("Clipboard updated.")).not.toBeInTheDocument();
      expect(clipboard.writeText).toHaveBeenCalledOnce();
    });

    it.each(["browser read", "remote read", "browser write"])("ignores a late %s after the lease changes", async (step) => {
      const { update, pull, push } = await openInspector();
      const read = Promise.withResolvers<string>();
      const remote = Promise.withResolvers<{ clipboard: string }>();
      const write = Promise.withResolvers<void>();
      if (step === "browser read") {
        clipboard.readText.mockReturnValueOnce(read.promise);
        fireEvent.click(push);
        expect(clipboard.readText).toHaveBeenCalledOnce();
      } else {
        clipboard.writeText.mockReturnValueOnce(write.promise);
        mirrorControl.send.mockReturnValueOnce(remote.promise);
        fireEvent.click(pull);
        expect(mirrorControl.send).toHaveBeenCalledExactlyOnceWith({ source: source.source, action: "clipboard_get" });
        if (step === "browser write") {
          await act(async () => { remote.resolve({ clipboard: "Synthetic clipboard" }); });
          expect(clipboard.writeText).toHaveBeenCalledOnce();
        }
      }
      mirrorControl.status = { state: "controlling", controlId: "next" };
      update();
      await act(async () => {
        read.resolve("Synthetic clipboard");
        remote.resolve({ clipboard: "Synthetic clipboard" });
        write.resolve();
      });
      if (step === "browser read") expect(mirrorControl.send).not.toHaveBeenCalled();
      if (step !== "browser write") expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(screen.queryByText("Synthetic clipboard")).not.toBeInTheDocument();
      expect(screen.queryByText("Clipboard updated.")).not.toBeInTheDocument();
      expect(screen.queryByText("Couldn't access the clipboard.")).not.toBeInTheDocument();
      expect(pull).toBeEnabled();
      expect(push).toBeEnabled();
    });

    it("accumulates fine wheel samples only on one target and reverses without old travel", async () => {
      videoFixture.stream = {} as MediaStream;
      mountSurface(true);
      const video = await screen.findByLabelText("Live screen from Fixture runtime");
      Object.defineProperties(video, {
        videoWidth: { configurable: true, value: 800 }, videoHeight: { configurable: true, value: 400 },
        clientWidth: { configurable: true, value: 800 }, clientHeight: { configurable: true, value: 400 },
        getBoundingClientRect: { configurable: true, value: () => ({ left: 0, top: 0, width: 800, height: 400 }) },
      });
      const wheel = (deltaY: number, clientX = 400) => fireEvent.wheel(video, { clientX, clientY: 200, deltaY });
      wheel(28, 200);
      wheel(15);
      expect(mirrorControl.send).not.toHaveBeenCalled();
      wheel(25);
      wheel(32);
      wheel(-12);
      wheel(-28);
      expect(mirrorControl.send.mock.calls.map(([input]) => input)).toEqual([
        { source: source.source, action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -1 },
        { source: source.source, action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: 1 },
      ]);
    });

    it("never finishes the preceding lease's press or wheel gesture on a replacement lease", async () => {
      videoFixture.stream = {} as MediaStream;
      const { update } = mountSurface(true);
      const label = "Live screen from Fixture runtime";
      await screen.findByLabelText(label);
      const currentVideo = () => {
        const video = screen.getByLabelText(label);
        Object.defineProperties(video, {
          videoWidth: { configurable: true, value: 800 }, videoHeight: { configurable: true, value: 400 },
          clientWidth: { configurable: true, value: 800 }, clientHeight: { configurable: true, value: 400 },
          getBoundingClientRect: { configurable: true, value: () => ({ left: 0, top: 0, width: 800, height: 400 }) },
          setPointerCapture: { configurable: true, value: vi.fn() },
        });
        return video;
      };
      const pointer = { pointerType: "touch", pointerId: 7, clientX: 400, clientY: 200 };
      const first = currentVideo();
      vi.useFakeTimers();
      fireEvent.wheel(first, { ...pointer, deltaY: 25 });
      fireEvent.pointerDown(first, pointer);
      expect(first.setPointerCapture).toHaveBeenCalledWith(7);
      mirrorControl.status = { state: "controlling", controlId: "next" };
      update();
      act(() => vi.advanceTimersByTime(450));
      const next = currentVideo();
      fireEvent.pointerUp(next, pointer);
      fireEvent.wheel(next, { ...pointer, deltaY: 25 });
      expect(mirrorControl.send).not.toHaveBeenCalled();
      fireEvent.pointerDown(next, pointer);
      fireEvent.pointerUp(next, pointer);
      expect(mirrorControl.send).toHaveBeenCalledExactlyOnceWith({
        source: source.source, action: "click", x: 0.5, y: 0.5, button: "left",
      });
    });
  });

  it("releases human control when Escape is pressed", async () => {
    mirrorControl.status = {
      state: "controlling",
      controlId: "control-1",
      controllerId: "owner",
      leaseExpiresAt: null,
      leaseMaxExpiresAt: null,
    };
    renderSurface();
    await waitFor(() => expect(screen.getByText("You are controlling")).toBeInTheDocument());
    await screen.findByRole("button", { name: "Stop control" });
    await waitFor(() => {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(mirrorControl.stop).toHaveBeenCalledOnce();
    });
  });

  it("lets a runtime owner force-end another controller's lease", async () => {
    mirrorControl.status = {
      state: "other_controller",
      controlId: "control-2",
      controllerId: "Alex",
      leaseExpiresAt: null,
      leaseMaxExpiresAt: null,
    };
    renderSurface();
    expect(await screen.findByText("Alex is controlling Display 1")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Mirror inspector" }),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Control" }));
    const takeBackButtons = screen.getAllByRole("button", {
      name: "Take back control",
    });
    expect(takeBackButtons.length).toBeGreaterThan(0);
    fireEvent.click(takeBackButtons.at(-1)!);
    expect(mirrorControl.stop).toHaveBeenCalledOnce();
  });

  it("keeps refresh in compact mode and omits floating-window actions", async () => {
    const queryClient = renderSurface(true);
    await screen.findAllByRole("button", { name: "Reconnect" });
    expect(
      screen.queryByRole("button", { name: "Open presentation view" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Screen source" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Reconnect" })[0]!);
    expect(queryClient.getQueryState(["sources"])?.fetchStatus).not.toBe(
      "idle",
    );
  });

  it("paints a local trackpad marker before a delayed control request finishes", async () => {
    vi.stubGlobal("ResizeObserver", PortraitResizeObserver);
    try {
      videoFixture.stream = {} as MediaStream;
      mirrorControl.status = { state: "controlling" };
      mirrorControl.send.mockReturnValueOnce(new Promise(() => {}));
      renderSurface();
      await screen.findByLabelText("Live screen from Fixture runtime");
      const pad = screen.getByRole("group", { name: "Trackpad" });
      const marker = document.querySelector<HTMLSpanElement>("span[aria-hidden=true][hidden]");
      expect(marker).toBeInTheDocument();
      vi.useFakeTimers();
      const touch = { pointerId: 1, pointerType: "touch", clientX: 90, clientY: 100 };
      fireEvent.pointerDown(pad, touch);
      fireEvent.pointerMove(pad, { ...touch, clientX: 120 });
      expect(marker?.hidden).toBe(false);
      expect(marker?.style.transform).toBe("translate3d(211px, 304px, 0)");
      fireEvent.pointerUp(pad, { ...touch, clientX: 120 });
      expect(mirrorControl.send).toHaveBeenCalledOnce();
      act(() => vi.advanceTimersByTime(500));
      expect(marker?.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("moves overlays off the canvas on narrow deck viewports and reserves chat launcher clearance", async () => {
    vi.stubGlobal("ResizeObserver", PortraitResizeObserver);
    try {
      videoFixture.stream = {} as MediaStream;
      mirrorControl.status = { state: "controlling" };
      renderSurface();
      const video = await screen.findByLabelText("Live screen from Fixture runtime");
      expect(screen.queryByRole("textbox", { name: "Instruction" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Fit" })).not.toBeInTheDocument();
      expect(screen.queryByText("Live · View only")).not.toBeInTheDocument();
      expect(screen.getByText("You are controlling")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Stop control" })).toBeInTheDocument();
      const rotateHint = screen.getByText("Rotate your device for a larger canvas");
      expect(rotateHint.parentElement).toHaveClass("max-md:pe-chat-launcher");
      expect(video.closest("[data-fullscreen]")?.contains(rotateHint)).toBe(true);
      expect(rotateHint.closest(".bg-black")).toBeNull();
      expect(screen.queryByRole("button", { name: "Dismiss gesture hint" })).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Streaming · You are controlling");

      fireEvent.click(screen.getByRole("button", { name: "AI" }));
      const sidebar = screen.getByRole("complementary", { name: "Mirror inspector" });
      expect(within(sidebar).getByRole("tab", { name: "AI", selected: true })).toBeInTheDocument();
      expect(within(sidebar).getByRole("textbox", { name: "Instruction" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "AI" }));
      expect(screen.queryByRole("complementary", { name: "Mirror inspector" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Mirror inspector" }));
      fireEvent.click(screen.getByRole("tab", { name: "Display" }));
      expect(screen.getByRole("button", { name: "Fit" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
