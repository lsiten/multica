"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, getApi, vscreenErrorReason } from "@multica/core/api";
import { combineWheelLines, desktopInputLimits, DesktopMotion } from "@multica/core/runtimes/desktop-control";
import type {
  AgentDesktopControlInput,
  AgentDesktopControlStatus,
  VscreenScope,
} from "@multica/core/types";

type ControlInputResult = { clipboard: string | null; textTarget?: boolean } | null;
type QueuedInputJob = {
  input: AgentDesktopControlInput;
  timeout?: ReturnType<typeof setTimeout>;
  final?: boolean;
  viewerId?: string;
  finish: (result: ControlInputResult) => void;
};

type InputQueue = {
  owner: object;
  controlId: string;
  controller: AbortController;
  jobs: QueuedInputJob[];
  inFlight: Set<QueuedInputJob>;
  motion?: DesktopMotion;
  timer?: ReturnType<typeof setTimeout>;
};

function rejectsControlLease(error: unknown, input: AgentDesktopControlInput): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 409) return vscreenErrorReason(error) === "control_not_active";
  // Uploads require a separate viewer grant that may change during a quality handoff.
  if (error.status === 403 && input.upload && vscreenErrorReason(error) === "viewer_not_active") return false;
  return [401, 403, 404, 410].includes(error.status);
}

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
    case "scroll": {
      const lines = combineWheelLines(previous, next);
      return lines && { ...next, ...lines };
    }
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

export function useMirrorControl(scope: VscreenScope, enabled: boolean, sourceKey?: string | null, viewerSessionId?: string) {
  const [actionPending, setActionPending] = useState(false);
  const [error, setError] = useState(false);
  const [rejectedLease, setRejectedLease] = useState<string>();
  const [now, setNow] = useState(() => Date.now());
  const api = getApi().vscreen(scope);
  const inputs = useRef<InputQueue | null>(null);
  const expiresAt = useRef(0);
  const status = useQuery<AgentDesktopControlStatus>({
    queryKey: [
      "agent-desktop-control",
      scope.backendIdentity,
      scope.accountId,
      scope.workspaceId,
      scope.runtimeId,
      viewerSessionId,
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
    for (const job of queue.inFlight) {
      clearTimeout(job.timeout);
      job.finish(null);
    }
    for (const job of queue.jobs.splice(0)) job.finish(null);
  }, []);
  // A failed refetch retains the last successful response in the query cache.
  // It cannot authorize input, nor can a lease that has reached either limit.
  const control = enabled && !status.isError ? status.data : undefined;
  const leaseKey = JSON.stringify([scope.backendIdentity, scope.accountId, scope.workspaceId, scope.runtimeId, control?.controlId]);
  const deadline = Math.min(Date.parse(control?.leaseExpiresAt ?? ""), Date.parse(control?.leaseMaxExpiresAt ?? ""));
  const active = control?.state === "controlling" && !!control.controlId && leaseKey !== rejectedLease &&
    deadline > Math.max(now, status.dataUpdatedAt);
  const owner = useMemo(() => ({ leaseKey, sourceKey, viewerSessionId, active }), [leaseKey, sourceKey, viewerSessionId, active]);
  useLayoutEffect(() => {
    expiresAt.current = deadline;
    if (!active) return;
    const timer = setTimeout(() => {
      resetInputQueue();
      setNow(Date.now());
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [active, deadline, resetInputQueue]);

  useLayoutEffect(() => {
    const controlId = status.data?.controlId;
    if (!active || !controlId || actionPending || sourceKey === null) return;
    const stream = status.data?.orderedMoves && globalThis.crypto?.randomUUID?.();
    inputs.current = {
      owner, controlId, controller: new AbortController(), jobs: [], inFlight: new Set(),
      motion: stream ? new DesktopMotion(stream, !!status.data?.orderedScroll) : undefined,
    };
    return resetInputQueue;
  }, [active, actionPending, owner, resetInputQueue, sourceKey, status.data?.controlId, status.data?.orderedMoves, status.data?.orderedScroll]);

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
  // A healthy status poll doesn't guarantee that the input channel is
  // responding. Never replay delayed clicks once the picture has moved on.
  const stopUnresponsive = (queue: InputQueue) => {
    if (inputs.current !== queue) return;
    resetInputQueue();
    setRejectedLease(leaseKey);
    setError(true);
    void api.stopAgentDesktopControl(queue.controlId).catch(() => undefined);
  };
  // The desktop and phone viewers share lease ordering, pacing and
  // cumulative scroll batches. Older servers still receive serial input.
  const drain = async (queue: InputQueue) => {
    const { signal } = queue.controller;
    const job = queue.jobs[0];
    if (!job || signal.aborted || queue.inFlight.size >= desktopInputLimits.maxInFlight + (job.final ? 1 : 0)) return;
    if (Date.now() >= expiresAt.current) return resetInputQueue();
    const pending = queue.inFlight.values().next().value;
    if (pending && (!queue.motion || pending.viewerId !== job.viewerId || !sameSource(pending.input, job.input))) return;
    const plan = queue.motion ? queue.motion.next(job.input, pending?.input, job.final) : { sample: job.input };
    if (!plan) return;
    if (typeof plan === "number") {
      queue.timer ??= setTimeout(() => {
        queue.timer = undefined;
        void drain(queue);
      }, plan);
      return;
    }
    clearTimeout(queue.timer);
    queue.timer = undefined;
    queue.jobs.shift();
    queue.inFlight.add(job);
    if (job.input.action === "scroll" || job.input.action === "move" || job.input.action === "move_relative") {
      job.timeout = setTimeout(() => stopUnresponsive(queue), desktopInputLimits.motionTimeout);
    }
    try {
      const started = performance.now();
      const result = await api.sendAgentDesktopControlInput(
        queue.controlId,
        plan.sample,
        job.viewerId,
        signal,
        plan.order,
      );
      if (plan.order && !signal.aborted) queue.motion?.record(performance.now() - started);
      job.finish(signal.aborted || Date.now() >= expiresAt.current ? null : result);
    } catch (reason) {
      job.finish(null);
      if (signal.aborted) return;
      if (rejectsControlLease(reason, job.input)) {
        resetInputQueue();
        setRejectedLease(leaseKey);
      } else {
        for (const pending of queue.jobs.splice(0)) pending.finish(null);
      }
      setError(true);
      void status.refetch();
    } finally {
      clearTimeout(job.timeout);
      queue.inFlight.delete(job);
      void drain(queue);
    }
  };
  const send = (input: AgentDesktopControlInput, viewerId?: string): Promise<ControlInputResult> => {
    const queue = inputs.current;
    if (!queue || queue.owner !== owner || Date.now() >= expiresAt.current) return Promise.resolve(null);
    if (input.action === "scroll" && !input.dx && !input.dy) return Promise.resolve(null);
    setError(false);
    return new Promise((finish) => {
      const last = queue.jobs.at(-1);
      if (last && last.viewerId === viewerId) {
        // A positioned click already moves the pointer to its destination.
        if (queue.motion && last.input.action === "move" && sameSource(last.input, input) &&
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
          if (merged.action === "scroll" && !merged.dx && !merged.dy) {
            queue.jobs.pop();
            finish(null);
            return;
          }
          last.input = merged;
          last.finish = finish;
          return;
        }
      }
      if (queue.jobs.length >= desktopInputLimits.maxQueued) {
        finish(null);
        stopUnresponsive(queue);
        return;
      }
      queue.jobs.push({ input, viewerId, finish });
      void drain(queue);
    });
  };
  const finishMotion = () => {
    const queue = inputs.current;
    if (!queue || queue.owner !== owner) return;
    const last = queue.jobs.at(-1);
    if (!last || (last.input.action !== "move" && last.input.action !== "scroll")) return;
    last.final = true;
    void drain(queue);
  };
  const canCoast = () => {
    const queue = inputs.current;
    return !!queue && queue.owner === owner && Date.now() < expiresAt.current &&
      queue.motion?.canCoast() === true && !queue.jobs.length && queue.inFlight.size < 2 &&
      (!queue.inFlight.size || queue.inFlight.values().next().value?.input.action === "scroll");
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
  const leaseSeconds = Number.isFinite(deadline)
    ? Math.max(0, Math.ceil((deadline - now) / 1_000))
    : null;
  return {
    status: control?.state === "controlling" && !active ? { state: "ended" as const } : control,
    pending: status.isPending || actionPending,
    error: error || status.isError,
    leaseSeconds,
    request,
    approve,
    deny,
    send,
    finishMotion,
    canCoast,
    stop,
    refetch: status.refetch,
  };
}
