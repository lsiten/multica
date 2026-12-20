import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mayCloseChatWindow } from "@multica/core/chat/window-guards";
import chat from "../../locales/en/chat.json";
import { MeetingRecorder } from "./meeting-recorder";

type Capture = {
  onChunk: (blob: Blob, startMs: number, endMs: number) => void;
  onError: (cause: unknown) => void;
};
const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  start: vi.fn(),
  close: vi.fn(),
  pause: vi.fn(),
  create: vi.fn(),
  append: vi.fn(),
  finish: vi.fn(),
  cancel: vi.fn(),
  transcribe: vi.fn(),
  local: vi.fn(),
  route: "host-a",
  capture: undefined as Capture | undefined,
}));
vi.mock("../../i18n", () => ({
  useLocale: () => "en",
  useT: () => ({ t: (read: (value: typeof chat) => string) => read(chat) }),
}));
vi.mock("@multica/core/meetings/mutations", () => ({
  useCreateMeeting: () => ({ mutateAsync: mocks.create }),
  useAppendMeetingSegment: () => ({ mutateAsync: mocks.append }),
  useFinishMeeting: () => ({ mutateAsync: mocks.finish }),
  useCancelMeeting: () => ({ mutateAsync: mocks.cancel }),
}));
vi.mock("@multica/core/voice", () => ({
  DEVICE_VOICE: "device",
  localVoiceTranscriber: mocks.local,
  useVoiceSettingsStore: { getState: () => ({ language: "auto" }) },
}));
vi.mock("../../voice/voice-routing", () => ({
  MeetingVoiceDestination: ({ children }: { children: React.ReactNode }) => children,
  useVoiceRoute: () => {
    const host = mocks.route;
    return {
      label: host,
      destination: { kind: "runtime", runtimeId: host },
      remote: { transcribe: (blob: Blob, signal: AbortSignal) => mocks.transcribe(host, blob, signal) },
    };
  },
}));
vi.mock("../../voice/recorder", () => ({ openMicrophone: mocks.open }));
vi.mock("./meeting-audio-capture", () => ({
  createMeetingAudioCapture: (options: Capture) => {
    mocks.capture = options;
    return { start: mocks.start, stop: mocks.close, cancel: vi.fn(), pause: mocks.pause, resume: vi.fn() };
  },
}));

const base = { workspaceId: "workspace", projectId: "project", disabled: false };
const completed = { id: "m", title: "Saved minutes", summary: "Ready", decisions: [], action_items: [] };
let track: EventTarget & { stop: () => void };
beforeEach(() => {
  vi.stubGlobal("AudioContext", class {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
  track = Object.assign(new EventTarget(), { stop: vi.fn() });
  mocks.route = "host-a";
  mocks.open.mockResolvedValue({ getTracks: () => [track], getAudioTracks: () => [track] });
  mocks.close.mockResolvedValue(undefined);
  mocks.create.mockResolvedValue({ id: "m" });
  mocks.transcribe.mockResolvedValue("Decision one.");
  mocks.append.mockResolvedValue({});
  mocks.finish.mockResolvedValue(completed);
  mocks.cancel.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function record() {
  fireEvent.click(screen.getByRole("button", { name: chat.input.meeting_start }));
  await screen.findByRole("button", { name: chat.input.meeting_stop });
}
async function emit() {
  await act(async () => {
    mocks.capture!.onChunk(new Blob(["samples"]), 2000, 2318);
  });
}
function end() {
  fireEvent.click(screen.getByRole("button", { name: chat.input.meeting_stop }));
}

describe("recording a meeting", () => {
  it("keeps the selected project before the first chat message and the original runtime through stop", async () => {
    const view = render(<MeetingRecorder {...base} agentId="agent" />);
    await record();
    expect(mocks.create).toHaveBeenCalledWith({
      workspace: "workspace",
      data: expect.objectContaining({
        project_id: "project",
        source_agent_id: "agent",
        transcription_source: "runtime",
        runtime_id: "host-a",
      }),
    });
    mocks.route = "host-b";
    view.rerender(<MeetingRecorder {...base} agentId="agent" />);
    await emit();
    expect(mocks.transcribe).toHaveBeenCalledWith("host-a", expect.any(Blob), expect.anything());
    expect(mocks.append).toHaveBeenCalledWith({
      meetingId: "m",
      workspace: "workspace",
      data: expect.objectContaining({ sequence: 0, start_ms: 2000, end_ms: 2318, text: "Decision one." }),
    });
    expect(mocks.local).not.toHaveBeenCalled();
    end();
    await screen.findByRole("heading", { name: completed.title });
    expect(track.stop).toHaveBeenCalled();
  });

  it("preserves confirmed segments and retries only the finish when the response is lost", async () => {
    mocks.finish.mockRejectedValueOnce(new Error("disconnected"));
    const open = vi.fn();
    const view = render(<MeetingRecorder {...base} chatSessionId="session" groupMeeting onOpenMeeting={open} />);
    await record();
    expect(mocks.create.mock.calls[0]?.[0].data).toMatchObject({
      source_type: "group",
      source_chat_session_id: "session",
    });
    await emit();
    act(() => track.dispatchEvent(new Event("ended")));
    expect(await screen.findByRole("alert")).toHaveTextContent(chat.input.meeting_partial);
    end();
    fireEvent.click(await screen.findByRole("button", { name: chat.input.scope_retry }));
    await screen.findByRole("heading", { name: completed.title });
    expect(mocks.append).toHaveBeenCalledTimes(2);
    expect(mocks.append.mock.calls[1]?.[0].data).toMatchObject({
      sequence: 1,
      start_ms: 2318,
      end_ms: 2318,
      text: chat.input.meeting_incomplete,
    });
    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(mocks.finish).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: chat.input.meeting_edit_document }));
    expect(open).toHaveBeenCalledWith("m");
    view.unmount();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("keeps pending audio on the starting project after the filter changes", async () => {
    let resolve!: (text: string) => void;
    mocks.transcribe.mockReturnValue(
      new Promise<string>((done) => {
        resolve = done;
      }),
    );
    const view = render(<MeetingRecorder {...base} />);
    await record();
    await emit();
    view.rerender(<MeetingRecorder {...base} projectId="next" />);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(track.stop).not.toHaveBeenCalled();
    await act(async () => resolve("old transcript"));
    expect(mocks.append).toHaveBeenCalledWith(expect.objectContaining({
      workspace: "workspace", meetingId: "m", data: expect.objectContaining({ text: "old transcript" }),
    }));
    end();
    await waitFor(() => expect(mocks.finish).toHaveBeenCalledOnce());
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it("stops the microphone and retries a failed cancellation with the same id", async () => {
    mocks.cancel.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ id: "m", status: "cancelled" });
    render(<MeetingRecorder {...base} />);
    await record();
    fireEvent.click(screen.getByRole("button", { name: chat.input.meeting_cancel }));
    expect(await screen.findByRole("alert")).toHaveTextContent(chat.input.meeting_cancel_failed);
    expect(track.stop).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: chat.input.scope_retry }));
    await screen.findByRole("button", { name: chat.input.meeting_start });
    expect(mocks.cancel.mock.calls.map(([params]) => params.meetingId)).toEqual(["m", "m"]);
    expect(mocks.finish).not.toHaveBeenCalled();
  });

  it("retries an unconfirmed first segment with its original text and sequence", async () => {
    mocks.append.mockRejectedValueOnce(new Error("lost acknowledgement"));
    render(<MeetingRecorder {...base} />);
    await record();
    await emit();
    end();
    fireEvent.click(await screen.findByRole("button", { name: chat.input.scope_retry }));
    await screen.findByRole("heading", { name: completed.title });
    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.append).toHaveBeenCalledTimes(2);
    expect(mocks.append.mock.calls[1]).toEqual(mocks.append.mock.calls[0]);
    expect(mocks.finish).toHaveBeenCalledOnce();
  });

  it("guards floating chat close and flushes the last segment on forced unmount", async () => {
    vi.stubGlobal("confirm", vi.fn(() => false));
    const view = render(<MeetingRecorder {...base} floating />);
    await record();
    expect(mayCloseChatWindow()).toBe(false);
    expect(track.stop).not.toHaveBeenCalled();
    mocks.close.mockImplementationOnce(async () => {
      mocks.capture!.onChunk(new Blob(["tail"]), 100, 370);
    });
    view.unmount();
    await waitFor(() => expect(mocks.finish).toHaveBeenCalledOnce());
    expect(mocks.append).toHaveBeenCalledOnce();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mayCloseChatWindow()).toBe(true);
  });
});
