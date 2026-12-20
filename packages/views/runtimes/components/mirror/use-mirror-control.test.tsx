// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import type { AgentDesktopControlInput, AgentDesktopControlStatus, VscreenScope } from "@multica/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useMirrorControl } from "./use-mirror-control";

const source = { kind: "physical" as const, sourceId: "display:1" };
const scope: VscreenScope = {
  backendIdentity: "https://fixture.invalid",
  accountId: "owner",
  workspaceId: "workspace",
  runtimeId: "runtime",
};

const apiMock = vi.hoisted(() => ({
  getAgentDesktopControl: vi.fn<() => Promise<AgentDesktopControlStatus>>(),
  requestAgentDesktopControl: vi.fn<() => Promise<AgentDesktopControlStatus>>(),
  approveAgentDesktopControl: vi.fn<() => Promise<AgentDesktopControlStatus>>(),
  denyAgentDesktopControl: vi.fn<() => Promise<void>>(),
  sendAgentDesktopControlInput: vi.fn<
    (input: AgentDesktopControlInput, viewerId?: string, signal?: AbortSignal, order?: { controlId: string; stream: string; sequence: number }) => Promise<{ clipboard: string | null; textTarget?: boolean }>
  >(),
  stopAgentDesktopControl: vi.fn<(controlId: string) => Promise<void>>(),
  cancelAgentDesktopControlRequest: vi.fn<(requestId: string) => Promise<void>>(),
}));

vi.mock("@multica/core/api", () => ({
  getApi: () => ({ vscreen: () => apiMock }),
}));

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }));
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useMirrorControl input queue", () => {
  beforeEach(() => {
    for (const mock of Object.values(apiMock)) mock.mockReset();
    apiMock.getAgentDesktopControl.mockResolvedValue({ state: "controlling", controlId: "lease" });
    apiMock.stopAgentDesktopControl.mockResolvedValue(undefined);
  });

  it("releases only the observed lease when the page hides", async () => {
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.controlId).toBe("lease"));
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(apiMock.stopAgentDesktopControl).toHaveBeenCalledWith("lease");
  });

  it("withdraws only the specific pending request", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue({ state: "waiting_for_approval", requestId: "request" });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.requestId).toBe("request"));
    await act(() => result.current.stop());
    expect(apiMock.cancelAgentDesktopControlRequest).toHaveBeenCalledWith("request");
    expect(apiMock.stopAgentDesktopControl).not.toHaveBeenCalled();
  });

  it("serializes pointer moves, coalesces queued moves, and keeps click ordering", async () => {
    const firstMove = deferred<{ clipboard: string | null }>();
    const secondMove = deferred<{ clipboard: string | null }>();
    const click = deferred<{ clipboard: string | null; textTarget?: boolean }>();
    apiMock.sendAgentDesktopControlInput
      .mockReturnValueOnce(firstMove.promise)
      .mockReturnValueOnce(secondMove.promise)
      .mockReturnValueOnce(click.promise);

    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    let p3!: Promise<unknown>;
    let p4!: Promise<unknown>;
    let clickResult: unknown;
    act(() => {
      p1 = result.current.send({ source, action: "move", x: 0.2, y: 0.2 });
      p2 = result.current.send({ source, action: "move", x: 0.4, y: 0.3 });
      p3 = result.current.send({ source, action: "move", x: 0.7, y: 0.5 });
      p4 = result.current.send({ source, action: "click", x: 0.7, y: 0.5 });
    });

    // Only the first move is in flight while the later moves coalesce behind it.
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
    expect(await p2).toBeNull();

    await act(async () => {
      firstMove.resolve({ clipboard: null });
      await p1;
    });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(2);
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      2,
      { source, action: "move", x: 0.7, y: 0.5 },
      undefined,
      expect.any(AbortSignal),
    );

    await act(async () => {
      secondMove.resolve({ clipboard: null });
      await p3;
    });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(3);
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      3,
      { source, action: "click", x: 0.7, y: 0.5 },
      undefined,
      expect.any(AbortSignal),
    );

    await act(async () => {
      click.resolve({ clipboard: null, textTarget: true });
      clickResult = await p4;
    });
    expect(clickResult).toEqual({ clipboard: null, textTarget: true });
  });

  it("pipelines only ordered moves and keeps the final point when replies arrive out of order", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue({ state: "controlling", controlId: "lease", orderedMoves: true });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.orderedMoves).toBe(true));
    const requests = Array.from({ length: 5 }, () => deferred<{ clipboard: string | null }>());
    for (const request of requests) apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(request.promise);
    const calls = apiMock.sendAgentDesktopControlInput.mock.calls;
    const move = (x: number) => result.current.send({ action: "move", source, x, y: 0.5 });
    const resolve = (index: number) => act(async () => { requests[index]!.resolve({ clipboard: null }); });
    vi.useFakeTimers();
    try {
      act(() => { void move(0.2); void move(0.3); void move(0.4); });
      expect(calls).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      act(() => { void move(0.6); });
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      act(() => { void move(0.7); void move(0.45); });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(calls.map(([input]) => input.x)).toEqual([0.2, 0.4, 0.6]);
      await resolve(1);
      expect(calls.map(([input]) => input.x)).toEqual([0.2, 0.4, 0.6, 0.45]);
      expect(calls.map(call => call[3]?.sequence)).toEqual([1, 2, 3, 4]);
      expect(new Set(calls.map(call => call[3]?.stream)).size).toBe(1);
      expect(calls[0]?.[3]).toMatchObject({ controlId: "lease", stream: expect.any(String) });
      act(() => { void result.current.send({ action: "click", source, x: 0.45, y: 0.5 }); });
      await resolve(3);
      await resolve(2);
      expect(calls).toHaveLength(4);
      await resolve(0);
      expect(calls[4]?.[0].action).toBe("click");
      expect(calls[4]?.[3]).toBeUndefined();
      await resolve(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the click itself for a queued move at the exact same location", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue({ state: "controlling", controlId: "lease", orderedMoves: true });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.orderedMoves).toBe(true));
    const first = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise).mockResolvedValue({ clipboard: null });
    await act(async () => {
      const key = result.current.send({ action: "press", key: "tab", source });
      const move = result.current.send({ action: "move", x: 0.5, y: 0.4, source });
      const click = result.current.send({ action: "click", x: 0.5, y: 0.4, source });
      expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
      first.resolve({ clipboard: null });
      await Promise.all([key, move, click]);
    });
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([i]) => i.action)).toEqual(["press", "click"]);
  });

  it("combines motion deltas and preserves individual text results", async () => {
    const first = deferred<{ clipboard: string | null }>();
    const second = deferred<{ clipboard: string | null }>();
    const third = deferred<{ clipboard: string | null }>();
    const fourth = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockReturnValueOnce(fourth.promise)
      .mockResolvedValueOnce({ clipboard: null });

    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));

    let t1!: Promise<{ clipboard: string | null; textTarget?: boolean } | null>;
    let t2!: Promise<{ clipboard: string | null; textTarget?: boolean } | null>;
    act(() => {
      void result.current.send({ source, action: "press", key: "tab" });
      void result.current.send({ source, action: "scroll", x: 0.5, y: 0.5, dx: 120, dy: -10 });
      void result.current.send({ source, action: "scroll", x: 0.6, y: 0.6, dx: 120, dy: -20 });
      void result.current.send({ source, action: "move_relative", x: 0.4, y: -0.6 });
      void result.current.send({ source, action: "move_relative", x: 0.8, y: -0.7 });
      t1 = result.current.send({ source, action: "text", text: "远" });
      t2 = result.current.send({ source, action: "text", text: "程" });
    });

    await act(async () => { first.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      2,
      { source, action: "scroll", x: 0.6, y: 0.6, dx: 200, dy: -30 },
      undefined,
      expect.any(AbortSignal),
    );
    await act(async () => { second.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      3,
      { source, action: "move_relative", x: 1, y: -1 },
      undefined,
      expect.any(AbortSignal),
    );
    await act(async () => { third.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      4,
      { source, action: "text", text: "远" },
      undefined,
      expect.any(AbortSignal),
    );
    await act(async () => { fourth.resolve({ clipboard: "ok" }); });
    expect(await Promise.all([t1, t2])).toEqual([{ clipboard: "ok" }, { clipboard: null }]);
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[4]?.[0]).toEqual({ source, action: "text", text: "程" });
  });

  it("aborts in-flight input and clears queued items on stop without setting an error", async () => {
    const first = deferred<{ clipboard: string | null }>();
    let capturedSignal!: AbortSignal;
    apiMock.sendAgentDesktopControlInput.mockImplementationOnce((_input, _viewerId, signal) => {
      capturedSignal = signal!;
      signal!.addEventListener("abort", () => first.reject(new DOMException("Aborted", "AbortError")));
      return first.promise;
    });

    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = result.current.send({ source, action: "move", x: 0.3, y: 0.3 });
      p2 = result.current.send({ source, action: "click", x: 0.3, y: 0.3 });
    });

    await act(async () => {
      await result.current.stop();
    });

    expect(capturedSignal.aborted).toBe(true);
    expect(await Promise.all([p1, p2])).toEqual([null, null]);
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe(false);
  });

  it("discards the old display queue even when a late response ignores cancellation", async () => {
    const oldMove = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput
      .mockReturnValueOnce(oldMove.promise)
      .mockResolvedValue({ clipboard: null });
    const { result, rerender } = renderHook(
      (display) => useMirrorControl(scope, true, display),
      { wrapper: Wrapper, initialProps: "first" },
    );
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    let move!: Promise<unknown>;
    let stale!: Promise<unknown>;
    act(() => {
      move = result.current.send({ source, action: "move", x: 0.2, y: 0.2 });
      stale = result.current.send({ source, action: "click", x: 0.2, y: 0.2 });
    });
    rerender("second");
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(await stale).toBeNull();
    const next = { ...source, sourceId: "display:2" };
    await act(async () => {
      await expect(result.current.send({ source: next, action: "move", x: 0.4, y: 0.3 }))
        .resolves.toEqual({ clipboard: null });
    });
    oldMove.resolve({ clipboard: null });
    expect(await move).toBeNull();
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([input]) => input.source)).toEqual([source, next]);
  });

  it("drops queued input and refreshes status after a transport failure", async () => {
    const first = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise);

    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    const statusCallsBefore = apiMock.getAgentDesktopControl.mock.calls.length;

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = result.current.send({ source, action: "move", x: 0.3, y: 0.3 });
      p2 = result.current.send({ source, action: "click", x: 0.3, y: 0.3 });
    });

    await act(async () => {
      first.reject(new Error("network down"));
    });

    expect(await Promise.all([p1, p2])).toEqual([null, null]);
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe(true);
    expect(apiMock.getAgentDesktopControl.mock.calls.length).toBeGreaterThan(statusCallsBefore);
  });
});
