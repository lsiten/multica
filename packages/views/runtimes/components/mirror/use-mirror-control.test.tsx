// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import type { AgentDesktopControlInput, AgentDesktopControlStatus, VscreenScope } from "@multica/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type VscreenApi } from "@multica/core/api";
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
  sendAgentDesktopControlInput: vi.fn<VscreenApi["sendAgentDesktopControlInput"]>(),
  stopAgentDesktopControl: vi.fn<(controlId: string) => Promise<void>>(),
  cancelAgentDesktopControlRequest: vi.fn<(requestId: string) => Promise<void>>(),
}));

vi.mock("@multica/core/api", async (importOriginal) => {
  const { ApiError, vscreenErrorReason } = await importOriginal<typeof import("@multica/core/api")>();
  return { ApiError, vscreenErrorReason, getApi: () => ({ vscreen: () => apiMock }) };
});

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

function lease(patch: Partial<AgentDesktopControlStatus> = {}): AgentDesktopControlStatus {
  return {
    state: "controlling", controlId: "lease",
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    leaseMaxExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    ...patch,
  };
}

describe("useMirrorControl input queue", () => {
  beforeEach(() => {
    for (const mock of Object.values(apiMock)) mock.mockReset();
    apiMock.getAgentDesktopControl.mockResolvedValue(lease());
    apiMock.stopAgentDesktopControl.mockResolvedValue(undefined);
  });

  it("releases only the observed lease when the page hides", async () => {
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.controlId).toBe("lease"));
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(apiMock.stopAgentDesktopControl).toHaveBeenCalledWith("lease");
  });

  it.each(["view_only", "controlling"] as const)("checks a replacement viewer before accepting %s access", async (state) => {
    const gate = deferred<AgentDesktopControlStatus>();
    const { result, rerender } = renderHook(
      (id: string) => useMirrorControl(scope, true, "same-display", id),
      { wrapper: Wrapper, initialProps: "first" },
    );
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    const oldSend = result.current.send;
    apiMock.getAgentDesktopControl.mockReturnValueOnce(gate.promise);
    rerender("second");
    expect(result.current.status).toBeUndefined();
    await expect(result.current.send({ source, action: "press", key: "a" })).resolves.toBeNull();
    expect(apiMock.sendAgentDesktopControlInput).not.toHaveBeenCalled();
    gate.resolve(state === "controlling" ? lease() : { state });
    await waitFor(() => expect(result.current.status?.state).toBe(state));
    await expect(oldSend({ source, action: "press", key: "a" })).resolves.toBeNull();
    expect(apiMock.sendAgentDesktopControlInput).not.toHaveBeenCalled();
  });

  it("drops delayed clicks after a stalled scroll even when lease polling still works", async () => {
    vi.useFakeTimers();
    try {
      const blocked = deferred<{ clipboard: string | null }>();
      apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(blocked.promise);
      const { result, unmount } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      const point = { source, x: 0.2, y: 0.4 };
      let running!: Promise<unknown>;
      let queued!: Promise<unknown>;
      act(() => {
        running = result.current.send({ ...point, action: "scroll", dx: 0, dy: 1 });
        queued = result.current.send({ ...point, action: "click" });
      });
      const signal = apiMock.sendAgentDesktopControlInput.mock.calls[0]![3];
      await act(async () => { await vi.advanceTimersByTimeAsync(4_001); });
      expect(apiMock.getAgentDesktopControl.mock.calls.length).toBeGreaterThan(1);
      expect(apiMock.stopAgentDesktopControl).toHaveBeenCalledExactlyOnceWith("lease");
      expect(signal?.aborted).toBe(true);
      expect(await Promise.all([running, queued])).toEqual([null, null]);
      expect(result.current.status?.state).toBe("ended");
      expect(result.current.error).toBe(true);
      await act(async () => { blocked.resolve({ clipboard: null }); });
      expect(await result.current.send({ ...point, action: "click" })).toBeNull();
      expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds unmergeable input behind a blocked command", async () => {
    const blocked = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(blocked.promise);
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    const attempts: Promise<unknown>[] = [];
    act(() => {
      for (let i = 0; i < 18; i++) attempts.push(result.current.send({ source, action: "press", key: "enter" }));
    });
    expect(apiMock.stopAgentDesktopControl).toHaveBeenCalledExactlyOnceWith("lease");
    expect(await Promise.all(attempts)).toEqual(Array(18).fill(null));
    await act(async () => { blocked.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
  });

  it.each(["leaseExpiresAt", "leaseMaxExpiresAt"] as const)("drops pending input at %s without waiting for a status poll", async (field) => {
    vi.useFakeTimers();
    try {
      apiMock.getAgentDesktopControl.mockResolvedValue(lease({ [field]: new Date(Date.now() + 450).toISOString() }));
      const first = deferred<{ clipboard: string | null }>();
      apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise);
      const { result, unmount } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(result.current.status?.state).toBe("controlling");
      let running!: Promise<unknown>;
      let pending!: Promise<unknown>;
      act(() => {
        running = result.current.send({ source, action: "move", x: 0.1, y: 0.2 });
        pending = result.current.send({ source, action: "click", x: 0.3, y: 0.4 });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });
      expect(apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[3]?.aborted).toBe(true);
      expect(result.current.status?.state).toBe("ended");
      expect(await Promise.all([running, pending])).toEqual([null, null]);
      first.resolve({ clipboard: null });
      expect(await result.current.send({ source, action: "press", key: "tab" })).toBeNull();
      expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledOnce();
      expect(apiMock.stopAgentDesktopControl).not.toHaveBeenCalled();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a gesture in flight across a renewal only until the new deadline", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const initial = lease({ leaseExpiresAt: new Date(start + 450).toISOString() });
      apiMock.getAgentDesktopControl.mockResolvedValueOnce(initial)
        .mockResolvedValue({ ...initial, leaseExpiresAt: new Date(start + 1_500).toISOString() });
      const first = deferred<{ clipboard: string | null }>();
      apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise);
      const { result, unmount } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      let running!: Promise<unknown>;
      act(() => { running = result.current.send({ source, action: "move", x: 0.1, y: 0.2 }); });
      const signal = apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[3];
      await act(async () => {
        await result.current.refetch();
        await vi.advanceTimersByTimeAsync(1);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(signal?.aborted).toBe(false);
      expect(result.current.status?.state).toBe("controlling");
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(signal?.aborted).toBe(true);
      expect(result.current.status?.state).toBe("ended");
      expect(await running).toBeNull();
      first.resolve({ clipboard: null });
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["status", "input"] as const)("stops queued and new gestures when %s returns a permission error", async (failure) => {
    const first = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    let running!: Promise<unknown>;
    let pending!: Promise<unknown>;
    act(() => {
      running = result.current.send({ source, action: "move", x: 0.1, y: 0.2 });
      pending = result.current.send({ source, action: "click", x: 0.3, y: 0.4 });
    });
    const denied = new ApiError("Control refused", 403, "Forbidden");
    await act(async () => {
      if (failure === "input") first.reject(denied);
      else {
        apiMock.getAgentDesktopControl.mockRejectedValue(denied);
        await result.current.refetch();
      }
    });
    await waitFor(() => expect(result.current.status?.state).not.toBe("controlling"));
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[3]?.aborted).toBe(true);
    expect(await Promise.all([running, pending])).toEqual([null, null]);
    first.resolve({ clipboard: null });
    expect(await result.current.send({ source, action: "press", key: "tab" })).toBeNull();
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledOnce();
    apiMock.getAgentDesktopControl.mockResolvedValue(lease({ controlId: "new-lease" }));
    await act(async () => { await result.current.refetch(); });
    await waitFor(() => expect(result.current.status?.controlId).toBe("new-lease"));
    apiMock.sendAgentDesktopControlInput.mockResolvedValueOnce({ clipboard: null });
    await act(async () => {
      expect(await result.current.send({ source, action: "press", key: "tab" })).toEqual({ clipboard: null });
    });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(2);
  });

  it("rejects an inactive lease even if a stale poll returns it, then accepts a newly requested lease", async () => {
    const first = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise).mockResolvedValue({ clipboard: null });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.controlId).toBe("lease"));
    const sendBeforeRevocation = result.current.send;
    const key = { source, action: "press", key: "tab" } as const;
    let running!: Promise<unknown>;
    let pending!: Promise<unknown>;
    act(() => {
      running = sendBeforeRevocation(key);
      pending = sendBeforeRevocation({ source, action: "clipboard_get" });
    });
    await act(async () => {
      first.reject(new ApiError("Conflict", 409, "Conflict", { reason: "control_not_active" }));
    });
    expect(await Promise.all([running, pending])).toEqual([null, null]);
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[3]?.aborted).toBe(true);
    await waitFor(() => expect(result.current.status?.state).toBe("ended"));
    await act(async () => { await result.current.refetch(); });
    expect(await result.current.send(key)).toBeNull();
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledOnce();

    const next = lease({ controlId: "new-lease" });
    apiMock.requestAgentDesktopControl.mockResolvedValueOnce(next);
    apiMock.getAgentDesktopControl.mockResolvedValue(next);
    await act(async () => { await result.current.request(); });
    await waitFor(() => expect(result.current.status?.controlId).toBe("new-lease"));
    expect(await sendBeforeRevocation(key)).toBeNull();
    await act(async () => { expect(await result.current.send(key)).toEqual({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([id]) => id)).toEqual(["lease", "new-lease"]);
    expect(result.current.error).toBe(false);
  });

  it("ignores a late revocation from an old lease while its replacement is active", async () => {
    const old = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(old.promise).mockResolvedValue({ clipboard: null });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.controlId).toBe("lease"));
    const key = { source, action: "press", key: "tab" } as const;
    let running!: Promise<unknown>;
    act(() => { running = result.current.send(key); });
    apiMock.getAgentDesktopControl.mockResolvedValue(lease({ controlId: "replacement" }));
    await act(async () => { await result.current.refetch(); });
    await waitFor(() => expect(result.current.status?.controlId).toBe("replacement"));
    expect(await running).toBeNull();
    await act(async () => {
      old.reject(new ApiError("Conflict", 409, "Conflict", { reason: "control_not_active" }));
    });
    expect(result.current.error).toBe(false);
    await act(async () => { expect(await result.current.send(key)).toEqual({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([id]) => id)).toEqual(["lease", "replacement"]);
  });

  it.each([
    [409, "control_unavailable"],
    [403, "viewer_not_active"],
  ] as const)("keeps the lease retryable after a separate %s %s failure", async (status, reason) => {
    apiMock.sendAgentDesktopControlInput
      .mockRejectedValueOnce(new ApiError("Input failed", status, "Input failed", { reason }))
      .mockResolvedValueOnce({ clipboard: null });
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.controlId).toBe("lease"));
    const input: AgentDesktopControlInput = {
      action: "upload", source,
      upload: { id: "file", name: "fixture.txt", size: 1, offset: 0, data: "YQ==" },
    };
    await act(async () => { expect(await result.current.send(input, "viewer-1")).toBeNull(); });
    expect(result.current.error).toBe(true);
    expect(result.current.status?.state).toBe("controlling");
    await act(async () => {
      expect(await result.current.send(input, "viewer-2")).toEqual({ clipboard: null });
    });
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([id, , viewer]) => [id, viewer]))
      .toEqual([["lease", "viewer-1"], ["lease", "viewer-2"]]);
    expect(result.current.error).toBe(false);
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
      "lease",
      { source, action: "move", x: 0.7, y: 0.5 },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );

    await act(async () => {
      secondMove.resolve({ clipboard: null });
      await p3;
    });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(3);
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      3,
      "lease",
      { source, action: "click", x: 0.7, y: 0.5 },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );

    await act(async () => {
      click.resolve({ clipboard: null, textTarget: true });
      clickResult = await p4;
    });
    expect(clickResult).toEqual({ clipboard: null, textTarget: true });
  });

  it("pipelines only ordered moves and keeps the final point when replies arrive out of order", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue(lease({ orderedMoves: true }));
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
      expect(calls.map(([, input]) => input.x)).toEqual([0.2, 0.4, 0.6]);
      await resolve(1);
      expect(calls.map(([, input]) => input.x)).toEqual([0.2, 0.4, 0.6, 0.45]);
      expect(calls.map(call => call[4]?.sequence)).toEqual([1, 2, 3, 4]);
      expect(new Set(calls.map(call => call[4]?.stream)).size).toBe(1);
      expect(calls[0]?.[4]).toMatchObject({ stream: expect.any(String) });
      act(() => { void result.current.send({ action: "click", source, x: 0.45, y: 0.5 }); });
      await resolve(3);
      await resolve(2);
      expect(calls).toHaveLength(4);
      await resolve(0);
      expect(calls[4]?.[1].action).toBe("click");
      expect(calls[4]?.[4]).toBeUndefined();
      expect(calls.map(([id]) => id)).toEqual(Array(5).fill("lease"));
      await resolve(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the click itself for a queued move at the exact same location", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue(lease({ orderedMoves: true }));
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
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([, i]) => i.action)).toEqual(["press", "click"]);
  });

  it("streams cumulative wheel lines in order and waits for them before a click", async () => {
    apiMock.getAgentDesktopControl.mockResolvedValue(lease({ orderedMoves: true, orderedScroll: true }));
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.orderedScroll).toBe(true));
    const requests = Array.from({ length: 4 }, () => deferred<{ clipboard: string | null }>());
    for (const request of requests) apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(request.promise);
    const calls = apiMock.sendAgentDesktopControlInput.mock.calls;
    const scroll = (dy: number) => result.current.send({ action: "scroll", source, x: 0.4, y: 0.5, dy });
    const resolve = (i: number) => act(async () => { requests[i]!.resolve({ clipboard: null }); });
    vi.useFakeTimers();
    try {
      act(() => { void scroll(1); void scroll(2); void scroll(1); });
      expect(calls).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      act(() => {
        void scroll(-1);
        result.current.finishMotion();
        void result.current.send({ source, action: "click", x: 0.4, y: 0.5 });
      });
      expect(calls.map(call => call[1].dy)).toEqual([1, 4, 3]);
      expect(calls.map(call => call[4]?.scrollBatch)).toEqual([1, 1, 1]);
      expect(calls.map(call => call[4]?.sequence)).toEqual([1, 2, 3]);
      expect(result.current.canCoast()).toBe(false);
      await resolve(2);
      await resolve(0);
      expect(calls).toHaveLength(3);
      await resolve(1);
      expect(calls[3]?.[1].action).toBe("click");
      expect(calls[3]?.[4]).toBeUndefined();
      await resolve(3);
      expect(result.current.canCoast()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never combines scrolls over different windows or discards lines at the limit", async () => {
    const { result } = renderHook(() => useMirrorControl(scope, true), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.status?.state).toBe("controlling"));
    const first = deferred<{ clipboard: string | null }>();
    apiMock.sendAgentDesktopControlInput.mockReturnValueOnce(first.promise).mockResolvedValue({ clipboard: null });
    const scroll = (x: number, dy: number) => result.current.send({ source, action: "scroll", x, y: 0.5, dy });
    act(() => {
      void scroll(0.1, 1);
      void scroll(0.2, 130);
      void scroll(0.2, 110);
      void scroll(0.6, -5);
      void scroll(0.6, 2);
    });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([, input]) => [input.x, input.dy]))
      .toEqual([[0.1, 1], [0.2, 130], [0.2, 110], [0.6, -3]]);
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
      void result.current.send({ source, action: "scroll", x: 0.6, y: 0.6, dx: 80, dy: -10 });
      void result.current.send({ source, action: "scroll", x: 0.6, y: 0.6, dx: 120, dy: -20 });
      void result.current.send({ source, action: "move_relative", x: 0.4, y: -0.6 });
      void result.current.send({ source, action: "move_relative", x: 0.8, y: -0.7 });
      t1 = result.current.send({ source, action: "text", text: "远" });
      t2 = result.current.send({ source, action: "text", text: "程" });
    });

    await act(async () => { first.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      2,
      "lease",
      { source, action: "scroll", x: 0.6, y: 0.6, dx: 200, dy: -30 },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    await act(async () => { second.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      3,
      "lease",
      { source, action: "move_relative", x: 1, y: -1 },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    await act(async () => { third.resolve({ clipboard: null }); });
    expect(apiMock.sendAgentDesktopControlInput).toHaveBeenNthCalledWith(
      4,
      "lease",
      { source, action: "text", text: "远" },
      undefined,
      expect.any(AbortSignal),
      undefined,
    );
    await act(async () => { fourth.resolve({ clipboard: "ok" }); });
    expect(await Promise.all([t1, t2])).toEqual([{ clipboard: "ok" }, { clipboard: null }]);
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[4]?.[1]).toEqual({ source, action: "text", text: "程" });
  });

  it("aborts in-flight input and clears queued items on stop without setting an error", async () => {
    const first = deferred<{ clipboard: string | null }>();
    let capturedSignal!: AbortSignal;
    apiMock.sendAgentDesktopControlInput.mockImplementationOnce((_id, _input, _viewerId, signal) => {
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
    const oldSend = result.current.send;
    rerender("second");
    expect(await oldSend({ source, action: "press", key: "tab" })).toBeNull();
    expect(apiMock.sendAgentDesktopControlInput.mock.calls[0]?.[3]?.aborted).toBe(true);
    expect(await stale).toBeNull();
    const next = { ...source, sourceId: "display:2" };
    await act(async () => {
      await expect(result.current.send({ source: next, action: "move", x: 0.4, y: 0.3 }))
        .resolves.toEqual({ clipboard: null });
    });
    oldMove.resolve({ clipboard: null });
    expect(await move).toBeNull();
    expect(apiMock.sendAgentDesktopControlInput.mock.calls.map(([, input]) => input.source)).toEqual([source, next]);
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
