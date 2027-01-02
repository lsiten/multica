"use client";

import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  Copy,
  Gauge,
  Keyboard,
  Loader2,
  LogOut,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  PanelRight,
  PictureInPicture2,
  RefreshCw,
  Sparkles,
  Square,
  UserRound,
  Wifi,
  X,
  ZoomIn,
  ZoomOut,
} from "@multica/ui/icons";
import type { MirrorSourceDescriptor, RuntimeDevice, VscreenScope } from "@multica/core/types";
import { defaultStorage } from "@multica/core/platform";
import {
  agentDesktopReadinessOptions,
  runtimeDisplayLabel,
  VSCREEN_CAPABILITIES,
  vscreenSourcesOptions,
} from "@multica/core/runtimes";
import { getApi, vscreenErrorReason } from "@multica/core/api";
import { useCurrentMember } from "@multica/core/permissions";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../../i18n";
import { MirrorAgentOverlay, useMirrorAgentComposer } from "./mirror-agent-overlay";
import { useMirrorQualityHandoff } from "./use-mirror-quality-handoff";
import type { MirrorVideoState } from "./video-session";
import type { MirrorVideoStats } from "./video-stats";
import { MirrorDeck } from "./mirror-deck";
import { MirrorVideo } from "./mirror-video";
import { useMirrorPlatform } from "./mirror-platform";
import { MirrorSourcePicker, mirrorSourceKey } from "./mirror-source-picker";
import {
  mirrorQualityModes,
  parseMirrorQualityMode,
  selectAdaptiveVideoProfile,
  type AdaptiveProfile,
  type MirrorQualityMode,
} from "./mirror-quality";
import { useMirrorControl } from "./use-mirror-control";
import { remoteKeyCombo } from "./mirror-keyboard";
import type { MirrorVideoPoint } from "./mirror-video";
import { assertNever } from "./assert-never";

type MirrorViewMode = "fit" | "actual" | "fill";
type MirrorInspectorTab = "ai" | "session" | "display" | "control" | "takeover" | "diagnostics";

// Display UUIDs survive a capture restart. A selection only identifies a
// display in the current account's authorized catalog, never a reusable grant.
function displaySelection(accountId: string, entry: MirrorSourceDescriptor) {
  const { resource, source } = entry;
  return JSON.stringify([
    resource.backendIdentity, accountId, resource.workspaceId, resource.runtimeId,
    resource.uid, source.kind, source.sourceId.startsWith("display:") ? source.sourceId : mirrorSourceKey(entry),
  ]);
}

export function mirrorConnectionStage(input: {
  readonly readable: boolean;
  readonly online: boolean;
  readonly sourcesPending: boolean;
  readonly hasSource: boolean;
  readonly videoState: MirrorVideoState;
  readonly reason: string | null;
}): number {
  const { readable, online, sourcesPending, hasSource, videoState, reason } = input;
  if (!readable || reason === "viewer_revoked") return 0;
  if (!online || sourcesPending) return 1;
  if (!hasSource) return 2;
  if (videoState === "failed") {
    if (reason === "permission_denied" || reason === "permission-denied") return 0;
    if (reason === "transport" || reason === "negotiation_timeout" || reason === "negotiation-failed") return 3;
    return 2;
  }
  if (videoState === "preparing") return 2;
  if (videoState === "negotiating") return 3;
  if (videoState === "decoding") return 4;
  if (videoState === "streaming") return 5;
  return 2;
}

export function MirrorSurface({
  scope,
  runtime,
  compact = false,
}: {
  readonly scope: VscreenScope;
  readonly runtime: RuntimeDevice;
  readonly compact?: boolean;
}) {
  const { t } = useT("runtimes");
  const { role } = useCurrentMember(scope.workspaceId);
  const platform = useMirrorPlatform();
  const readable =
    !!runtime.owner_id &&
    (runtime.owner_id === scope.accountId || runtime.visibility === "public");
  const online = runtime.status === "online" && !!runtime.daemon_id;
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const windowScope = JSON.stringify([scope.backendIdentity, scope.accountId, scope.workspaceId, scope.runtimeId]);
  const [windowPickerScope, setWindowPickerScope] = useState<string>();
  const [selection, setSelection] = useState<{ key: string; windowScope?: string }>();
  const windowSelected = selection?.windowScope === windowScope;
  const capabilities = runtime.metadata.capabilities;
  const canListWindows = runtime.id === scope.runtimeId && runtime.workspace_id === scope.workspaceId &&
    runtime.owner_id === scope.accountId &&
    Array.isArray(capabilities) && capabilities.includes(VSCREEN_CAPABILITIES.window);
  const includeWindows = canListWindows && (windowSelected || windowPickerScope === windowScope);
  const windows = useQuery({
    ...vscreenSourcesOptions(scope, true, true),
    enabled: online && includeWindows,
  });
  const sources = useQuery({
    ...vscreenSourcesOptions(scope, sourcePickerOpen),
    enabled: online && readable,
  });
  const refreshSources = windowSelected && canListWindows ? windows.refetch : sources.refetch;
  const readiness = useQuery({
    ...agentDesktopReadinessOptions(scope),
    enabled: online && readable,
  });
  const [resolution, setResolution] = useState<string | null>(null);
  const retry = 0;
  const [floatingError, setFloatingError] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenInspectorOpen, setFullscreenInspectorOpen] = useState(false);
  const [selectedInspectorTab, setInspectorTab] = useState<MirrorInspectorTab>("ai");
  const interactive = readable && !windowSelected;
  const inspectorTab = !interactive && (selectedInspectorTab === "ai" || selectedInspectorTab === "control" || selectedInspectorTab === "takeover")
    ? "session" : selectedInspectorTab;
  const [windowedInspectorOpen, setWindowedInspectorOpen] = useState(() =>
    typeof window === "undefined"
      ? !compact
      : !compact && (window.matchMedia?.("(min-width: 1280px)").matches ?? false),
  );
  const inspectorOpen = fullscreen ? fullscreenInspectorOpen : windowedInspectorOpen;
  const setInspectorOpen = fullscreen ? setFullscreenInspectorOpen : setWindowedInspectorOpen;
  const [windowedViewMode, setWindowedViewMode] = useState<MirrorViewMode>(() =>
    typeof window !== "undefined" &&
    window.matchMedia?.("(min-width: 1280px)").matches
      ? "fill"
      : "fit",
  );
  const [fullscreenViewMode, setFullscreenViewMode] = useState<MirrorViewMode>("fit");
  const viewMode = fullscreen ? fullscreenViewMode : windowedViewMode;
  const setViewMode = fullscreen ? setFullscreenViewMode : setWindowedViewMode;
  const [windowedZoom, setWindowedZoom] = useState(1);
  const [windowedPan, setWindowedPan] = useState({ x: 0, y: 0 });
  const [fullscreenZoom, setFullscreenZoom] = useState(1);
  const [fullscreenPan, setFullscreenPan] = useState({ x: 0, y: 0 });
  const zoom = fullscreen ? fullscreenZoom : windowedZoom;
  const pan = fullscreen ? fullscreenPan : windowedPan;
  const setZoom = fullscreen ? setFullscreenZoom : setWindowedZoom;
  const setPan = fullscreen ? setFullscreenPan : setWindowedPan;
  const qualityStorageKey = `mirror-quality:${scope.accountId}:${scope.runtimeId}`;
  const [qualityMode, setQualityMode] = useState<MirrorQualityMode>(() =>
    parseMirrorQualityMode(defaultStorage.getItem(qualityStorageKey)),
  );
  const [adaptiveProfile, setAdaptiveProfile] = useState<AdaptiveProfile>("smooth");
  const adaptiveCandidate = useRef<{
    sample: MirrorVideoStats;
    profile: MirrorQualityMode;
    samples: number;
  } | null>(null);
  const [videoFocused, setVideoFocused] = useState(false);
  const [captureKeyboard, setCaptureKeyboard] = useState(false);
  const [pointerMode, setPointerMode] = useState<"absolute" | "relative">("absolute");
  const [clipboardText, setClipboardText] = useState("");
  const [clipboardStatus, setClipboardStatus] = useState<"idle" | "pushing" | "pulling" | "done" | "error">("idle");
  const [agentOverlayOpen, setAgentOverlayOpen] = useState(true);
  const [deckLayout, setDeckLayout] = useState({ wide: true, roomy: true });
  const agentOverlayId = useId();
  const gestureHintKey = `mirror-gesture-hint:${scope.accountId}`;
  const [gestureHintVisible, setGestureHintVisible] = useState(
    () => defaultStorage.getItem(gestureHintKey) !== "dismissed",
  );
  const [now, setNow] = useState(() => Date.now());
  const surfaceRef = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const remoteGesture = useRef<{
    readonly pointerId: number;
    readonly start: MirrorVideoPoint;
    last: MirrorVideoPoint;
    moved: boolean;
    sentDown: boolean;
    longPress: boolean;
  } | null>(null);
  const touches = useRef(new Map<number, MirrorVideoPoint>());
  const pinch = useRef<{
    readonly distance: number;
    readonly zoom: number;
    readonly center: MirrorVideoPoint;
    readonly pan: { readonly x: number; readonly y: number };
  } | null>(null);
  const wheelRemainder = useRef<{
    x: number; y: number; at: number; clientX: number; clientY: number; mode: number;
  } | null>(null);
  const lastRemotePoint = useRef<MirrorVideoPoint | null>(null);
  const relativePending = useRef({ x: 0, y: 0 });
  const lastRelativeMoveAt = useRef(0);
  const touchScrollPending = useRef({ x: 0, y: 0 });
  const lastTouchScrollAt = useRef(0);
  const touchLongPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inspectorPanelId = useId();
  const catalog = useMemo(() => {
    const displays = sources.isError ? [] : sources.data?.sources ?? [];
    if (!includeWindows || !online || windows.isError || !windows.data) return displays;
    return [...displays, ...windows.data.sources.filter((entry) => entry.source.kind === "window")];
  }, [includeWindows, online, sources.data, sources.isError, windows.data, windows.isError]);
  const source = catalog.find((entry) => displaySelection(scope.accountId, entry) === selection?.key);
  const selected = source ? mirrorSourceKey(source) : selection?.key ?? "";
  const binding = online && readable && source ? source : null;
  const effectiveVideoProfile = qualityMode === "auto" ? adaptiveProfile : qualityMode;
  const video = useMirrorQualityHandoff(scope, binding, retry, effectiveVideoProfile);
  const inputSource = binding
    ? JSON.stringify([mirrorSourceKey(binding), binding.resource.uid, binding.geometryRevision])
    : null;
  const control = useMirrorControl(
    scope,
    online && interactive,
    video.state === "streaming" ? inputSource : null,
    video.sessionId,
  );
  const sourceLost =
    video.reason === "source_gone" ||
    video.reason === "stale_generation" ||
    video.reason === "source_unavailable" ||
    video.reason === "no-display";

  const previousDaemon = useRef(runtime.daemon_id);
  useEffect(() => {
    const replaced = previousDaemon.current && previousDaemon.current !== runtime.daemon_id;
    previousDaemon.current = runtime.daemon_id;
    if (online && readable && (sourceLost || replaced)) void refreshSources({ cancelRefetch: false });
  }, [online, readable, refreshSources, runtime.daemon_id, sourceLost]);

  useEffect(() => {
    setQualityMode(parseMirrorQualityMode(defaultStorage.getItem(qualityStorageKey)));
    setAdaptiveProfile("smooth");
  }, [qualityStorageKey]);

  useEffect(() => {
    const targetQuality = video.quality ?? video.metadata?.quality;
    const sample = video.statistics;
    if (!binding || qualityMode !== "auto" || video.state !== "streaming" || video.pendingProfile || !sample || !targetQuality) {
      adaptiveCandidate.current = null;
      return;
    }
    const previous = adaptiveCandidate.current;
    if (previous?.sample === sample) return;
    const next = selectAdaptiveVideoProfile({
      current: adaptiveProfile,
      roundTripTimeMs: sample.roundTripTimeMs,
      packetLossPercent: sample.packetLossPercent,
      framesPerSecond: sample.framesPerSecond,
      receivedFramesPerSecond: sample.receivedFramesPerSecond,
      targetFramesPerSecond: targetQuality.fps,
    });
    const samples = previous?.profile === next ? previous.samples + 1 : 1;
    adaptiveCandidate.current = { sample, profile: next, samples };
    if (next === adaptiveProfile) return;
    // Only sustained observations justify opening a replacement viewer.
    if (samples >= 3) setAdaptiveProfile(next);
  }, [adaptiveProfile, binding, qualityMode, video.metadata?.quality, video.pendingProfile, video.quality, video.state, video.statistics]);

  useEffect(() => {
    if (video.retryAt === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [video.retryAt]);

  useEffect(() => {
    if (selection || !online || !readable || !sources.isSuccess) return;
    const primary = catalog.find((entry) => entry.primary) ?? catalog.find((entry) => entry.source.kind !== "window");
    if (primary) setSelection({ key: displaySelection(scope.accountId, primary) });
  }, [catalog, online, readable, scope.accountId, selection, sources.isSuccess]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const isFullscreen = document.fullscreenElement === surfaceRef.current;
      setFullscreen(isFullscreen);
      if (isFullscreen) setAgentOverlayOpen(true);
      setFullscreenInspectorOpen(false);
      setFullscreenViewMode("fit");
      setFullscreenZoom(1);
      setFullscreenPan({ x: 0, y: 0 });
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () =>
      document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const toggleFullscreen = async () => {
    const surface = surfaceRef.current;
    if (!surface || typeof document === "undefined") return;
    try {
      if (document.fullscreenElement === surface) {
        await document.exitFullscreen();
      } else if (fullscreen) {
        setFullscreen(false);
      } else if (surface.requestFullscreen) {
        await surface.requestFullscreen();
      } else {
        setFullscreen(true);
      }
    } catch (error) {
      if (error instanceof TypeError || error instanceof DOMException) setFullscreen(true);
      else throw error;
    }
  };

  const reason =
    video.reason ?? vscreenErrorReason(sources.error);
  const status = !readable
    ? t(($) => $.vscreen.access_denied)
    : !online || reason === "daemon_unavailable" || reason === "offline"
      ? t(($) => $.vscreen.offline)
      : reason === "permission_denied" ||
          reason === "permission-denied"
        ? t(($) => $.vscreen.permission_denied)
        : reason === "native_unavailable" ||
            reason === "capture-unavailable" ||
            reason === "capture_unavailable"
          ? t(($) => $.vscreen.capture_unavailable)
          : reason === "upgrade_required"
            ? t(($) => $.vscreen.upgrade)
            : (selected && !source) ||
                reason === "source_gone" ||
                reason === "source_unavailable" ||
                reason === "no-display"
              ? t(($) => $.vscreen.source_gone)
              : sources.isPending || (video.state === "preparing" && !video.reconnecting)
                ? t(($) => $.vscreen.preparing)
                : video.reconnecting
                  ? t(($) => $.vscreen.reconnecting)
                  : sources.isError || video.state === "failed"
                    ? t(($) => $.vscreen.failed)
                    : catalog.length === 0
                      ? t(($) => $.vscreen.empty)
                      : !selected
                        ? t(($) => $.vscreen.choose_source)
                        : video.state === "streaming"
                          ? t(($) => $.vscreen.streaming)
                          : video.state === "decoding"
                            ? t(($) => $.vscreen.waiting_for_frame)
                            : t(($) => $.vscreen.negotiating);
  const label = runtimeDisplayLabel(runtime);
  const quality = video.quality ?? video.metadata?.quality;
  const statistics = video.statistics;
  const decodedSize = video.state === "streaming"
    ? resolution ?? (statistics?.decodedWidth && statistics.decodedHeight
      ? `${statistics.decodedWidth} × ${statistics.decodedHeight}`
      : null)
    : null;
  const qualityName = (mode: MirrorQualityMode) => t(($) => $.vscreen[`quality_${mode}`]);
  const qualityOptions = mirrorQualityModes.map((mode) => (
    <option key={mode} value={mode}>{qualityName(mode)}</option>
  ));
  const target = video.failedProfile ?? video.pendingProfile;
  const limitedQuality = quality && (
    (video.activeProfile === "text" && quality.maxLevelIdc < 50) ||
    (qualityMode === "clear" && video.activeProfile === "clear" && quality.maxLevelIdc < 40 &&
      source && (source.width > 1280 || source.height > 720))
  );
  const qualityNotice = target
    ? t(($) => $.vscreen[video.failedProfile ? "quality_failed" : video.handoffSlow ? "quality_slow" : "quality_switching"], {
        quality: qualityName(target),
      })
    : limitedQuality ? t(($) => $.vscreen.quality_fallback, { quality: qualityName(video.activeProfile) }) : null;
  const measuredStats = [
    decodedSize,
    statistics?.framesPerSecond == null ? null : `${Math.round(statistics.framesPerSecond)} FPS`,
    statistics?.bitsPerSecond === null ||
    statistics?.bitsPerSecond === undefined
      ? null
      : `${(statistics.bitsPerSecond / 1_000_000).toFixed(1)} Mbps`,
    statistics?.roundTripTimeMs === null ||
    statistics?.roundTripTimeMs === undefined
      ? null
      : `${Math.round(statistics.roundTripTimeMs)} ms RTT`,
    statistics?.packetLossPercent === null ||
    statistics?.packetLossPercent === undefined
      ? null
      : `${statistics.packetLossPercent.toFixed(1)}% loss`,
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");
  const mediaRoute = statistics?.candidateType === "relay"
    ? t(($) => $.vscreen.media_relay)
    : statistics?.candidateType ? t(($) => $.vscreen.media_direct) : "—";
  const networkHealth =
    statistics?.roundTripTimeMs === undefined ||
    statistics.roundTripTimeMs === null
      ? "unknown"
      : statistics.roundTripTimeMs <= 80 &&
          (statistics.packetLossPercent ?? 0) < 1
        ? "good"
        : statistics.roundTripTimeMs <= 180 &&
            (statistics.packetLossPercent ?? 0) < 3
          ? "fair"
          : "poor";
  const retrySeconds = video.retryAt === null
    ? null
    : Math.max(0, Math.ceil((video.retryAt - now) / 1_000));
  const selectedIndex = catalog.findIndex(
    (entry) => mirrorSourceKey(entry) === selected,
  );
  const sourceLabel = source?.name.trim() || (selectedIndex >= 0 ? String(selectedIndex + 1) : "—");
  const connectionStage = mirrorConnectionStage({
    readable,
    online,
    sourcesPending: sources.isPending,
    hasSource: !!source,
    videoState: video.state,
    reason,
  });
  const resetView = () => {
    setViewMode("fit");
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };
  const adjustZoom = (next: number) => {
    setViewMode("actual");
    setZoom(Math.min(4, Math.max(0.25, next)));
  };
  const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (controlling) return;
    if (zoom <= 1 && viewMode !== "actual") return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
  };
  const movePan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setPan({
      x: drag.current.panX + event.clientX - drag.current.x,
      y: drag.current.panY + event.clientY - drag.current.y,
    });
  };
  const endPan = () => {
    drag.current = null;
  };
  const updateQualityMode = (next: MirrorQualityMode) => {
    if (next === "auto" && qualityMode !== "auto") {
      setAdaptiveProfile(qualityMode === "text" ? "clear" : qualityMode);
    }
    setQualityMode(next);
    defaultStorage.setItem(qualityStorageKey, next);
  };
  const controlState = interactive ? control.status?.state ?? "view_only" : "view_only";
  const canManageControl =
    runtime.owner_id === scope.accountId ||
    role === "owner" ||
    role === "admin";
  const hasControl = controlState === "controlling";
  const viewing = !!binding && video.state === "streaming";
  const controlling = hasControl && viewing;
  const canRequestControl = interactive && viewing && !control.pending &&
    (control.status?.state === "view_only" || control.status?.state === "ended");
  const deckEnabled = !!video.stream && !!binding && (!compact || fullscreen);
  const compactDeck = deckEnabled && !deckLayout.roomy;
  const live = status === t(($) => $.vscreen.streaming);
  const aiPanelOpen = inspectorOpen ? inspectorTab === "ai" : !compactDeck && agentOverlayOpen;
  const renderControlAction = (overlay: boolean) => {
    if (windowSelected) return <span className="px-1 text-caption">{t(($) => $.vscreen.view_only)}</span>;
    const overlayClass = "text-white hover:bg-white/15 hover:text-white";
    if (hasControl) {
      return (
        <Button size="xs" disabled={control.pending} variant={overlay ? "ghost" : "outline"} className={overlay ? overlayClass : "shrink-0"} onClick={() => void control.stop()}>
          <Square aria-hidden="true" />
          {t(($) => $.vscreen.stop_control)}
        </Button>
      );
    }
    if (controlState === "other_controller" && canManageControl) {
      return (
        <Button size="xs" variant={overlay ? "ghost" : "destructive"} className={overlay ? overlayClass : "shrink-0"} disabled={control.pending} onClick={() => void control.stop()}>
          <Square aria-hidden="true" />
          {t(($) => $.vscreen.take_back_control)}
        </Button>
      );
    }
    return (
      <Button size="xs" variant={overlay ? "ghost" : "secondary"} className={overlay ? overlayClass : "shrink-0"} disabled={!canRequestControl} onClick={() => void control.request()}>
        <MousePointer2 aria-hidden="true" />
        {t(($) => $.vscreen.request_control)}
      </Button>
    );
  };
  const setPlatformKeyboardCapture = platform.setKeyboardCapture;
  useEffect(() => {
    if (!fullscreen || !controlling || !videoFocused || !setPlatformKeyboardCapture) return;
    setPlatformKeyboardCapture(true);
    return () => setPlatformKeyboardCapture(false);
  }, [fullscreen, controlling, videoFocused, setPlatformKeyboardCapture]);
  const stopControl = control.stop;
  useEffect(() => {
    if (!controlling) return;
    const releaseOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setCaptureKeyboard(false);
      void stopControl();
    };
    window.addEventListener("keydown", releaseOnEscape);
    return () => window.removeEventListener("keydown", releaseOnEscape);
  }, [controlling, stopControl]);
  const controlLabel = (() => {
    switch (controlState) {
      case "view_only":
        return t(($) => $.vscreen.view_only);
      case "waiting_for_approval":
        return t(($) => $.vscreen.waiting_for_approval);
      case "approval_pending":
        return t(($) => $.vscreen.approval_pending);
      case "controlling":
        return t(($) => $.vscreen.you_are_controlling);
      case "other_controller":
        return t(($) => $.vscreen.other_controller);
      case "ended":
        return t(($) => $.vscreen.control_ended);
      default:
        return assertNever(controlState);
    }
  })();
  const controlBadgeLabel =
    controlState === "other_controller" && control.status?.controllerId
      ? t(($) => $.vscreen.controller_source, {
          id: control.status?.controllerId.slice(0, 12),
          source: sourceLabel,
        })
      : controlLabel;
  const dismissGestureHint = () => {
    setGestureHintVisible(false);
    defaultStorage.setItem(gestureHintKey, "dismissed");
  };
  const liveInput = useRef<(() => void) | null>(null);
  const inputEpochs = useRef({ click: 0, clipboard: 0 });
  const inputOwner = JSON.stringify([
    scope.backendIdentity, scope.accountId, scope.workspaceId, scope.runtimeId,
    inputSource, controlling, controlling ? control.status?.controlId : null,
  ]);
  // A replacement lease can arrive without an intermediate view-only render.
  // Clear local interaction state before the replacement can receive events.
  useLayoutEffect(() => {
    setClipboardText("");
    setClipboardStatus("idle");
    setCaptureKeyboard(false);
    setVideoFocused(false);
    const activeTouches = touches.current;
    const epochs = inputEpochs.current;
    return () => {
      epochs.click++;
      epochs.clipboard++;
      if (touchLongPressTimer.current !== null) clearTimeout(touchLongPressTimer.current);
      touchLongPressTimer.current = null;
      drag.current = null;
      remoteGesture.current = null;
      activeTouches.clear();
      pinch.current = null;
      wheelRemainder.current = null;
      lastRemotePoint.current = null;
      relativePending.current = { x: 0, y: 0 };
      lastRelativeMoveAt.current = 0;
      touchScrollPending.current = { x: 0, y: 0 };
      lastTouchScrollAt.current = 0;
    };
  }, [inputOwner]);
  const remoteSource = binding?.source;
  const sendRemoteInput = async (
    input: Omit<import("@multica/core/types").AgentDesktopControlInput, "source">,
  ) => {
    if (!remoteSource || !controlling) return null;
    return input.upload ? control.send({ source: remoteSource, ...input }, video.sessionId) : control.send({ source: remoteSource, ...input });
  };
  const clearTouchLongPress = () => {
    if (touchLongPressTimer.current) clearTimeout(touchLongPressTimer.current);
    touchLongPressTimer.current = null;
  };
  const flushTouchScroll = (final = false) => {
    const pending = touchScrollPending.current;
    // The daemon accepts whole wheel lines. Keep fractional travel until
    // the next frame instead of sending an invalid fractional request.
    const lines = (value: number) => final ? Math.sign(value) * Math.round(Math.abs(value)) : Math.trunc(value);
    const dx = lines(pending.x);
    const dy = lines(pending.y);
    touchScrollPending.current = final ? { x: 0, y: 0 } : { x: pending.x - dx, y: pending.y - dy };
    if (!dx && !dy) return;
    void sendRemoteInput({
      action: "scroll",
      x: lastRemotePoint.current?.x ?? 0,
      y: lastRemotePoint.current?.y ?? 0,
      dx: dx || 0,
      dy: dy || 0,
    });
  };
  const releaseHeldPointer = () => {
    const point = lastRemotePoint.current;
    if (!point) return;
    void sendRemoteInput({
      action: "mouse_up",
      x: point.x,
      y: point.y,
      button: "left",
    });
  };
  const remotePointerDown = (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => {
    if (!controlling) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus();
    if (event.pointerType === "mouse" && event.button === 0) setCaptureKeyboard(true);
    if (event.pointerType === "touch") {
      touches.current.set(event.pointerId, { x: point.x, y: point.y });
      if (touches.current.size >= 2) {
        clearTouchLongPress();
        if (remoteGesture.current?.sentDown) releaseHeldPointer();
        remoteGesture.current = null;
        touchScrollPending.current = { x: 0, y: 0 };
        const [first, second] = [...touches.current.values()];
        if (first && second) {
          pinch.current = {
            distance: Math.hypot(second.x - first.x, second.y - first.y),
            zoom,
            center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
            pan,
          };
        }
        return;
      }
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    remoteGesture.current = {
      pointerId: event.pointerId,
      start: point,
      last: point,
      moved: false,
      sentDown: pointerMode === "relative",
      longPress: false,
    };
    relativePending.current = { x: 0, y: 0 };
    lastRelativeMoveAt.current = 0;
    touchScrollPending.current = { x: 0, y: 0 };
    lastTouchScrollAt.current = 0;
    lastRemotePoint.current = point;
    if (event.pointerType === "touch") {
      clearTouchLongPress();
      const pointerId = event.pointerId;
      touchLongPressTimer.current = setTimeout(() => {
        touchLongPressTimer.current = null;
        const gesture = remoteGesture.current;
        if (gesture?.pointerId === pointerId && !gesture.moved) {
          gesture.longPress = true;
        }
      }, 400);
    }
    if (pointerMode === "relative") {
      void sendRemoteInput({ action: "mouse_down", x: point.x, y: point.y, button: "left" });
    }
  };
  const remotePointerMove = (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => {
    if (!controlling) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.pointerType === "touch" && touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, { x: point.x, y: point.y });
      if (touches.current.size >= 2 && pinch.current) {
        const [first, second] = [...touches.current.values()];
        if (first && second) {
          const distance = Math.hypot(second.x - first.x, second.y - first.y);
          const center = {
            x: (first.x + second.x) / 2,
            y: (first.y + second.y) / 2,
          };
          setZoom(Math.min(4, Math.max(0.25, pinch.current.zoom * (distance / Math.max(0.001, pinch.current.distance)))));
          setPan({
            x: pinch.current.pan.x + (center.x - pinch.current.center.x) * 1200,
            y: pinch.current.pan.y + (center.y - pinch.current.center.y) * 800,
          });
        }
        return;
      }
    }
    const gesture = remoteGesture.current;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      if (
        fullscreen && pointerMode === "absolute" &&
        event.pointerType === "mouse" && event.buttons === 0
      ) {
        void sendRemoteInput({ action: "move", x: point.x, y: point.y });
      }
      return;
    }
    const dx = point.x - gesture.last.x;
    const dy = point.y - gesture.last.y;
    const moved =
      Math.abs(point.x - gesture.start.x) > 0.006 ||
      Math.abs(point.y - gesture.start.y) > 0.006;
    if (moved && !gesture.longPress) clearTouchLongPress();
    if (moved) {
      gesture.moved = true;
    }
    gesture.last = point;
    lastRemotePoint.current = point;
    if (event.pointerType === "touch" && !gesture.longPress) {
      touchScrollPending.current = {
        x: touchScrollPending.current.x - dx * 12,
        y: touchScrollPending.current.y - dy * 12,
      };
      const currentTime = Date.now();
      if (currentTime - lastTouchScrollAt.current >= 45) {
        lastTouchScrollAt.current = currentTime;
        flushTouchScroll();
      }
    } else if (pointerMode === "relative" && gesture.sentDown && (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001)) {
      relativePending.current = {
        x: relativePending.current.x + dx,
        y: relativePending.current.y + dy,
      };
      const currentTime = Date.now();
      if (currentTime - lastRelativeMoveAt.current >= 45) {
        lastRelativeMoveAt.current = currentTime;
        const pending = relativePending.current;
        relativePending.current = { x: 0, y: 0 };
        void sendRemoteInput({ action: "move_relative", x: pending.x, y: pending.y });
      }
    }
  };
  const remotePointerUp = (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => {
    clearTouchLongPress();
    touches.current.delete(event.pointerId);
    if (touches.current.size < 2) pinch.current = null;
    if (!controlling) return;
    event.preventDefault();
    event.stopPropagation();
    const gesture = remoteGesture.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    remoteGesture.current = null;
    lastRemotePoint.current = point;
    if (event.pointerType === "touch" && !gesture.longPress) {
      flushTouchScroll(true);
      if (gesture.moved) return;
    }
    if (pointerMode === "relative" && gesture.sentDown) {
      void (async () => {
        const pending = relativePending.current;
        relativePending.current = { x: 0, y: 0 };
        if (pending.x || pending.y) {
          await sendRemoteInput({ action: "move_relative", x: pending.x, y: pending.y });
        }
        await sendRemoteInput({ action: "mouse_up", x: point.x, y: point.y, button: "left" });
      })();
    } else if (gesture.moved) {
      void sendRemoteInput({
        action: "drag",
        x: gesture.start.x,
        y: gesture.start.y,
        x2: point.x,
        y2: point.y,
        button: "left",
      });
    } else {
      const epoch = ++inputEpochs.current.click;
      const element = event.currentTarget;
      void sendRemoteInput({
        action: event.button === 2 ? "right_click" : "click",
        x: point.x,
        y: point.y,
        button: event.button === 2 ? "right" : "left",
      }).then(result => {
        if (epoch !== inputEpochs.current.click || document.activeElement !== element) return;
        if (result?.textTarget) liveInput.current?.();
      });
    }
  };
  const remotePointerCancel = (event: ReactPointerEvent<HTMLVideoElement>) => {
    clearTouchLongPress();
    touches.current.delete(event.pointerId);
    pinch.current = null;
    const gesture = remoteGesture.current;
    if (gesture?.pointerId !== event.pointerId) return;
    remoteGesture.current = null;
    touchScrollPending.current = { x: 0, y: 0 };
    relativePending.current = { x: 0, y: 0 };
    if (gesture?.sentDown && lastRemotePoint.current) {
      releaseHeldPointer();
    }
  };
  const remoteWheel = (point: MirrorVideoPoint, event: WheelEvent) => {
    if (!controlling) return;
    event.preventDefault();
    event.stopPropagation();
    // Trackpads emit many sub-line samples. Keep their fractions for one
    // stroke only, without a previous direction or target delaying a turn.
    const { timeStamp: at, clientX, clientY, deltaMode: mode } = event;
    const last = wheelRemainder.current;
    const sameStroke = last && last.mode === mode && at >= last.at && at - last.at < 180 &&
      Math.hypot(last.clientX - clientX, last.clientY - clientY) < 4;
    const scale = mode === WheelEvent.DOM_DELTA_PIXEL ? 1 / 40 : mode === WheelEvent.DOM_DELTA_PAGE ? 20 : 1;
    const accumulate = (previous: number, delta: number) =>
      (sameStroke && previous * delta >= 0 ? previous : 0) + delta * scale;
    const x = accumulate(last?.x ?? 0, event.deltaX);
    const y = accumulate(last?.y ?? 0, -event.deltaY);
    const dx = Math.trunc(x) || 0;
    const dy = Math.trunc(y) || 0;
    wheelRemainder.current = { x: x - dx, y: y - dy, at, clientX, clientY, mode };
    if (dx || dy) {
      void sendRemoteInput({
        action: "scroll",
        x: point.x,
        y: point.y,
        dx: Math.max(-200, Math.min(200, dx)),
        dy: Math.max(-200, Math.min(200, dy)),
      });
    }
  };
  const remoteKeyDown = (event: ReactKeyboardEvent<HTMLVideoElement>) => {
    if ((!captureKeyboard && !fullscreen) || !controlling || event.key === "Escape") return;
    const combo = remoteKeyCombo(event.nativeEvent);
    if (!combo) return;
    event.preventDefault();
    event.stopPropagation();
    void sendRemoteInput({ action: "press", key: combo });
  };
  const pushBrowserClipboard = async () => {
    if (!controlling) return;
    const epoch = ++inputEpochs.current.clipboard;
    setClipboardStatus("pushing");
    try {
      const text = await navigator.clipboard.readText();
      if (epoch !== inputEpochs.current.clipboard) return;
      const sent = await sendRemoteInput({ action: "clipboard_set", text });
      if (epoch === inputEpochs.current.clipboard) setClipboardStatus(sent ? "done" : "error");
    } catch (reason) {
      if (epoch !== inputEpochs.current.clipboard) return;
      if (reason instanceof Error) setClipboardStatus("error");
      else throw reason;
    }
  };
  const pullRemoteClipboard = async () => {
    if (!controlling) return;
    const epoch = ++inputEpochs.current.clipboard;
    setClipboardStatus("pulling");
    try {
      const result = await sendRemoteInput({ action: "clipboard_get" });
      if (epoch !== inputEpochs.current.clipboard) return;
      if (!result || result.clipboard === null) {
        setClipboardStatus("error");
        return;
      }
      setClipboardText(result.clipboard);
      await navigator.clipboard.writeText(result.clipboard);
      if (epoch === inputEpochs.current.clipboard) setClipboardStatus("done");
    } catch (reason) {
      if (epoch !== inputEpochs.current.clipboard) return;
      if (reason instanceof Error) setClipboardStatus("error");
      else throw reason;
    }
  };
  const agentComposer = useMirrorAgentComposer({
    enabled: online && interactive,
    scope,
    binding: interactive ? binding : null,
    sourceLabel,
    runtimeLabel: label,
  });
  const updateInspectorOpen = (open: boolean) => {
    if (interactive) {
      if (open) setInspectorTab("ai");
      else setAgentOverlayOpen(true);
    }
    setInspectorOpen(open);
  };

  const inspectorTabs = [
    ["ai", t(($) => $.vscreen.tab_ai), Sparkles],
    ["session", t(($) => $.vscreen.tab_session), Wifi],
    ["display", t(($) => $.vscreen.tab_display), Monitor],
    ["control", t(($) => $.vscreen.tab_control), MousePointer2],
    ["takeover", t(($) => $.vscreen.tab_takeover), UserRound],
    ["diagnostics", t(($) => $.vscreen.tab_diagnostics), Gauge],
  ] as const;
  const visibleInspectorTabs = interactive ? inspectorTabs : inspectorTabs.filter(([id]) =>
    id !== "ai" && id !== "control" && id !== "takeover");
  const handleInspectorTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentIndex: number,
  ) => {
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? visibleInspectorTabs.length - 1
        : event.key === "ArrowRight"
          ? (currentIndex + 1) % visibleInspectorTabs.length
          : event.key === "ArrowLeft"
            ? (currentIndex - 1 + visibleInspectorTabs.length) % visibleInspectorTabs.length
            : -1;
    if (nextIndex < 0) return;
    event.preventDefault();
    setInspectorTab(visibleInspectorTabs[nextIndex]?.[0] ?? "session");
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      .item(nextIndex)
      .focus();
  };

  const stages = [
    t(($) => $.vscreen.stage_permission),
    t(($) => $.vscreen.stage_daemon),
    t(($) => $.vscreen.stage_session),
    t(($) => $.vscreen.stage_ice),
    t(($) => $.vscreen.stage_decode),
    t(($) => $.vscreen.stage_streaming),
  ] as const;
  const inspector = (
    <aside
      className={`${fullscreen ? "absolute top-[calc(env(safe-area-inset-top)+3rem)] bottom-[calc(env(safe-area-inset-bottom)+3rem)] right-[calc(env(safe-area-inset-right)+0.5rem)] z-30 w-[min(19rem,calc(100%-1rem))] rounded-lg border shadow-floating" : compact ? "absolute inset-x-0 bottom-0 z-30 h-[min(76dvh,36rem)] w-full rounded-t-2xl border-t pb-[env(safe-area-inset-bottom)] shadow-floating" : "absolute inset-x-0 bottom-0 z-30 h-[min(72dvh,34rem)] rounded-t-2xl border-t pb-[env(safe-area-inset-bottom)] shadow-floating lg:static lg:h-auto lg:rounded-none lg:border-l lg:border-t-0 lg:pb-0 lg:shadow-none"} flex min-h-0 flex-col overflow-hidden bg-card`}
      aria-label={t(($) => $.vscreen.inspector)}
    >
      {!fullscreen && <div className="mx-auto mt-1 h-1 w-10 shrink-0 rounded-full bg-border lg:hidden" aria-hidden="true" />}
      <div className="grid auto-cols-fr grid-flow-col shrink-0 border-b p-1" role="tablist">
        {visibleInspectorTabs.map(([id, text, Icon], index) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={inspectorTab === id}
            aria-controls={inspectorPanelId}
            tabIndex={inspectorTab === id ? 0 : -1}
            title={text}
            className={`flex flex-col items-center gap-1 rounded-md px-1 py-1.5 text-micro ${inspectorTab === id ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/60"}`}
            onClick={() => setInspectorTab(id)}
            onKeyDown={(event) => handleInspectorTabKeyDown(event, index)}
          >
            <Icon className="size-3.5" aria-hidden="true" />
            <span className="w-full truncate">{text}</span>
          </button>
        ))}
        <button
          type="button"
          className={`${compact || fullscreen ? "" : "lg:hidden"} flex items-center justify-center rounded-md px-2 text-muted-foreground hover:bg-accent`}
          aria-label={t(($) => $.vscreen.close)}
          onClick={() => updateInspectorOpen(false)}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div id={inspectorPanelId} role="tabpanel" className={`min-h-0 flex-1 p-3 text-caption ${inspectorTab === "ai" ? "overflow-hidden" : "overflow-y-auto"}`}>
        {inspectorTab === "ai" && (
          <MirrorAgentOverlay id={agentOverlayId} placement="sidebar" composer={agentComposer} />
        )}
        {inspectorTab === "session" && (
          <div className="space-y-4">
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.connection_status)}</h3>
              <ol className="mt-2 space-y-2">
                {stages.map((stage, index) => {
                  const done = index < connectionStage;
                  const current = index === connectionStage;
                  return (
                    <li key={stage} className="flex items-center gap-2">
                      <span className={`flex size-4 shrink-0 items-center justify-center rounded-full border text-micro ${done ? "border-success bg-success text-success-foreground" : current ? "border-primary text-primary" : "text-muted-foreground"}`}>
                        {done ? "✓" : index + 1}
                      </span>
                      <span className={current ? "font-medium text-foreground" : "text-muted-foreground"}>{stage}</span>
                    </li>
                  );
                })}
              </ol>
            </section>
            {readiness.data && (
              <section>
                <h3 className="font-semibold">{t(($) => $.vscreen.permissions)}</h3>
                <dl className="mt-2 space-y-1">
                  <div className="flex justify-between gap-2"><dt>{t(($) => $.vscreen.permission_screen_recording)}</dt><dd>{readiness.data.permissions.screenRecording}</dd></div>
                  <div className="flex justify-between gap-2"><dt>{t(($) => $.vscreen.permission_accessibility)}</dt><dd>{readiness.data.permissions.accessibility}</dd></div>
                  <div className="flex justify-between gap-2"><dt>{t(($) => $.vscreen.permission_automation)}</dt><dd>{readiness.data.permissions.automation}</dd></div>
                </dl>
                <Button
                  className="mt-2"
                  size="xs"
                  variant="outline"
                  onClick={async () => {
                    await getApi().vscreen(scope).openAgentDesktopPermissionGuide();
                    await readiness.refetch();
                  }}
                >
                  {t(($) => $.vscreen.open_permission_settings)}
                </Button>
              </section>
            )}
            {video.reconnecting && video.retryAt !== null && (
              <section className="rounded-md border border-warning/40 bg-warning/5 p-2">
                <p>{t(($) => $.vscreen.reconnect_countdown, {
                  count: retrySeconds ?? 0,
                  attempt: video.retryAttempt,
                })}</p>
                <div className="mt-2 flex gap-1">
                  <Button size="xs" onClick={() => { void refreshSources(); video.retryNow(); }}>
                    {t(($) => $.vscreen.retry_now)}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={video.cancelAutoRetry}>
                    {t(($) => $.vscreen.cancel_reconnect)}
                  </Button>
                </div>
              </section>
            )}
            {!live && (
              <section className="rounded-md border bg-muted/20 p-2">
                <p className="font-medium">{t(($) => $.vscreen.next_step)}</p>
                <p className="mt-1 text-muted-foreground">{status}</p>
                <Button className="mt-2" size="xs" variant="outline" onClick={() => { void refreshSources(); video.retryNow(); }}>
                  {t(($) => $.vscreen.retry)}
                </Button>
              </section>
            )}
          </div>
        )}
        {inspectorTab === "display" && (
          <div className="space-y-4">
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.current_source)}</h3>
              <p className="mt-1 break-words">{sourceLabel}</p>
              <p className="text-muted-foreground">
                {source ? `${source.width} × ${source.height} · ${Math.round(source.scale * 100)}%` : t(($) => $.vscreen.choose_source)}
              </p>
            </section>
            <section>
              <h3 className="mb-2 font-semibold">{t(($) => $.vscreen.view)}</h3>
              <div className="grid grid-cols-3 gap-1">
                {([
                  ["fit", t(($) => $.vscreen.view_fit)],
                  ["actual", t(($) => $.vscreen.view_actual)],
                  ["fill", t(($) => $.vscreen.view_fill)],
                ] as const).map(([mode, text]) => (
                  <Button key={mode} size="xs" variant={viewMode === mode ? "secondary" : "outline"} aria-pressed={viewMode === mode} onClick={() => { setViewMode(mode); if (mode === "fit") setZoom(1); setPan({ x: 0, y: 0 }); }}>{text}</Button>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-1">
                <Button size="icon-xs" variant="ghost" aria-label={t(($) => $.vscreen.zoom_out)} onClick={() => adjustZoom(zoom - 0.25)}><ZoomOut aria-hidden="true" /></Button>
                <span className="min-w-14 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
                <Button size="icon-xs" variant="ghost" aria-label={t(($) => $.vscreen.zoom_in)} onClick={() => adjustZoom(zoom + 0.25)}><ZoomIn aria-hidden="true" /></Button>
                <Button size="xs" variant="ghost" onClick={resetView}>{t(($) => $.vscreen.reset_view)}</Button>
              </div>
            </section>
            <section>
              <label className="block font-semibold" htmlFor="mirror-quality">{t(($) => $.vscreen.quality)}</label>
              <select id="mirror-quality" value={qualityMode} onChange={(event) => updateQualityMode(parseMirrorQualityMode(event.target.value))} className="mt-1 h-8 w-full rounded-md border bg-background px-2">
                {qualityOptions}
              </select>
              <p className="mt-1 text-muted-foreground">{t(($) => $.vscreen.quality_hint)}</p>
              {decodedSize && <p className="mt-1 tabular-nums">{t(($) => $.vscreen.decoded_size)} · {decodedSize}</p>}
            </section>
          </div>
        )}
        {inspectorTab === "control" && (
          <div className="space-y-4">
            <section className="rounded-md border p-2">
              <div className="flex items-center gap-2">
                <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
                <h3 className="font-semibold">{controlLabel}</h3>
              </div>
              <p className="mt-1 text-muted-foreground">
                {controlState === "controlling"
                  ? control.leaseSeconds === null
                    ? t(($) => $.vscreen.control_active)
                    : t(($) => $.vscreen.control_lease_remaining, { count: control.leaseSeconds })
                  : controlState === "waiting_for_approval"
                    ? t(($) => $.vscreen.control_waiting_hint)
                    : controlState === "approval_pending"
                      ? t(($) => $.vscreen.control_approval_hint)
                      : controlState === "other_controller"
                        ? t(($) => $.vscreen.control_busy_hint)
                        : controlState === "ended"
                          ? t(($) => $.vscreen.control_ended_hint)
                          : t(($) => $.vscreen.view_only_description)}
              </p>
              {(controlState === "view_only" || controlState === "ended") && (
                <Button
                  className="mt-2"
                  size="sm"
                  variant="outline"
                  disabled={!canRequestControl}
                  onClick={() => void control.request()}
                >
                  {control.pending && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                  {t(($) => $.vscreen.request_control)}
                </Button>
              )}
              {controlState === "waiting_for_approval" && (
                <Button className="mt-2" size="sm" variant="ghost" disabled={control.pending} onClick={() => void control.stop()}>
                  {t(($) => $.vscreen.cancel_control_request)}
                </Button>
              )}
              {controlState === "approval_pending" && control.status?.requestId && (
                <div className="mt-2 flex flex-wrap gap-1">
                  <Button size="sm" disabled={control.pending} onClick={() => void control.approve(control.status?.requestId ?? "")}>
                    {t(($) => $.vscreen.approve_control)}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={control.pending} onClick={() => void control.deny(control.status?.requestId ?? "")}>
                    {t(($) => $.vscreen.deny_control)}
                  </Button>
                </div>
              )}
              {controlState === "other_controller" && control.status?.controllerId && (
                <div className="mt-2 space-y-2">
                  <p className="break-all font-mono text-muted-foreground">
                    {controlBadgeLabel}
                  </p>
                  {canManageControl && (
                    <div>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={control.pending}
                        onClick={() => void control.stop()}
                      >
                        <Square aria-hidden="true" />
                        {t(($) => $.vscreen.take_back_control)}
                      </Button>
                      <p className="mt-1 text-muted-foreground">
                        {t(($) => $.vscreen.take_back_control_hint)}
                      </p>
                    </div>
                  )}
                </div>
              )}
              {control.error && (
                <p role="alert" className="mt-2 text-destructive">{t(($) => $.vscreen.control_failed)}</p>
              )}
            </section>
            <section className={`space-y-2 ${controlling ? "" : "opacity-60"}`}>
              <label className="flex items-start gap-2">
                <Checkbox
                  className="mt-0.5"
                  checked={fullscreen || captureKeyboard}
                  disabled={!controlling || fullscreen}
                  onCheckedChange={(checked) => setCaptureKeyboard(checked)}
                />
                <span><span className="flex items-center gap-1 font-medium"><Keyboard className="size-3.5" />{t(($) => $.vscreen.keyboard_capture)}</span><span className="block text-muted-foreground">{t(($) => $.vscreen.keyboard_capture_hint)}</span></span>
              </label>
              <div className="space-y-1">
                <span className="flex items-center gap-1 font-medium"><Copy className="size-3.5" />{t(($) => $.vscreen.clipboard_sync)}</span>
                <p className="text-muted-foreground">{t(($) => $.vscreen.clipboard_sync_hint)}</p>
                <div className="flex flex-wrap gap-1">
                  <Button size="xs" variant="outline" disabled={!controlling || clipboardStatus === "pushing"} onClick={() => void pushBrowserClipboard()}>
                    {t(($) => $.vscreen.clipboard_browser_to_remote)}
                  </Button>
                  <Button size="xs" variant="outline" disabled={!controlling || clipboardStatus === "pulling"} onClick={() => void pullRemoteClipboard()}>
                    {t(($) => $.vscreen.clipboard_remote_to_browser)}
                  </Button>
                </div>
                {clipboardStatus === "done" && <p className="text-success">{t(($) => $.vscreen.clipboard_done)}</p>}
                {clipboardStatus === "error" && <p role="alert" className="text-destructive">{t(($) => $.vscreen.clipboard_failed)}</p>}
                {clipboardText && <p className="max-h-20 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 p-2 font-mono">{clipboardText}</p>}
              </div>
              <label className="block">
                <span className="font-medium">{t(($) => $.vscreen.pointer_mode)}</span>
                <select
                  value={pointerMode}
                  disabled={!controlling}
                  onChange={(event) => setPointerMode(event.target.value === "relative" ? "relative" : "absolute")}
                  className="mt-1 h-8 w-full rounded-md border bg-background px-2"
                >
                  <option value="absolute">{t(($) => $.vscreen.pointer_absolute)}</option>
                  <option value="relative">{t(($) => $.vscreen.pointer_relative)}</option>
                </select>
                <span className="mt-1 block text-muted-foreground">{t(($) => $.vscreen.pointer_mode_hint)}</span>
              </label>
            </section>
            <section className="rounded-md border border-destructive/40 bg-destructive/5 p-2">
              <p className="font-medium">{t(($) => $.vscreen.emergency_stop)}</p>
              <p className="mt-1 text-muted-foreground">{t(($) => $.vscreen.emergency_stop_hint)}</p>
              <Button
                className="mt-2"
                size="sm"
                variant="destructive"
                disabled={!hasControl || control.pending}
                onClick={() => void control.stop()}
              >
                <Square aria-hidden="true" />
                {t(($) => $.vscreen.emergency_stop)}
              </Button>
            </section>
          </div>
        )}
        {inspectorTab === "takeover" && (
          <div className="space-y-4">
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.takeover)}</h3>
              <p className="mt-1 text-muted-foreground">{t(($) => $.vscreen.takeover_hint)}</p>
            </section>
            <dl className="space-y-2">
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.control_status)}</dt><dd className="font-medium">{controlLabel}</dd></div>
              {control.status?.leaseExpiresAt && (
                <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.lease_expires)}</dt><dd className="break-all font-mono">{control.status.leaseExpiresAt}</dd></div>
              )}
              {control.status?.leaseMaxExpiresAt && (
                <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.lease_max_expires)}</dt><dd className="break-all font-mono">{control.status.leaseMaxExpiresAt}</dd></div>
              )}
            </dl>
            {hasControl && (
              <Button size="sm" variant="outline" disabled={control.pending} onClick={() => void control.stop()}>
                <LogOut aria-hidden="true" />
                {t(($) => $.vscreen.release_to_agent)}
              </Button>
            )}
            {controlState === "other_controller" && canManageControl && (
              <Button size="sm" variant="destructive" disabled={control.pending} onClick={() => void control.stop()}>
                <Square aria-hidden="true" />
                {t(($) => $.vscreen.take_back_control)}
              </Button>
            )}
          </div>
        )}
        {inspectorTab === "diagnostics" && (
          <div className="space-y-3">
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.network_quality)}</h3>
              <p className="mt-1">
                {networkHealth === "good"
                  ? t(($) => $.vscreen.network_good)
                  : networkHealth === "fair"
                    ? t(($) => $.vscreen.network_fair)
                    : networkHealth === "poor"
                      ? t(($) => $.vscreen.network_poor)
                      : t(($) => $.vscreen.measuring)}
              </p>
            </section>
            <dl className="grid grid-cols-2 gap-2">
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">FPS</dt><dd className="text-body font-medium tabular-nums">{statistics?.framesPerSecond == null ? "—" : Math.round(statistics.framesPerSecond)}</dd></div>
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.mbps)}</dt><dd className="text-body font-medium tabular-nums">{statistics?.bitsPerSecond == null ? "—" : (statistics.bitsPerSecond / 1_000_000).toFixed(1)}</dd></div>
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.rtt)}</dt><dd className="text-body font-medium tabular-nums">{statistics?.roundTripTimeMs == null ? "—" : t(($) => $.vscreen.milliseconds, { value: Math.round(statistics.roundTripTimeMs) })}</dd></div>
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.packet_loss)}</dt><dd className="text-body font-medium tabular-nums">{statistics?.packetLossPercent == null ? "—" : `${statistics.packetLossPercent.toFixed(1)}%`}</dd></div>
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.candidate_type)}</dt><dd className="text-body font-medium">{statistics?.candidateType ?? "—"}</dd></div>
              <div className="rounded-md border p-2"><dt className="text-muted-foreground">{t(($) => $.vscreen.jitter)}</dt><dd className="text-body font-medium tabular-nums">{statistics?.jitterMs == null ? "—" : t(($) => $.vscreen.milliseconds, { value: Math.round(statistics.jitterMs) })}</dd></div>
            </dl>
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.media_path)}</h3>
              <p className="mt-1">{mediaRoute}</p>
              <p className="text-muted-foreground">{t(($) => $.vscreen.system_egress_unknown)}</p>
            </section>
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.decoded_size)}</h3>
              <p className="mt-1 tabular-nums">{decodedSize ?? "—"}</p>
              <dl className="mt-1 space-y-1 text-muted-foreground">
                {([
                  ["session_time", video.sessionMs],
                  ["connection_time", video.connectedMs],
                  ["first_frame_time", video.firstFrameMs],
                ] as const).map(([key, value]) => value == null ? null : (
                  <div key={key} className="flex flex-wrap justify-between gap-x-2">
                    <dt>{t(($) => $.vscreen[key])}</dt>
                    <dd className="tabular-nums">{t(($) => $.vscreen.milliseconds, { value })}</dd>
                  </div>
                ))}
              </dl>
            </section>
            <section>
              <h3 className="font-semibold">{t(($) => $.vscreen.negotiated_quality)}</h3>
              <p className="mt-1 text-muted-foreground">{quality ? `${quality.width} × ${quality.height} · ${quality.fps} FPS · ${(quality.bitrate / 1_000_000).toFixed(1)} Mbps` : t(($) => $.vscreen.measuring)}</p>
            </section>
            {platform.networkDiagnostics}
          </div>
        )}
      </div>
    </aside>
  );

  return (
    <section
      ref={surfaceRef}
      aria-label={t(($) => $.mirror.frame_label)}
      className={`min-h-0 overflow-hidden bg-card ${fullscreen ? "fixed inset-0 z-50 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] block h-dvh w-dvw" : `relative h-full rounded-lg border ${compact ? "flex" : `grid ${inspectorOpen ? "lg:grid-cols-[minmax(0,1fr)_20rem]" : ""}`}`}`}
      data-fullscreen={fullscreen ? "true" : "false"}
    >
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        <p className="sr-only" role="status" aria-live="polite">{live && controlState !== "view_only" ? `${t(($) => $.vscreen.stage_streaming)} · ${controlBadgeLabel}` : status}</p>
        <div className={`flex shrink-0 items-center bg-card [-webkit-app-region:no-drag] ${fullscreen && !compactDeck ? "absolute right-[calc(env(safe-area-inset-right)+0.5rem)] top-[calc(env(safe-area-inset-top)+0.5rem)] z-40 max-w-[calc(100%-1rem)] gap-1 rounded-lg border p-0.5" : "flex-wrap gap-2 border-b p-2"}`}>
          {!live && (
            <span className={`${fullscreen ? "hidden" : "flex"} items-center gap-1.5 rounded-full border bg-muted/30 px-2 py-1 text-caption`}>
              <span className={`size-1.5 rounded-full ${video.state === "streaming" ? "bg-success" : online ? "bg-warning" : "bg-muted-foreground"}`} aria-hidden="true" />
              <span>{status}</span>
            </span>
          )}
          <span className={`${fullscreen ? "hidden" : "flex"} items-center gap-1.5 rounded-full border px-2 py-1 text-caption ${controlling ? "border-success/40 text-success" : "text-muted-foreground"}`}>
            {live && (
              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            )}
            <span className={compactDeck && controlling ? "sr-only" : undefined}>
              {live && controlState === "view_only" ? status : controlBadgeLabel}
            </span>
          </span>
          {compactDeck && renderControlAction(false)}
          {(!fullscreen || inspectorOpen) && <MirrorSourcePicker
            catalog={catalog}
            selected={selected}
            enabled={online && readable && !sources.isPending}
            compact={compact || compactDeck}
            portalContainer={fullscreen ? surfaceRef.current : undefined}
            onShowWindows={canListWindows ? () => {
              if (includeWindows) void windows.refetch();
              else setWindowPickerScope(windowScope);
            } : undefined}
            windowList={!includeWindows ? undefined : windows.isPending ? "loading" : windows.isError || !windows.data ? "failed" : "ready"}
            onOpenChange={(open) => {
              setSourcePickerOpen(open);
              if (!open) setWindowPickerScope(undefined);
              if (open && online && readable) void sources.refetch({ cancelRefetch: false });
            }}
            onSelect={(key) => {
              const entry = catalog.find((item) => mirrorSourceKey(item) === key);
              if (!entry) return;
              if (entry.source.kind === "window" && (hasControl || controlState === "waiting_for_approval")) {
                void control.stop();
              }
              setSelection({
                key: displaySelection(scope.accountId, entry),
                windowScope: entry.source.kind === "window" ? windowScope : undefined,
              });
              resetView();
            }}
          />}
          {!fullscreen && !compactDeck && <label className="flex items-center gap-1 text-caption text-muted-foreground">
            <span className="hidden sm:inline">{t(($) => $.vscreen.quality)}</span>
            <select value={qualityMode} onChange={(event) => updateQualityMode(parseMirrorQualityMode(event.target.value))} aria-label={t(($) => $.vscreen.quality)} className="h-8 rounded-md border bg-background px-2 text-caption text-foreground">
              {qualityOptions}
            </select>
          </label>}
          {live && qualityNotice && (
            <div className="flex min-w-0 flex-wrap items-center gap-1 text-caption">
              <span aria-live="polite" className={video.failedProfile ? "text-warning" : "text-muted-foreground"}>
                {qualityNotice} · {decodedSize ?? (limitedQuality ? "—" : qualityName(video.activeProfile))}
              </span>
              {video.failedProfile && (
                <Button size="xs" variant="outline" onClick={video.retryHandoff}>
                  {t(($) => $.vscreen.retry_quality)}
                </Button>
              )}
            </div>
          )}
          <div className="ml-auto flex items-center gap-1">
            {(!fullscreen || inspectorOpen) && <Button size="icon-sm" variant="ghost" aria-label={t(($) => $.vscreen.retry)} onClick={() => { void refreshSources(); video.retryNow(); }}>
              <RefreshCw aria-hidden="true" />
            </Button>}
            {!fullscreen && !compact && !compactDeck && platform.openFloating && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t(($) => $.vscreen.float)}
                onClick={async () => {
                  try {
                    await platform.openFloating?.(scope, label);
                    setFloatingError(false);
                  } catch (error) {
                    if (error instanceof Error) setFloatingError(true);
                    else throw error;
                  }
                }}
              >
                <PictureInPicture2 aria-hidden="true" />
              </Button>
            )}
            {interactive && (
              <Button
                size="icon-sm"
                variant={aiPanelOpen ? "secondary" : "ghost"}
                aria-label={t(($) => $.vscreen.tab_ai)}
                title={t(($) => $.vscreen.tab_ai)}
                aria-expanded={aiPanelOpen}
                aria-controls={compactDeck || inspectorOpen ? inspectorPanelId : agentOverlayId}
                onClick={() => {
                  if (compactDeck) {
                    updateInspectorOpen(!aiPanelOpen);
                  } else if (inspectorOpen) setInspectorTab("ai");
                  else setAgentOverlayOpen((open) => !open);
                }}
              >
                <Sparkles aria-hidden="true" />
              </Button>
            )}
            <Button size="icon-sm" variant={inspectorOpen ? "secondary" : "ghost"} aria-label={t(($) => $.vscreen.inspector)} aria-pressed={inspectorOpen} aria-expanded={inspectorOpen} onClick={() => updateInspectorOpen(!inspectorOpen)}>
              <PanelRight aria-hidden="true" />
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label={t(($) => fullscreen ? $.vscreen.exit_fullscreen : $.vscreen.fullscreen)} aria-pressed={fullscreen} onClick={() => void toggleFullscreen()}>
              {fullscreen ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
            </Button>
          </div>
        </div>
        {floatingError && <p className="px-3 py-2 text-caption text-destructive">{t(($) => $.vscreen.floating_failed)}</p>}
        <MirrorDeck inputHandle={liveInput} key={inputOwner} enabled={deckEnabled}
          onModeChange={setDeckLayout}
          account={scope.accountId} platform={readiness.data?.platform} target={label + " · " + sourceLabel}
          controlling={controlling} send={sendRemoteInput} agent={agentComposer.target}
          finishMotion={control.finishMotion} canCoast={control.canCoast}
          upload={!!readiness.data?.fileUpload && !!video.sessionId}
          viewport={{ zoom, ...pan }} change={next => { setZoom(next.zoom); setPan({ x: next.x, y: next.y }); }}
          ratio={quality ? quality.width / quality.height : source ? source.width / source.height : 16/9}
          exit={fullscreen ? () => void toggleFullscreen() : undefined}
          options={close => <>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex flex-auto items-center gap-2 text-body">
                {t($ => $.vscreen.quality)}
                <select className="h-10 min-w-0 flex-1 rounded-md border bg-background px-2 text-body" value={qualityMode} aria-label={t($ => $.vscreen.quality)}
                  onChange={event => updateQualityMode(parseMirrorQualityMode(event.target.value))}>
                  {qualityOptions}
                </select>
              </label>
              <Button className="min-h-10 flex-auto" variant="outline" onClick={() => { close(); updateInspectorOpen(true); setInspectorTab("diagnostics"); }}>{t($ => $.vscreen.tab_diagnostics)}</Button>
            </div>
          </>}>
        <div className="relative h-full min-h-0 flex-1 overflow-hidden bg-black [container-type:size]">
          {video.stream && binding ? (
            <div
              className="absolute inset-0 flex touch-none items-center justify-center overflow-hidden"
              onPointerDown={startPan}
              onPointerMove={movePan}
              onPointerUp={endPan}
              onPointerCancel={endPan}
              onDoubleClick={() => { if (!controlling) resetView(); }}
              onFocus={() => setVideoFocused(true)}
              onBlur={() => setVideoFocused(false)}
            >
              {video.layers.map(({ slot, stream, onFrame, visible, ready }) => (
                <div key={slot} className="absolute inset-0 flex items-center justify-center" inert={!visible}>
                  <MirrorVideo
                    stream={stream}
                    onFrame={onFrame}
                    onResolution={setResolution}
                    ready={ready}
                    label={t(($) => $.mirror.frame_alt, { runtime: label })}
                    fit={viewMode === "actual" ? "actual" : viewMode === "fit" ? "contain" : "cover"}
                    zoom={zoom}
                    pan={pan}
                    interactive={visible && controlling}
                    onPointerDown={remotePointerDown}
                    onPointerMove={remotePointerMove}
                    onPointerUp={remotePointerUp}
                    onPointerCancel={remotePointerCancel}
                    onWheel={remoteWheel}
                    onKeyDown={remoteKeyDown}
                  />
                </div>
              ))}
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <Monitor className="size-7 text-muted-foreground" aria-hidden="true" />
              <p className="max-w-md text-caption text-muted-foreground">{status}</p>
              <Button size="sm" variant="outline" onClick={() => { void refreshSources(); video.retryNow(); }}>{t(($) => $.vscreen.retry)}</Button>
            </div>
          )}
          {video.stream && video.state !== "streaming" && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/25 px-4 text-caption text-white">
              {video.reconnecting && retrySeconds !== null
                ? t(($) => $.vscreen.reconnect_countdown, { count: retrySeconds, attempt: video.retryAttempt })
                : status}
            </div>
          )}
          {controlling && gestureHintVisible && !fullscreen && !compactDeck && (
            <div className="absolute inset-x-3 top-3 z-20 flex items-start gap-2 rounded-md border border-white/15 bg-black/70 p-2 text-caption text-white shadow-floating">
              <Monitor className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <p className="min-w-0 flex-1">{t(($) => $.vscreen.gesture_hint)}</p>
              <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" aria-label={t(($) => $.vscreen.dismiss_hint)} onClick={dismissGestureHint}>
                <X aria-hidden="true" />
              </Button>
            </div>
          )}
          {!compactDeck && (
            <div className="pointer-events-none absolute inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-20 flex flex-wrap-reverse items-start justify-between gap-2">
              <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-1 rounded-lg border border-white/15 bg-black/65 p-1 text-caption text-white shadow-floating">
                {!fullscreen && <>
                <Button size="xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" onClick={() => { setViewMode("fit"); setZoom(1); setPan({ x: 0, y: 0 }); }}>{t(($) => $.vscreen.view_fit)}</Button>
                <Button size="xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" onClick={() => { setViewMode("actual"); setZoom(1); setPan({ x: 0, y: 0 }); }}>100%</Button>
                <Button size="xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" onClick={() => { setViewMode("fill"); setZoom(1); setPan({ x: 0, y: 0 }); }}>{t(($) => $.vscreen.view_fill)}</Button>
                <span className="mx-1 h-5 w-px bg-white/20" aria-hidden="true" />
                <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" aria-label={t(($) => $.vscreen.zoom_out)} onClick={() => adjustZoom(zoom - 0.25)}><ZoomOut aria-hidden="true" /></Button>
                <span className="min-w-10 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
                <Button size="icon-xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" aria-label={t(($) => $.vscreen.zoom_in)} onClick={() => adjustZoom(zoom + 0.25)}><ZoomIn aria-hidden="true" /></Button>
                <span className="mx-1 h-5 w-px bg-white/20" aria-hidden="true" />
                </>}
                {renderControlAction(true)}
                {!fullscreen && <Button
                  size="icon-xs"
                  variant="ghost"
                  className="text-white hover:bg-white/15 hover:text-white"
                  aria-label={t(($) => $.vscreen.keyboard_capture)}
                  aria-pressed={captureKeyboard}
                  disabled={!controlling}
                  onClick={() => setCaptureKeyboard((value) => !value)}
                >
                  <Keyboard aria-hidden="true" />
                </Button>}
                {compact && !fullscreen && (
                  <Button size="xs" variant="ghost" className="text-white hover:bg-white/15 hover:text-white" onClick={() => updateInspectorOpen(!inspectorOpen)}>
                    <PanelRight aria-hidden="true" />
                    {t(($) => $.vscreen.inspector)}
                  </Button>
                )}
              </div>
              {interactive && !inspectorOpen && (
                <MirrorAgentOverlay
                  id={agentOverlayId}
                  open={agentOverlayOpen}
                  placement="overlay"
                  composer={agentComposer}
                />
              )}
            </div>
          )}
        </div>
        </MirrorDeck>
        <div className={`${fullscreen ? "hidden" : "flex"} shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t px-3 py-2 text-caption text-muted-foreground max-md:min-h-12 max-md:pe-chat-launcher`}>
          <span className="flex items-center gap-1.5"><Wifi className="size-3.5" aria-hidden="true" />{networkHealth === "good" ? t(($) => $.vscreen.network_good) : networkHealth === "fair" ? t(($) => $.vscreen.network_fair) : networkHealth === "poor" ? t(($) => $.vscreen.network_poor) : t(($) => $.vscreen.measuring)}</span>
          {!compact && (!deckEnabled || !deckLayout.wide) && <span className="text-micro text-muted-foreground lg:hidden">{t(($) => $.vscreen.rotate_hint)}</span>}
          {live && !qualityNotice && (
            <span className="ml-auto tabular-nums">{compact || compactDeck ? decodedSize : measuredStats}</span>
          )}
        </div>
      </div>
      {inspectorOpen && inspector}
    </section>
  );
}
