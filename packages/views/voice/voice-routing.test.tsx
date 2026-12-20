import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_VOICE_SETTINGS,
  useVoiceRouting,
  useVoiceSettingsStore,
  voicePreferenceKey,
} from "@multica/core/voice";
import { renderWithI18n } from "../test/i18n";
import { MeetingRecorder } from "../chat/components/meeting-recorder";
import { VoicePrioritySettings } from "../settings/components/voice-priority-settings";
import { ChatVoiceDestination, useVoiceRoute, VoiceWorkspaceProvider } from "./voice-routing";

const fixture = vi.hoisted(() => ({
  workspace: "ws",
  account: "user",
  list: vi.fn(),
  probe: vi.fn(),
  upload: vi.fn(),
  desktop: false,
  models: null as unknown,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => fixture.workspace }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: { id: fixture.account } }), {
    getState: () => ({ user: { id: fixture.account } }),
  }),
}));
vi.mock("@multica/core/platform", () => ({
  getCurrentWsId: () => fixture.workspace,
  defaultStorage: { getItem: (key: string) => localStorage.getItem(key) },
}));
vi.mock("../platform/local-voice", () => ({ localVoiceAPI: () => (fixture.desktop ? {} : undefined) }));
vi.mock("@multica/core/meetings/mutations", () => ({
  useCreateMeeting: () => ({}),
  useAppendMeetingSegment: () => ({}),
  useFinishMeeting: () => ({}),
  useCancelMeeting: () => ({}),
}));
vi.mock("@multica/core/api", () => ({
  api: { getRuntimeVoiceStatus: fixture.probe, transcribeRuntimeVoice: fixture.upload },
}));
vi.mock("@multica/core/runtimes", () => ({
  runtimeListOptions: (ws: string) => ({ queryKey: ["runtimes", ws], queryFn: fixture.list }),
  runtimeDisplayLabel: (host: { name: string }) => host.name,
}));
vi.mock("./engine", () => ({ useVoiceModels: () => fixture.models }));
vi.mock("../settings/components/settings-layout", () => ({
  SettingsSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  SettingsCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const key = voicePreferenceKey("user", "ws");
const host = (id: string, name: string, workspace_id = "ws") => ({
  id,
  name,
  workspace_id,
  daemon_id: "daemon-" + id,
  status: "online",
  metadata: { capabilities: ["voice-status-v1", "voice-transcription-v1", "voice-locale-v1"] },
});
let route: ReturnType<typeof useVoiceRoute>;
function Probe() {
  route = useVoiceRoute();
  return <output>{route?.label}</output>;
}
function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWithI18n(
    <QueryClientProvider client={client}>
      <VoiceWorkspaceProvider>
        <VoicePrioritySettings />
        <ChatVoiceDestination agentId="agent-id" agentRuntimeId="a" sessionId="chat">
          <Probe />
        </ChatVoiceDestination>
      </VoiceWorkspaceProvider>
    </QueryClientProvider>,
    { locale: "en" },
  );
  return client;
}

beforeEach(() => {
  fixture.account = "user";
  fixture.desktop = false;
  fixture.models = null;
  localStorage.removeItem("meeting-default-runtime:" + key);
  fixture.workspace = "ws";
  fixture.list
    .mockReset()
    .mockResolvedValue([host("a", "First"), host("b", "Second"), host("foreign", "Foreign", "another")]);
  fixture.probe.mockReset().mockResolvedValue({ phase: "ready" });
  fixture.upload.mockReset().mockResolvedValue("text");
  useVoiceSettingsStore.getState().update({ ...DEFAULT_VOICE_SETTINGS, enabled: true });
  useVoiceRouting.setState({ order: {} });
});
afterEach(() => {
  cleanup();
  route = null;
});

it("uses the agent initially and lets the user change priority without uploading any audio", async () => {
  render();
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("First"));
  expect(screen.queryByText("Foreign")).toBeNull();
  const select = screen.getByRole("combobox", { name: "Add a transcription device" });
  fireEvent.change(select, { target: { value: "b" } });
  await screen.findByRole("button", { name: "Move Second up" });
  fireEvent.click(screen.getByRole("button", { name: "Move Second up" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Second"));
  expect(useVoiceRouting.getState().order[key]).toEqual(["b", "agent"]);
  expect(fixture.upload).not.toHaveBeenCalled();
  expect(fixture.probe.mock.calls.every(([, id]) => id !== "foreign")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Remove Second" }));
  expect(useVoiceRouting.getState().order[key]).toEqual(["agent"]);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("First"));
});

it("keeps a manual target pinned even when a different host becomes ready", async () => {
  const client = render();
  await waitFor(() => expect(route?.destination).toMatchObject({ runtimeId: "a" }));
  const selector = screen
    .getAllByRole("combobox")
    .find((node) => node.getAttribute("aria-label") !== "Add a transcription device")!;
  fireEvent.change(selector, { target: { value: "b" } });
  await waitFor(() => expect(route?.destination).toMatchObject({ runtimeId: "b", followAgent: false }));
  const pinned = route?.remote;
  client.setQueryData(["runtimes", "ws"], [host("a", "First"), { ...host("b", "Second"), status: "offline" }]);
  await waitFor(() => expect(route?.destination).toMatchObject({ kind: "unavailable", reason: "offline" }));
  fixture.upload.mockRejectedValueOnce(new Error("timeout"));
  await expect(pinned!.transcribe(new Blob(["audio"]), new AbortController().signal)).rejects.toThrow("timeout");
  expect(fixture.upload.mock.calls.map(([id]) => id)).toEqual(["b"]);
});

it("stops an old account from sending or receiving a late result", async () => {
  render();
  await waitFor(() => expect(route?.destination).toMatchObject({ runtimeId: "a" }));
  const pinned = route!.remote!;
  let resolve!: (value: string) => void;
  fixture.upload.mockReturnValueOnce(
    new Promise<string>((done) => {
      resolve = done;
    }),
  );
  const signal = new AbortController().signal;
  const pending = pinned.transcribe(new Blob(["clip"]), signal);
  fixture.account = "other";
  resolve("late transcript");
  await expect(pending).rejects.toThrow("voice_scope_changed");
  await expect(pinned.transcribe(new Blob(["other"]), signal)).rejects.toThrow("voice_scope_changed");
  expect(fixture.upload).toHaveBeenCalledTimes(1);
});

function mountChat() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWithI18n(
    <QueryClientProvider client={client}>
      <VoiceWorkspaceProvider>
        <ChatVoiceDestination agentId="agent-id" agentRuntimeId="a" sessionId="chat">
          <Probe />
          <MeetingRecorder workspaceId="ws" agentId="agent-id" chatSessionId="chat" disabled={false} />
        </ChatVoiceDestination>
      </VoiceWorkspaceProvider>
    </QueryClientProvider>,
    { locale: "en" },
  );
  return client;
}

it("waits for local discovery even if a lower-priority runtime already answered", async () => {
  fixture.desktop = true;
  useVoiceRouting.setState({ order: { [key]: ["device", "agent"] } });
  const client = mountChat();
  await waitFor(() =>
    expect(client.getQueryData(["voice-status", "ws", "user", "a", "daemon-a"])).toMatchObject({ phase: "ready" }),
  );
  expect(route?.destination).toMatchObject({ kind: "unavailable", reason: "pending" });
  expect(screen.getByRole("button", { name: /meeting/i })).toBeDisabled();
});

it("does not silently fall back to local while the remote inventory loads", async () => {
  fixture.desktop = true;
  fixture.models = { engineAvailable: true, models: [{ id: "model", status: "ready", languages: ["en", "zh"] }] };
  fixture.list.mockImplementation(() => new Promise(() => {}));
  useVoiceRouting.setState({ order: { [key]: ["agent", "device"] } });
  mountChat();
  expect(route?.destination).toMatchObject({ kind: "unavailable", reason: "pending" });
});

it.each([
  ["", "First", "a"],
  ["b", "Second", "b"],
])("honors the meeting preference %s while dictation is disabled", async (saved, label, hostId) => {
  useVoiceSettingsStore.getState().update({ ...DEFAULT_VOICE_SETTINGS, enabled: false });
  localStorage.setItem("meeting-default-runtime:" + key, saved);
  mountChat();
  const button = screen.getByRole("button", { name: /meeting/i });
  await waitFor(() => expect(button).toBeEnabled());
  expect(button.getAttribute("title")).toContain(label);
  expect(fixture.probe.mock.calls.map((call) => call[1])).toEqual([hostId]);
  expect(fixture.upload).not.toHaveBeenCalled();
});

it("offers a one-meeting override without modifying the saved destination", async () => {
  useVoiceSettingsStore.getState().update({ ...DEFAULT_VOICE_SETTINGS, enabled: false });
  localStorage.setItem("meeting-default-runtime:" + key, "b");
  mountChat();
  const button = screen.getByRole("button", { name: /meeting/i });
  await waitFor(() => expect(button.getAttribute("title")).toContain("Second"));
  const picker = screen.getByRole("combobox", { name: /this meeting/i });
  fireEvent.change(picker, { target: { value: "a" } });
  await waitFor(() => expect(button.getAttribute("title")).toContain("First"));
  expect(localStorage.getItem("meeting-default-runtime:" + key)).toBe("b");
  fireEvent.change(picker, { target: { value: "" } });
  await waitFor(() => expect(button.getAttribute("title")).toContain("Second"));
});
