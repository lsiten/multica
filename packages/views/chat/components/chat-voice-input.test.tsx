import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { createShortcutChord, useShortcutStore } from "@multica/core/shortcuts";
import { cancelVoice, connectVoiceRuntime, DEFAULT_VOICE_SETTINGS, useVoiceSettingsStore } from "@multica/core/voice";
import { getTestResources } from "../../test/i18n";
import { ChatVoiceInput } from "./chat-voice-input";

const host = vi.hoisted(() => ({ label: "Test host", transcribe: vi.fn() }));
vi.mock("../../voice/voice-routing", () => ({
  useVoiceRoute: () => ({ scope: "scope", label: host.label, destination: { kind: "runtime" }, remote: host }),
}));
vi.mock("../../voice/recorder", () => ({ voiceInputSupported: () => true, METER_INTERVAL_MS: 50 }));
const draft = { update: vi.fn(), finish: vi.fn(), cancel: vi.fn() };
const onActiveChange = vi.fn();
const start = vi.fn();
const discard = vi.fn();
const pause = vi.fn();
const clip = new Blob(["recorded data"]);
beforeAll(() => connectVoiceRuntime(() => ({
  record: () => ({ start, discard, pause, finish: async () => ({ blob: clip, durationMs: 1400, heardSpeech: true }) }),
  prepare() {}, watchModels() {}, transcribe: async () => ({ ok: false, reason: "engine-unavailable" }),
})));
beforeEach(() => {
  vi.clearAllMocks();
  start.mockResolvedValue(undefined);
  host.transcribe.mockResolvedValue("voice draft");
  useVoiceSettingsStore.getState().update({ enabled: true, deviceId: "mic" });
});
afterEach(() => {
  cleanup();
  cancelVoice();
  useVoiceSettingsStore.getState().update(DEFAULT_VOICE_SETTINGS);
  useShortcutStore.getState().resetShortcut("voiceInput");
});
function view(locale: "en" | "zh-Hans" = "en") {
  return render(<I18nProvider locale={locale} resources={getTestResources(locale)}>
    <ChatVoiceInput agentId="agent" disabled={false} onBegin={() => draft} onActiveChange={onActiveChange} />
  </I18nProvider>);
}

describe("chat uses the shared voice session", () => {
  it("uses the selected microphone, pauses and resumes, then inserts the cleaned text without sending", async () => {
    host.transcribe.mockResolvedValue("um, voice draft");
    view();
    fireEvent.click(screen.getByRole("button", { name: /Dictate.*Test host/ }));
    expect(start).toHaveBeenCalledWith("mic");
    fireEvent.click(await screen.findByRole("button", { name: "Pause dictation" }));
    expect(pause).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Resume dictation" }));
    expect(pause).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    await waitFor(() => expect(draft.finish).toHaveBeenCalledOnce());
    expect(draft.update).toHaveBeenCalledWith("voice draft");
    expect(draft.cancel).not.toHaveBeenCalled();
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
  });
  it("applies the chosen Chinese script to the final draft", async () => {
    host.transcribe.mockResolvedValue("語音輸入");
    view("zh-Hans");
    fireEvent.click(screen.getByRole("button", { name: /Test host/ }));
    await waitFor(() => expect(onActiveChange).toHaveBeenCalledWith(true));
    await act(async () => { fireEvent.keyDown(window, { key: "Enter" }); });
    await waitFor(() => expect(draft.update).toHaveBeenCalledWith("语音输入"));
  });
  it("does not activate a disabled microphone", () => {
    useVoiceSettingsStore.getState().update({ enabled: false });
    view();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
  });
  it("retries the same recording after a transport error", async () => {
    host.transcribe.mockRejectedValueOnce(new Error("unavailable"));
    view();
    fireEvent.click(screen.getByRole("button", { name: /Dictate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(draft.finish).toHaveBeenCalledOnce());
    expect(start).toHaveBeenCalledOnce();
    expect(host.transcribe.mock.calls[1]?.[0]).toBe(clip);
  });
  it("uses the configured shortcut and releases the microphone on Escape", async () => {
    useShortcutStore.getState().setShortcut("voiceInput", createShortcutChord("Space", { alt: true }));
    view();
    fireEvent.keyDown(window, { key: " ", altKey: true });
    fireEvent.keyUp(window, { key: " " });
    await screen.findByRole("button", { name: "Insert" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(draft.cancel).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledOnce();
    expect(host.transcribe).not.toHaveBeenCalled();
  });
  it("drops results after unmount and aborts pending audio", async () => {
    const pending = Promise.withResolvers<string>();
    host.transcribe.mockReturnValueOnce(pending.promise);
    const page = view();
    fireEvent.click(screen.getByRole("button", { name: /Dictate/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Insert" }));
    await waitFor(() => expect(host.transcribe).toHaveBeenCalledOnce());
    page.unmount();
    expect(host.transcribe.mock.calls[0]?.[1].aborted).toBe(true);
    pending.resolve("late");
    await pending.promise;
    expect(draft.update).not.toHaveBeenCalled();
  });
});
