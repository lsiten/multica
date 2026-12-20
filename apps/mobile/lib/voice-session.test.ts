// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceSession, type VoiceCapture, type VoiceSink, type VoiceSnapshot } from "./voice-session";

function fixture(meeting = false) {
  const capture: VoiceCapture = {
    open: vi.fn(async () => {}),
    prepare: vi.fn(async () => {}),
    record: vi.fn(),
    pause: vi.fn(),
    take: vi.fn(async () => "audio"),
    duration: vi.fn(() => 1000),
    close: vi.fn(async () => {}),
  };
  const sink: VoiceSink = {
    label: "host A",
    meeting,
    begin: vi.fn(async () => {}),
    transcribe: vi.fn(async () => "text"),
    append: vi.fn(async () => {}),
    finish: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
  const changes: VoiceSnapshot[] = [];
  const session = new VoiceSession(capture, sink, (s) => changes.push(s));
  return { session, capture, sink, state: () => changes.at(-1) };
}

afterEach(() => vi.useRealTimers());

describe("foreground voice sessions", () => {
  it("pauses, resumes and retries on the pinned host without making a second recording", async () => {
    const { session, capture, sink, state } = fixture();
    vi.mocked(sink.transcribe).mockRejectedValueOnce(new Error("timeout"));
    await session.start();
    await session.pause();
    expect(state()?.phase).toBe("paused");
    await session.pause();
    await session.stop();
    expect(state()).toMatchObject({ phase: "failed", canRetry: true, label: "host A" });
    await session.retry();
    expect(sink.transcribe).toHaveBeenCalledTimes(2);
    expect(capture.take).toHaveBeenCalledOnce();
    expect(sink.append).toHaveBeenCalledOnce();
    expect(capture.close).toHaveBeenCalledOnce();
    expect(state()?.phase).toBe("idle");
  });

  it("does not record after cancellation during the permission prompt", async () => {
    const { session, capture, sink } = fixture();
    let grant!: () => void;
    capture.open = () =>
      new Promise<void>((resolve) => {
        grant = resolve;
      });
    const start = session.start();
    await Promise.resolve();
    const cancel = session.cancel();
    grant();
    await Promise.all([start, cancel]);
    expect(sink.begin).not.toHaveBeenCalled();
    expect(capture.record).not.toHaveBeenCalled();
    expect(capture.close).toHaveBeenCalledOnce();
  });

  it("aborts on a context switch and ignores even a late success", async () => {
    const { session, sink } = fixture();
    let finish!: (text: string) => void;
    const response = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.mocked(sink.transcribe).mockReturnValue(response);
    await session.start();
    const stop = session.stop();
    await vi.waitFor(() => expect(sink.transcribe).toHaveBeenCalled());
    const cancel = session.cancel();
    expect(vi.mocked(sink.transcribe).mock.calls[0]?.[1].aborted).toBe(true);
    finish("late text");
    await Promise.all([cancel, stop]);
    expect(sink.append).not.toHaveBeenCalled();
  });

  it("keeps meeting chunks ordered and retries only the unacknowledged write", async () => {
    vi.useFakeTimers();
    const { session, capture, sink, state } = fixture(true);
    vi.mocked(capture.duration).mockReturnValue(15000);
    await session.start();
    await vi.advanceTimersByTimeAsync(200);
    vi.mocked(sink.append).mockRejectedValueOnce(new Error("write failed"));
    await session.stop();
    expect(state()).toMatchObject({ phase: "failed", canKeep: true });
    await session.retry();
    expect(vi.mocked(sink.append).mock.calls.map((args) => args[1].sequence)).toEqual([0, 1, 1]);
    expect(sink.transcribe).toHaveBeenCalledTimes(2);
    expect(sink.finish).toHaveBeenCalledWith(false, 30000, expect.anything());
  });

  it("keeps partial finalization sticky after a failed marker write", async () => {
    vi.useFakeTimers();
    const { session, capture, sink, state } = fixture(true);
    vi.mocked(capture.duration).mockReturnValue(15000);
    await session.start();
    await vi.advanceTimersByTimeAsync(200);
    vi.mocked(sink.transcribe).mockRejectedValueOnce(new Error("network"));
    await session.stop();
    vi.mocked(sink.finish!).mockRejectedValueOnce(new Error("write lost"));
    await session.keepPartial();
    expect(state()).toMatchObject({ phase: "failed", canRetry: true });
    await session.retry();
    expect(vi.mocked(sink.finish!).mock.calls.map(([partial]) => partial)).toEqual([true, true]);
    expect(state()?.phase).toBe("idle");
  });

  it("keeps a failed cancellation retryable without reopening the mic", async () => {
    const { session, capture, sink, state } = fixture(true);
    await session.start();
    vi.mocked(sink.cancel!).mockRejectedValueOnce(new Error("offline"));
    expect(await session.cancel()).toBe(false);
    expect(state()).toMatchObject({ phase: "failed", error: "cancelFailed", canRetry: true, canKeep: false });
    expect(capture.close).toHaveBeenCalledOnce();
    await session.retry();
    expect(sink.cancel).toHaveBeenCalledTimes(2);
    expect(state()?.phase).toBe("idle");
    expect(capture.open).toHaveBeenCalledOnce();
  });

  it("flushes the current meeting clip on blur and resumes only on request", async () => {
    const { session, capture, sink, state } = fixture(true);
    await session.start();
    await session.suspend();
    await session.suspend();
    expect(state()?.phase).toBe("paused");
    expect(sink.append).toHaveBeenCalledTimes(1);
    expect(sink.cancel).not.toHaveBeenCalled();
    expect(capture.record).toHaveBeenCalledTimes(1);
    await session.pause();
    expect(capture.record).toHaveBeenCalledTimes(2);
    await session.stop();
    expect(sink.append).toHaveBeenCalledTimes(2);
    expect(sink.finish).toHaveBeenCalledTimes(1);
    expect(state()?.phase).toBe("idle");
  });

  it("keeps the microphone exclusive and releases it after cancellation", async () => {
    const first = fixture();
    const second = fixture();
    await first.session.start();
    await second.session.start();
    expect(second.state()?.error).toBe("busy");
    await second.session.cancel();
    expect(first.capture.close).not.toHaveBeenCalled();
    await first.session.cancel();
    expect(first.capture.close).toHaveBeenCalledOnce();
  });
});
