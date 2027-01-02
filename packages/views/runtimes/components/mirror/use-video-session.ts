"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import type { MirrorVideoStats } from "./video-stats";
import type {
  MirrorSourceBinding,
  MirrorVideoProfile,
  VscreenScope,
  VscreenVideoMetadata,
  VscreenVideoQuality,
} from "@multica/core/types";
import {
  MirrorVideoSession,
  type MirrorVideoState,
} from "./video-session";

const retryableFailures = new Set([
  "transport",
  "negotiation_timeout",
  "negotiation-failed",
  "negotiation_failed",
  "session-expired",
]);
const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();
const serverOnline = () => true;

type StartupTimes = Partial<Record<"sessionMs" | "connectedMs" | "firstFrameMs", number>>;

export function useVideoSession(
  scope: VscreenScope,
  binding: MirrorSourceBinding | null,
  retry: number,
  videoProfile: MirrorVideoProfile = "auto",
  allowAutoRetry = true,
  taskId?: string,
) {
  const online = useSyncExternalStore(subscribeOnline, isOnline, serverOnline);
  const [sessionId, setSessionId] = useState<string>();
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [startup, setStartup] = useState<StartupTimes>({});
  const startedAt = useRef<number | null>(null);
  const [statistics, setStatistics] = useState<MirrorVideoStats | null>(null);
  const [quality, setQuality] = useState<VscreenVideoQuality | null>(null);
  const [metadata, setMetadata] = useState<VscreenVideoMetadata | null>(null);
  const [status, setStatus] = useState<{
    state: MirrorVideoState;
    reason?: string;
  }>({ state: "closed" });
  const [reconnecting, setReconnecting] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [autoRetryPaused, setAutoRetryPaused] = useState(false);
  const [autoRetry, setAutoRetry] = useState(0);
  const autoRetryAttempt = useRef(0);
  const autoRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stableConnectionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sessionRef = useRef<MirrorVideoSession | null>(null);
  const closing = useRef(Promise.resolve());
  const identity = JSON.stringify([
    scope.backendIdentity,
    scope.accountId,
    scope.workspaceId,
    scope.runtimeId,
    binding?.resource.uid,
    binding?.source.kind,
    binding?.source.sourceId,
    binding?.nativeEpoch,
    binding?.generation,
    binding?.geometryRevision,
    videoProfile,
    taskId,
  ]);
  const renderedIdentity = useRef(identity);
  const renderedRetry = useRef(retry);
  const hasBinding = binding !== null;
  useEffect(() => {
    let active = true;
    const recordStartup = (phase: keyof StartupTimes) => {
      if (!active || startedAt.current === null) return;
      const elapsed = Math.round(performance.now() - startedAt.current);
      setStartup((times) => times[phase] === undefined ? { ...times, [phase]: elapsed } : times);
    };
    const sameViewer = renderedIdentity.current === identity && renderedRetry.current === retry;
    const attempt = sameViewer ? autoRetryAttempt.current : 0;
    const session = binding
      ? new MirrorVideoSession({
          api: getApi().vscreen(scope),
          binding,
          taskId,
          videoProfile,
          iceAttempt: attempt === 0 && allowAutoRetry ? "first" : attempt % 2 === 1 ? "tls-relay" : "full",
          callbacks: {
            statistics: (value) => {
              if (active) setStatistics(value);
            },
            quality: (value) => {
              if (active) setQuality(value);
            },
            session: (id) => {
              if (active) setSessionId(id);
              recordStartup("sessionMs");
            },
            connected: () => recordStartup("connectedMs"),
            stream: (value) => {
              if (active) setStream(value);
            },
            metadata: (value) => {
              if (active) setMetadata(value);
            },
            state: (state, reason) => {
              if (active) {
                setStatus({ state, reason });
                if (state === "streaming") {
                  recordStartup("firstFrameMs");
                  startedAt.current = null;
                  setReconnecting(false);
                  clearTimeout(stableConnectionTimer.current);
                  stableConnectionTimer.current = setTimeout(() => {
                    stableConnectionTimer.current = undefined;
                    autoRetryAttempt.current = 0;
                    setRetryAttempt(0);
                    setRetryAt(null);
                  }, 10_000);
                } else if (state === "failed") {
                  clearTimeout(stableConnectionTimer.current);
                  stableConnectionTimer.current = undefined;
                  if (!retryableFailures.has(reason ?? "")) setReconnecting(false);
                }
              }
            },
          },
        })
      : null;
    sessionRef.current = session;
    if (!sameViewer) {
      autoRetryAttempt.current = 0;
      setReconnecting(false);
      setRetryAttempt(0);
      setAutoRetryPaused(false);
    }
    renderedIdentity.current = identity;
    renderedRetry.current = retry;
    setStream(null);
    startedAt.current = null;
    setStartup({});
    setMetadata(null);
    setQuality(null);
    setStatistics(null);
    setStatus({ state: binding ? "preparing" : "closed" });
    setRetryAt(null);
    const pageClosed = () => {
      void session?.close();
    };
    window.addEventListener("pagehide", pageClosed);
    return () => {
      window.removeEventListener("pagehide", pageClosed);
      active = false;
      clearTimeout(autoRetryTimer.current);
      autoRetryTimer.current = undefined;
      clearTimeout(stableConnectionTimer.current);
      stableConnectionTimer.current = undefined;
      sessionRef.current = null;
      closing.current = session?.close() ?? Promise.resolve();
    };
    // The serialized identity is the exact immutable peer scope and source binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity, retry, autoRetry]);

  useEffect(() => {
    if (!online) return;
    const session = sessionRef.current;
    let active = true;
    void closing.current.then(() => {
      if (active && session && isOnline()) {
        startedAt.current ??= performance.now();
        return session.start();
      }
      return undefined;
    });
    return () => { active = false; };
  }, [identity, retry, autoRetry, online]);

  useEffect(() => {
    // Only retry failures that can clear without changing permissions or the
    // selected source. Permanent capture/auth failures remain actionable.
    if (
      autoRetryPaused ||
      !allowAutoRetry ||
      !hasBinding ||
      status.state !== "failed" ||
      !retryableFailures.has(status.reason ?? "")
    ) {
      return;
    }
    setReconnecting(true);
    if (!online) {
      setRetryAt(null);
      return;
    }
    const attempt = autoRetryAttempt.current;
    const backoff = Math.min(1_000 * 2 ** Math.min(attempt, 4), 16_000);
    const delay = Math.max(1_000, Math.round(backoff * (0.75 + Math.random() * 0.5)));
    setRetryAttempt(attempt + 1);
    setRetryAt(Date.now() + delay);
    autoRetryTimer.current = setTimeout(() => {
      autoRetryTimer.current = undefined;
      setRetryAt(null);
      if (!isOnline()) return;
      autoRetryAttempt.current = attempt + 1;
      setAutoRetry((value) => value + 1);
    }, delay);
    return () => {
      clearTimeout(autoRetryTimer.current);
      autoRetryTimer.current = undefined;
    };
  }, [allowAutoRetry, autoRetryPaused, hasBinding, online, status.reason, status.state]);
  const onFrame = (compositor?: boolean) => {
    if (renderedIdentity.current !== identity || !stream) return;
    sessionRef.current?.onFrame(stream, compositor);
  };
  const current = renderedIdentity.current === identity;
  return {
    sessionId: current && status.state === "streaming" ? sessionId : undefined,
    stream: current ? stream : null,
    sessionMs: current ? startup.sessionMs : undefined,
    connectedMs: current ? startup.connectedMs : undefined,
    firstFrameMs: current && status.state === "streaming" ? startup.firstFrameMs ?? null : null,
    metadata: current ? metadata : null,
    quality: current ? quality : null,
    statistics: current ? statistics : null,
    reconnecting: current && reconnecting,
    retryAttempt: current ? retryAttempt : 0,
    retryAt: current ? retryAt : null,
    cancelAutoRetry: () => {
      clearTimeout(autoRetryTimer.current);
      autoRetryTimer.current = undefined;
      setRetryAt(null);
      setReconnecting(false);
      setAutoRetryPaused(true);
    },
    retryNow: () => {
      autoRetryAttempt.current = 0;
      setRetryAttempt(0);
      setAutoRetryPaused(false);
      setRetryAt(null);
      setReconnecting(true);
      setAutoRetry((value) => value + 1);
    },
    onFrame,
    ...(current
      ? status
      : { state: binding ? ("preparing" as const) : ("closed" as const) }),
  };
}
