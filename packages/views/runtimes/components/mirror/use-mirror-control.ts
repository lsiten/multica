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
  sending: boolean;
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
    queue.controller.abort();
    for (const job of queue.jobs.splice(0)) job.finish(null);
  }, []);
  const active = enabled && status.data?.state === "controlling";
  useLayoutEffect(() => {
    if (!active || actionPending || sourceKey === null) return;
    inputs.current = { controller: new AbortController(), jobs: [], sending: false };
    return resetInputQueue;
  }, [active, actionPending, resetInputQueue, scope.accountId, scope.backendIdentity, scope.runtimeId,
    scope.workspaceId, sourceKey, status.data?.controlId]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const stop = () => {
      resetInputQueue();
      void api.stopAgentDesktopControl();
    };
    window.addEventListener("pagehide", stop);
    return () => window.removeEventListener("pagehide", stop);
  }, [active, api, resetInputQueue]);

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
      if (reason instanceof Error) setError(true);
      else throw reason;
    } finally {
      setActionPending(false);
    }
  }, [api, status]);
  // Concurrent POSTs can reach the daemon out of order. Only combine adjacent
  // motion samples so a click or key stays between the same two moves.
  const drain = async (queue: InputQueue) => {
    if (queue.sending) return;
    queue.sending = true;
    const { signal } = queue.controller;
    while (queue.jobs.length && !signal.aborted) {
      const job = queue.jobs.shift()!;
      try {
        const result = await api.sendAgentDesktopControlInput(job.input, job.viewerId, signal);
        job.finish(signal.aborted ? null : result);
      } catch {
        job.finish(null);
        if (signal.aborted) return;
        for (const pending of queue.jobs.splice(0)) pending.finish(null);
        setError(true);
        void status.refetch();
      }
    }
    queue.sending = false;
  };
  const send = (input: AgentDesktopControlInput, viewerId?: string): Promise<ControlInputResult> => {
    const queue = inputs.current;
    if (!queue) return Promise.resolve(null);
    setError(false);
    return new Promise((finish) => {
      const last = queue.jobs.at(-1);
      if (last && last.viewerId === viewerId) {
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
      await api.stopAgentDesktopControl();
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
