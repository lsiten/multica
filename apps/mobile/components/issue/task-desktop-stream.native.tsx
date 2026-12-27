import { useCallback, useEffect, useState, useRef, type ComponentType } from "react";
import { AppState, NativeModules, View } from "react-native";
import { onlineManager } from "@tanstack/react-query";
import { z } from "zod";
import type { MediaStream, RTCPeerConnection, RTCVideoViewProps } from "react-native-webrtc";
import { tlsRelayIceServers } from "@multica/core/platform/peer-ice";
import { observeMirrorVideoStats, type MirrorVideoStats } from "@multica/core/runtimes/mirror-video-stats";
import { readMirrorIceConfig, sendMirrorOfferWhenOnline } from "@multica/core/runtimes/mirror-signaling";
import type { VscreenViewerSession, MirrorVideoProfile } from "@multica/core/types/vscreen";
import { api, ApiError } from "@/data/api";
import { subscribeSessionEpoch } from "@/data/session-epoch";
import { TaskMirrorPlayback } from "@/data/task-mirror-playback";
import { TaskMirrorMedia } from "@/data/task-mirror-media";
import { scheduleTaskMirrorConnection } from "@/data/task-mirror-reconnect";
import { maintainTaskMirrorGrant } from "@/data/task-mirror-grant";
import { waitForTaskMirrorAnswer } from "@/data/task-mirror-answer";
import { gatherTaskMirrorIce } from "@/data/task-mirror-ice";
import { TaskMirrorLiveness } from "@/data/task-mirror-liveness";
import { TaskDesktopConsole } from "./task-desktop-console";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";
import { createRequestId } from "@/lib/request-id";

type StreamState =
  | { readonly kind: "connecting" | "unavailable" }
  | { readonly kind: "video"; readonly url: string; readonly ready: boolean; readonly Video: ComponentType<RTCVideoViewProps>;
      readonly onDimensionsChange: NonNullable<RTCVideoViewProps["onDimensionsChange"]> };

type TaskDesktopStreamProps = ({ readonly taskId: string; runtimeView?: never } | { readonly runtimeView: true; taskId?: never }) & {
  readonly binding: import("@multica/core/types/vscreen").MirrorSourceBinding;
  readonly disconnect?: () => void;
  readonly chatId?: string; readonly agentName?: string; readonly runtimeName?: string;
 readonly accountId: string; readonly label: string;
};

const TransportFailure = z.object({ reason: z.literal("transport") });

export function TaskDesktopStream(props: TaskDesktopStreamProps) {
  const [active, setActive] = useState(AppState.currentState === "active");
  useEffect(() => {
    const update = (next: typeof AppState.currentState) => setActive(next === "active");
    const subscription = AppState.addEventListener("change", update);
    update(AppState.currentState);
    return () => subscription.remove();
  }, []);
  return active ? <ForegroundTaskDesktopStream {...props}
    key={JSON.stringify([props.binding, props.taskId, props.accountId])} /> : null;
}

function ForegroundTaskDesktopStream(props: TaskDesktopStreamProps) {
  const [fullscreen, setFullscreen] = useState(false);
  const [profile, setProfile] = useState<MirrorVideoProfile>("saver");
  const [attempt, setAttempt] = useState({ number: 0, isReconnect: false });
  const retry = useCallback(() => setAttempt((value) => ({ number: value.number + 1, isReconnect: false })), []);
  const reconnect = useCallback(() => setAttempt((value) => ({ number: value.number + 1, isReconnect: true })), []);
  return <TaskDesktopStreamAttempt {...props} key={attempt.number + profile} profile={profile} changeProfile={setProfile} fullscreen={fullscreen} setFullscreen={setFullscreen}
    isReconnect={attempt.isReconnect} onRetry={retry} onReconnect={reconnect} />;
}

function TaskDesktopStreamAttempt({ binding, taskId, accountId, label, profile, changeProfile, fullscreen, setFullscreen, disconnect, chatId, runtimeName, agentName, isReconnect, onRetry, onReconnect }: TaskDesktopStreamProps & {
  readonly fullscreen: boolean; readonly setFullscreen: (value: boolean) => void;
  readonly profile: MirrorVideoProfile; readonly changeProfile: (next: MirrorVideoProfile) => void;
  readonly isReconnect: boolean;
  readonly onRetry: () => void;
  readonly onReconnect: () => void;
}) {
  const { t } = useT("common");
  const refreshFrame = useRef<(() => void) | undefined>(undefined);
  const [sessionId, setSessionId] = useState("");
  const [connected, setConnected] = useState(false);
  const [stats, setStats] = useState<MirrorVideoStats | null>(null);
  const [pixels, setPixels] = useState(0);
  const [ratio, setRatio] = useState(16 / 9);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<StreamState>({ kind: "connecting" });
  // The parent keys attempts by the semantic binding, so no rerender replaces this source.
  const [source] = useState(binding);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const scope = { ...source.resource, accountId };
    const mirror = api.taskPreviewMirror(scope);
    let peer: RTCPeerConnection | undefined;
    let stream: MediaStream | undefined;
    let localStream: MediaStream | undefined;
    let viewer: VscreenViewerSession | undefined;
    let requestKeyframe: (() => void) | undefined;
    let playback: TaskMirrorPlayback | undefined;
    let liveness: TaskMirrorLiveness | undefined;
    let stopOpen: (() => void) | undefined;
    let stopReconnect: (() => void) | undefined;
    const close = () => {
      stopOpen?.();
      playback?.close();
      controller.abort();
      peer?.close();
      peer = undefined;
      stream = undefined;
      localStream?.release(false);
      localStream = undefined;
      refreshFrame.current = undefined;
      if (viewer) {
        const previous = viewer;
        viewer = undefined;
        void mirror.close(previous).catch((error: unknown) => {
          if (!(error instanceof Error)) throw error;
        });
      }
    };
    const fail = (recoverable = false) => {
      if (signal.aborted) return;
      setFullscreen(false);
      close();
      if (recoverable && playback?.canReconnect) {
        setState({ kind: "connecting" });
        stopReconnect = scheduleTaskMirrorConnection({ connectivity: onlineManager, kind: "reconnect", connect: onReconnect });
      } else {
        setState({ kind: "unavailable" });
      }
    };
    const transportFailed = () => {
      if (liveness) liveness.transportFailed();
      else fail(true);
    };
    const unsubscribe = subscribeSessionEpoch(() => {
      stopReconnect?.();
      if (signal.aborted) setState({ kind: "unavailable" });
      else fail();
    });
    const start = async () => {
      if (signal.aborted || !NativeModules.WebRTCModule) return fail();
      const frame = new TaskMirrorPlayback({ transportFailed, requestKeyframe: () => requestKeyframe?.() },
        isReconnect);
      playback = frame;
      const [{ RTCPeerConnection: Peer, MediaStream: Stream, RTCView }, ice] = await Promise.all([
        import("react-native-webrtc"), readMirrorIceConfig({
          read: (owner) => api.getWorkspacePeerICE(scope, owner), signal, connectivity: onlineManager,
        }),
      ]);
      if (!ice || signal.aborted) return fail();
      const tlsRelay = isReconnect ? tlsRelayIceServers(ice.ice_servers) : [];
      const icePolicy = tlsRelay.length || ice.ice_transport_policy === "relay" ? "relay" : "all";
      const media = new TaskMirrorMedia(source, signal, fail);
      peer = new Peer({ iceServers: tlsRelay.length ? tlsRelay : ice.ice_servers, iceTransportPolicy: icePolicy });
      peer.addTransceiver("video", { direction: "recvonly" });
      const channel = peer.createDataChannel("mirror-metadata", { ordered: true });
      const monitor = new TaskMirrorLiveness({
        signal, fail,
        active: () => frame.playing && peer?.connectionState === "connected" && channel.readyState === "open" && onlineManager.isOnline(),
        send: (message) => channel.send(message),
        check: async (owner) => viewer && onlineManager.isOnline() ? mirror.playbackStatus(viewer, owner) : "unknown",
      });
      liveness = monitor;
      channel.onclose = channel.onerror = () => monitor.metadataClosed();
      channel.bufferedAmountLowThreshold = 1;
      let keyframePending = false;
      const flushKeyframe = () => {
        if (signal.aborted || !keyframePending || peer?.connectionState !== "connected" ||
            channel.readyState !== "open" || channel.bufferedAmount > 0) return;
        try {
          channel.send("mirror:request-keyframe");
          keyframePending = false;
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          monitor.metadataClosed();
        }
      };
      requestKeyframe = () => {
        keyframePending = true;
        flushKeyframe();
      };
      refreshFrame.current = requestKeyframe;
      channel.onopen = flushKeyframe;
      channel.onbufferedamountlow = flushKeyframe;
      let sourceFrameAt = -Infinity;
      let sourceFramePTS = 0;
      channel.onmessage = (event) => {
        if (signal.aborted || !("data" in event) || typeof event.data !== "string") return;
        if (monitor.acknowledge(event.data)) return;
        let raw: unknown;
        try {
          raw = JSON.parse(event.data);
        } catch (error) {
          if (error instanceof SyntaxError) return;
          throw error;
        }
        if (!raw || typeof raw !== "object" || !("type" in raw)) return;
        if (raw.type === "mirror:error") return fail();
        if (raw.type !== "mirror:video-meta") return;
        const metadata = media.metadata(raw);
        if (metadata?.playbackProbe) monitor.enable();
        if (metadata && metadata.ptsNanos > sourceFramePTS) {
          setRevision(metadata.geometryRevision);
          sourceFramePTS = metadata.ptsNanos;
          sourceFrameAt = Date.now();
          monitor.progress();
        }
      };
      const showStream = (initializedStream: MediaStream) => {
        if (signal.aborted || !peer) return;
        stream = initializedStream;
        observeMirrorVideoStats(peer, signal, { publish: setStats, playback: {
          active: () => frame.playing && peer?.connectionState === "connected",
          sourceAdvancing: () => Date.now() - sourceFrameAt <= 2500,
          decodedFrame: () => frame.decodedFrame(),
          probeIdle: (idle, decoding) => monitor.sample(idle, decoding),
          requestKeyframe: () => requestKeyframe?.(),
          stalled: transportFailed,
        } });
        const url = initializedStream.toURL();
        setState({ kind: "video", url, ready: false, Video: RTCView, onDimensionsChange: ({ nativeEvent }) => {
          if (signal.aborted || stream !== initializedStream) return;
          const { width, height } = nativeEvent;
          if (width > 2 && height > 2 && Number.isFinite(width / height)) { setPixels(width); setRatio(width / height); }
          if (!frame.receivedDimensions(width, height)) return;
          keyframePending = false;
          monitor.progress();
          setState((current) => current.kind === "video" && current.url === url ? { ...current, ready: true } : current);
        } });
      };
      peer.addEventListener("track", (event) => {
        const track = event.track;
        if (!track) return;
        const remote = event.streams[0];
        media.receive(track, () => {
          if (remote) return showStream(remote);
          localStream = new Stream([track]);
          showStream(localStream);
        }, remote);
      });
      peer.onconnectionstatechange = () => {
        if (!peer || signal.aborted) return;
        setConnected(peer.connectionState === "connected");
        if (["disconnected", "failed", "closed"].includes(peer.connectionState)) setFullscreen(false);
        if (peer.connectionState === "disconnected") {
          keyframePending = false;
          monitor.progress();
        }
        frame.connectionChanged(peer.connectionState);
        if (peer.connectionState === "connected") flushKeyframe();
      };
      const offer = await peer.createOffer();
      if (signal.aborted) return;
      await peer.setLocalDescription(offer);
      await gatherTaskMirrorIce(peer, signal, icePolicy);
      const viewerId = createRequestId();
      const session = await sendMirrorOfferWhenOnline({
        connectivity: onlineManager,
        signal,
        send: () => {
          const sdp = peer?.localDescription?.sdp;
          if (!sdp) throw new Error("Missing mirror offer");
          return mirror.open({ ...(taskId ? { taskId } : { runtimeView: true as const }), videoProfile: profile, binding: source, viewerId, offer: { type: "offer", sdp } }, signal);
        },
      });
      if (!session?.viewerGrant) return fail();
      const sessionViewer = { sessionId: session.id, viewerId, binding: source };
      viewer = sessionViewer;
      if (signal.aborted) return close();
      setSessionId(session.id);
      maintainTaskMirrorGrant(session.viewerGrant.expiresAt, {
        signal, connectivity: onlineManager,
        renew: (owner) => mirror.renew(sessionViewer, owner),
        classifyFailure: (error) => {
          if (error instanceof TypeError) return "retry";
          if (!(error instanceof ApiError)) return "terminal";
          if (error.status === 409 && TransportFailure.safeParse(error.body).success) return "reconnect";
          return [0, 408, 429].includes(error.status) ||
            (error.status >= 500 && error.status <= 599 && error.status !== 501) ? "retry" : "terminal";
        },
        retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
        fail,
      });
      const answer = await waitForTaskMirrorAnswer({ initial: session, read: (owner) => mirror.read(sessionViewer, owner), signal });
      if (signal.aborted) return;
      await peer.setRemoteDescription(answer);
      if (signal.aborted) return;
      frame.answerApplied();
      frame.connectionChanged(peer.connectionState);
      setConnected(peer.connectionState === "connected");
    };
    stopOpen = scheduleTaskMirrorConnection({
      connectivity: onlineManager, kind: "open",
      connect: () => void start().catch((error: unknown) => {
        if (!(error instanceof Error)) throw error;
        fail(!onlineManager.isOnline());
      }),
    });
    return () => {
      unsubscribe();
      stopReconnect?.();
      close();
    };
  }, [source, taskId, accountId, isReconnect, onReconnect, profile, setFullscreen]);
  if (state.kind === "video" && state.ready && connected && fullscreen && sessionId) {
    return <TaskDesktopConsole key={revision} accountId={accountId} binding={source} sessionId={sessionId}
      info={{ disconnect, refreshFrame: () => refreshFrame.current?.(), profile, changeProfile, stats, pixels, stream: state.url, taskId: taskId ?? "", chatId, runtimeName, agentName }}
      label={label} ratio={ratio} onClose={() => setFullscreen(false)}>
      <state.Video streamURL={state.url} objectFit="contain" style={{ width: "100%", height: "100%" }}
        accessibilityLabel={label} onDimensionsChange={state.onDimensionsChange} />
    </TaskDesktopConsole>;
  }
  if (state.kind === "video") return (
    <View>
      <state.Video streamURL={state.url} objectFit="contain" style={{ width: "100%", aspectRatio: 16 / 9 }}
        accessibilityLabel={label} onDimensionsChange={state.onDimensionsChange} />
      {state.ready && connected && sessionId && <Button size="sm" variant="outline" className="min-h-11"
        onPress={() => setFullscreen(true)}><Text>{t("desktop_control.open")}</Text></Button>}
      {(!state.ready || !connected) && <Text className="absolute inset-x-0 top-0 bg-popover px-2 py-2 text-sm text-muted-foreground">{t("task_preview.connecting")}</Text>}
    </View>
  );
  if (state.kind === "unavailable") {
    return <Button size="sm" variant="ghost" onPress={onRetry}><Text>{t("task_preview.retry")}</Text></Button>;
  }
  return <Text className="px-2 py-2 text-sm text-muted-foreground">{t("task_preview.connecting")}</Text>;
}
