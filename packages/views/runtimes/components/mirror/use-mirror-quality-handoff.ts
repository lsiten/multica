"use client";

import { useEffect, useState } from "react";
import type { MirrorSourceBinding, MirrorVideoProfile, VscreenScope } from "@multica/core/types";
import { mirrorSourceKey } from "./mirror-source-picker";
import { useVideoSession } from "./use-video-session";

const HANDOFF_SLOW_MS = 5_000;
const videoSlots = [0, 1] as const;
type VideoSlot = (typeof videoSlots)[number];

type Handoff = {
  readonly source: string;
  readonly active: VideoSlot;
  readonly profile: MirrorVideoProfile;
  readonly pending: MirrorVideoProfile | null;
  readonly failed: MirrorVideoProfile | null;
  readonly slow: boolean;
};

export function useMirrorQualityHandoff(
  scope: VscreenScope,
  binding: MirrorSourceBinding | null,
  retry: number,
  target: MirrorVideoProfile,
) {
  const source = JSON.stringify([scope.backendIdentity, scope.accountId, scope.workspaceId, scope.runtimeId,
    binding ? mirrorSourceKey(binding) : null, binding?.resource.uid, binding?.geometryRevision]);
  const initial: Handoff = { source, active: 0, profile: target, pending: null, failed: null, slow: false };
  const [stored, setHandoff] = useState(initial);
  const handoff = stored.source === source ? stored : initial;
  if (stored !== handoff) setHandoff(handoff);

  const nextSlot = handoff.active === 0 ? 1 : 0;
  const pending = handoff.pending === target ? handoff.pending : null;
  const failed = handoff.failed === target ? handoff.failed : null;
  const videos = [
    useVideoSession(scope, handoff.active === 0 || pending ? binding : null, retry,
      handoff.active === 0 ? handoff.profile : pending ?? target, handoff.active === 0),
    useVideoSession(scope, handoff.active === 1 || pending ? binding : null, retry,
      handoff.active === 1 ? handoff.profile : pending ?? target, handoff.active === 1),
  ] as const;
  const active = videos[handoff.active];
  const replacement = videos[nextSlot];

  useEffect(() => {
    if (!binding) return;
    setHandoff((current) => {
      if (current.source !== source) return current;
      if (target === current.profile) {
        return current.pending || current.failed || current.slow
          ? { ...current, pending: null, failed: null, slow: false }
          : current;
      }
      if (current.pending === target) {
        // A terminal failure on the active grant also invalidates a pending switch.
        if (active.state === "failed" || replacement.state === "failed") {
          return { ...current, pending: null, failed: target, slow: false };
        }
        if (replacement.state === "streaming" && replacement.stream) {
          return { ...current, active: nextSlot, profile: target, pending: null, failed: null, slow: false };
        }
        return current;
      }
      if (target === current.failed) return current;
      if (active.state === "streaming" && active.stream) {
        return { ...current, pending: target, failed: null, slow: false };
      }
      if (active.state === "failed") return current;
      return { ...current, profile: target, pending: null, failed: null, slow: false };
    });
  }, [active.state, active.stream, binding, nextSlot, pending, replacement.state, replacement.stream, source, target]);

  useEffect(() => {
    if (!pending) return;
    const timeout = setTimeout(() => {
      setHandoff((current) => current.source === source && current.pending === pending && !current.slow
        ? { ...current, slow: true }
        : current);
    }, HANDOFF_SLOW_MS);
    return () => clearTimeout(timeout);
  }, [pending, source]);

  return {
    ...active,
    activeProfile: handoff.profile,
    pendingProfile: pending,
    failedProfile: failed,
    handoffSlow: pending !== null && handoff.slow,
    retryHandoff: () => {
      setHandoff((current) => current.source === source && current.pending === null && current.failed === target
        ? { ...current, pending: target, failed: null, slow: false }
        : current);
    },
    layers: videoSlots.flatMap((slot) => {
      const video = videos[slot];
      const visible = handoff.active === slot;
      if (!video.stream || (!visible && !pending)) return [];
      return [{ slot, stream: video.stream, onFrame: video.onFrame, visible, ready: visible && video.state === "streaming" }];
    }),
  };
}
