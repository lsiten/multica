"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import type {
  AgentDesktopControlInput,
  AgentDesktopControlStatus,
  VscreenScope,
} from "@multica/core/types";

type ControlInputResult = { clipboard: string | null; textTarget?: boolean } | null;
type QueuedInputJob = {
  input: AgentDesktopControlInput;
  viewerId?: string;
  finish: (result: ControlInputResult) => void;
};

type InputQueue = {
  controller: AbortController;
  jobs: QueuedInputJob[];
  inFlight: number;
  exclusive: boolean;
  moves?: { controlId: string; stream: string; sequence: number; nextAt: number };
  timer?: ReturnType<typeof setTimeout>;
};

function sameSource(a: AgentDesktopControlInput, b: AgentDesktopControlInput): boolean {
  return a.source.kind === b.source.kind && a.source.sourceId === b.source.sourceId;
}

function clampDelta(value: number, limit: number): number {
  return Math.max(-limit, Math.min(limit, value));
}

function mergeInput(previous: AgentDesktopControlInput, next: AgentDesktopControlInput) {
  if (!sameSource(previous, next) || previous.action !== next.action) return;
  switch (next.action) {
    case "move":
      return next;
    case "scroll":
      return {
        ...next,
        dx: clampDelta((previous.dx ?? 0) + (next.dx ?? 0), 200),
        dy: clampDelta((previous.dy ?? 0) + (next.dy ?? 0), 200),
      };
    case "move_relative":
      return {
        ...next,
        x: clampDelta((previous.x ?? 0) + (next.x ?? 0), 1),
        y: clampDelta((previous.y ?? 0) + (next.y ?? 0), 1),
      };
    default:
      return undefined;
  }
}

export function useMirrorControl(scope: VscreenScope, enabled: boolean, sourceKey?: string | null) {
  const [actionPending, setActionPending] = useState(false);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const api = getApi().vscreen(scope);
  const inputs = useRef<InputQueue | null>(null);
  const status = useQuery<AgentDesktopControlStatus>({
    queryKey: [
      "agent-desktop-control",
      scope.accountId,
      scope.workspaceId,
      scope.runtimeId,
    ],
    queryFn: ({ signal }) => api.getAgentDesktopControl(signal),
    enabled,
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === "waiting_for_approval" || state === "approval_pending" || state === "controlling"
        ? 2_000
        : 5_000;
    },
  });
  const resetInputQueue = useCallback(() => {
    const queue = inputs.current;
    inputs.current = null;
    if (!queue) return;
    clearTimeout(queue.timer);
    queue.controller.abort();
    for (const job of queue.jobs.splice(0)) job.finish(null);
  }, []);
  const active = enabled && status.data?.state === "controlling";
  useLayoutEffect(() => {
    if (!active || actionPending || sourceKey === null) return;
    const controlId = status.data?.controlId;
    const stream = status.data?.orderedMoves && globalThis.crypto?.randomUUID?.();
    inputs.current = {
      controller: new AbortController(), jobs: [], inFlight: 0, exclusive: false,
      moves: stream && controlId ? { controlId, stream, sequence: 0, nextAt: 0 } : undefined,
    };
    return resetInputQueue;
  }, [active, actionPending, resetInputQueue, scope.accountId, scope.backendIdentity, scope.runtimeId,
    scope.workspaceId, sourceKey, status.data?.controlId, status.data?.orderedMoves]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  useEffect(() => {
    const lease = status.data?.controlId;
    if (!active || !lease) return;
    const stop = () => {
      resetInputQueue();
      void api.stopAgentDesktopControl(lease).catch(() => setError(true));
    };
    window.addEventListener("pagehide", stop);
    return () => window.removeEventListener("pagehide", stop);
  }, [active, api, resetInputQueue, status.data?.controlId]);

  const run = useCallback(async (operation: () => Promise<AgentDesktopControlStatus>) => {
    setActionPending(true);
    setError(false);
    try {
      const next = await operation();
      await status.refetch();
      return next;
    } catch (reason) {
      if (reason instanceof Error) setError(true);
      else throw reason;
      return null;
    } finally {
      setActionPending(false);
    }
  }, [status]);

  const request = useCallback(
    () => run(() => api.requestAgentDesktopControl()),
    [api, run],
  );
  const approve = useCallback(
    (requestId: string) => run(() => api.approveAgentDesktopControl(requestId)),
    [api, run],
  );
  const deny = useCallback(async (requestId: string) => {
    setActionPending(true);
    setError(false);
    try {
      await api.denyAgentDesktopControl(requestId);
      await status.refetch();
    } catch (reason) {
      await status.refetch();
      if (reason instanceof Error) setError(true);
      else throw reason;
    } finally {
      setActionPending(false);
    }
  }, [api, status]);
  // Only absolute moves can overlap, and only when the server discards stale
  // samples. Everything else waits for outstanding moves and runs alone.
  const drain = async (queue: InputQueue) => {
    const { signal } = queue.controller;
    const job = queue.jobs[0];
    if (!job || signal.aborted || queue.exclusive || queue.inFlight >= 3) return;
    const moves = job.input.action === "move" ? queue.moves : undefined;
    if (queue.inFlight && !moves) return;
    if (moves && queue.inFlight && moves.nextAt > performance.now()) {
      // Space out the limited in-flight slots instead of filling them in one frame.
      queue.timer ??= setTimeout(() => {
        queue.timer = undefined;
        void drain(queue);
      }, moves.nextAt - performance.now());
      return;
    }
    clearTimeout(queue.timer);
    queue.timer = undefined;
    queue.jobs.shift();
    queue.inFlight++;
    queue.exclusive = !moves;
    try {
      if (moves) moves.nextAt = performance.now() + 32;
      const result = moves
        ? await api.sendAgentDesktopControlInput(job.input, job.viewerId, signal, {
            controlId: moves.controlId, stream: moves.stream, sequence: ++moves.sequence,
          })
        : await api.sendAgentDesktopControlInput(job.input, job.viewerId, signal);
      job.finish(signal.aborted ? null : result);
    } catch {
      job.finish(null);
      if (signal.aborted) return;
      for (const pending of queue.jobs.splice(0)) pending.finish(null);
      setError(true);
      void status.refetch();
    } finally {
      queue.inFlight--;
      queue.exclusive = false;
      void drain(queue);
    }
  };
  const send = (input: AgentDesktopControlInput, viewerId?: string): Promise<ControlInputResult> => {
    const queue = inputs.current;
    if (!queue) return Promise.resolve(null);
    setError(false);
    return new Promise((finish) => {
      const last = queue.jobs.at(-1);
      if (last && last.viewerId === viewerId) {
        // A positioned click already moves the pointer to its destination.
        if (queue.moves && last.input.action === "move" && sameSource(last.input, input) &&
            (input.action === "click" || input.action === "right_click" || input.action === "double_click") &&
            last.input.x === input.x && last.input.y === input.y) {
          last.finish(null);
          last.input = input;
          last.finish = finish;
          return;
        }
        const merged = mergeInput(last.input, input);
        if (merged) {
          last.finish(null);
          last.input = merged;
          last.finish = finish;
          return;
        }
      }
      queue.jobs.push({ input, viewerId, finish });
      void drain(queue);
    });
  };
  const stop = useCallback(async () => {
    resetInputQueue();
    setActionPending(true);
    setError(false);
    try {
      const current = status.data;
      if (current?.state === "waiting_for_approval" && current.requestId) {
        await api.cancelAgentDesktopControlRequest(current.requestId);
      } else if ((current?.state === "controlling" || current?.state === "other_controller") && current.controlId) {
        await api.stopAgentDesktopControl(current.controlId);
      } else {
        throw new Error("Control lease unavailable");
      }
      await status.refetch();
    } catch (reason) {
      if (reason instanceof Error) setError(true);
      else throw reason;
    } finally {
      setActionPending(false);
    }
  }, [api, resetInputQueue, status]);
  const leaseSeconds = status.data?.leaseExpiresAt
    ? Math.max(0, Math.ceil((Date.parse(status.data.leaseExpiresAt) - now) / 1_000))
    : null;
  return {
    status: status.data,
    pending: status.isPending || actionPending,
    error: error || status.isError,
    leaseSeconds,
    request,
    approve,
    deny,
    send,
    stop,
    refetch: status.refetch,
  };
}
