"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, api, getApi } from "@multica/core/api";
import type { CreateMirrorSessionRequest, MirrorSessionStatusOptions, VscreenScope } from "@multica/core/types";
import { MirrorFrameReassembler } from "./frame-reassembler";
import { MirrorAnswerTimeout, waitForMirrorStatus } from "./mirror-answer-wait";
import {
  peerConfiguration,
  waitForUsableIceCandidates,
} from "./mirror-peer";
import {
  mirrorSessionFailureReason,
  type RuntimeMirrorFailureReason,
} from "./mirror-session-failure";

export type RuntimeMirrorTransportState =
  | "idle"
  | "preparing"
  | "negotiating"
  | "streaming"
  | "failed"
  | "closed";

type MirrorErrorMessageReason =
  | "permission-denied"
  | "unsupported"
  | "no-display"
  | "capture-unavailable";

interface MirrorErrorMessage {
  readonly type: "mirror:error";
  readonly reason: MirrorErrorMessageReason;
}

class MirrorConnectionError extends Error {
  readonly name = "MirrorConnectionError";

  constructor(readonly reason: RuntimeMirrorFailureReason) {
    super(`Mirror connection failed: ${reason}`);
  }
}

function viewerId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function toArrayBuffer(data: ArrayBuffer | Blob): Promise<ArrayBuffer> {
  return data instanceof Blob ? data.arrayBuffer() : Promise.resolve(data);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseMirrorErrorMessage(data: string): MirrorErrorMessage | null {
  try {
    const raw: unknown = JSON.parse(data);
    if (!isRecord(raw) || raw.type !== "mirror:error") return null;
    switch (raw.reason) {
      case "permission-denied":
      case "unsupported":
      case "no-display":
      case "capture-unavailable":
        return { type: "mirror:error", reason: raw.reason };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function failureReasonFromError(error: unknown): RuntimeMirrorFailureReason {
  if (error instanceof MirrorConnectionError) return error.reason;
  if (error instanceof MirrorAnswerTimeout) return "negotiation-timeout";
  if (error instanceof ApiError) {
    if (error.status === 501) return "unsupported";
    if (error.status === 409) return "offline";
  }
  return "unknown";
}

function reportCleanupError(error: unknown): void {
  if (error instanceof Error) {
    console.warn("Mirror cleanup failed", error);
    return;
  }
  console.warn("Mirror cleanup failed", { error });
}

export function useRuntimeMirrorSession({
  runtimeId,
  enabled,
  retryNonce = 0,
  scope,
}: {
  runtimeId: string;
  enabled: boolean;
  retryNonce?: number;
  scope?: VscreenScope;
}) {
  const [state, setState] = useState<RuntimeMirrorTransportState>(enabled ? "preparing" : "idle");
  const [failureReason, setFailureReason] = useState<RuntimeMirrorFailureReason | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [turnConfigured, setTurnConfigured] = useState<boolean | null>(null);
  const imageUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !runtimeId) {
      setState("idle");
      setFailureReason(null);
      return;
    }
    const client = scope ? getApi().vscreen(scope).legacy : {
      getIceConfig: () => api.getMirrorICEConfig(runtimeId),
      createSession: (input: CreateMirrorSessionRequest) => api.createMirrorSession(runtimeId, input),
      getSession: (viewer: { sessionId: string; viewerId: string }, options?: MirrorSessionStatusOptions) =>
        api.getMirrorSession(runtimeId, viewer.sessionId, options),
      closeSession: (viewer: { sessionId: string; viewerId: string }) => api.closeMirrorSession(runtimeId, viewer.sessionId, viewer.viewerId),
    };
    let disposed = false;
    let failed = false;
    const abort = new AbortController();
    let peer: RTCPeerConnection | null = null;
    let sessionId: string | null = null;
    const currentViewerId = viewerId();
    const reassembler = new MirrorFrameReassembler();
    let sawRelayCandidate = false;

    const fail = (error: unknown) => {
      if (disposed || failed) return;
      failed = true;
      abort.abort();
      const reason = failureReasonFromError(error);
      setFailureReason(reason);
      setState("failed");
      peer?.close();
      closeSession();
    };
    const closeSession = () => {
      if (!sessionId) return;
      const sessionToClose = sessionId;
      sessionId = null;
      client
        .closeSession({ sessionId: sessionToClose, viewerId: currentViewerId })
        .catch((error: unknown) => reportCleanupError(error));
    };

    const run = async () => {
      try {
        if (typeof RTCPeerConnection === "undefined") {
          throw new MirrorConnectionError("webrtc-unavailable");
        }
        setState("preparing");
        setFailureReason(null);
        failed = false;
        const iceConfig = await client.getIceConfig();
        if (disposed || failed) return;
        setTurnConfigured(iceConfig.turn_configured);
        peer = new RTCPeerConnection(peerConfiguration(iceConfig));
        peer.onicecandidate = (event) => {
          if (event.candidate?.type === "relay") {
            sawRelayCandidate = true;
          }
        };
        const channel = peer.createDataChannel("mirror", { ordered: true });
        channel.binaryType = "arraybuffer";

        channel.onmessage = async (event: MessageEvent<unknown>) => {
          if (disposed || failed) return;
          if (typeof event.data === "string") {
            const mirrorError = parseMirrorErrorMessage(event.data);
            if (mirrorError) {
              peer?.close();
              fail(new MirrorConnectionError(mirrorError.reason));
            }
            return;
          }
          if (!(event.data instanceof ArrayBuffer) && !(event.data instanceof Blob)) return;
          const packet = await toArrayBuffer(event.data);
          const next = reassembler.push(packet);
          if (!next || disposed || failed) return;
          const url = URL.createObjectURL(
            new Blob([new Uint8Array(next.jpeg)], { type: "image/jpeg" }),
          );
          if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
          imageUrlRef.current = url;
          setImageUrl(url);
          setState("streaming");
        };
        channel.onerror = () => fail(new MirrorConnectionError("transport"));
        channel.onclose = () => {
          if (!disposed) fail(new MirrorConnectionError("transport"));
        };
        peer.oniceconnectionstatechange = () => {
          if (peer?.iceConnectionState === "failed") {
            fail(new MirrorConnectionError("transport"));
          }
        };
        peer.onconnectionstatechange = () => {
          if (peer?.connectionState === "failed") {
            fail(new MirrorConnectionError("transport"));
          }
        };

        setState("negotiating");
        const offer = await peer.createOffer();
        if (disposed || failed) return;
        await peer.setLocalDescription(offer);
        if (disposed || failed) return;
        try {
          await waitForUsableIceCandidates(peer, () => sawRelayCandidate);
        } catch {
          throw new MirrorConnectionError("transport");
        }
        if (disposed || failed) return;
        const localOffer = peer.localDescription;
        if (!localOffer || localOffer.type !== "offer" || !localOffer.sdp) {
          throw new MirrorConnectionError("transport");
        }
        const created = await client.createSession({
          viewer_id: currentViewerId,
          offer: { type: localOffer.type, sdp: localOffer.sdp },
        });
        if (!created.id) throw new MirrorConnectionError("transport");
        sessionId = created.id;
        if (disposed || failed) { closeSession(); return; }

        const answer = await waitForMirrorStatus({
          signal: abort.signal,
          read: (signal) => client.getSession({ sessionId: created.id, viewerId: currentViewerId }, { signal, waitForAnswer: true }),
          answerFrom: (session) => {
            const reason = mirrorSessionFailureReason(session);
            if (reason) throw new MirrorConnectionError(reason);
            if (session.state !== "answered" || !session.answer) return undefined;
            if (session.answer.type !== "answer") throw new MirrorConnectionError("transport");
            return { type: "answer", sdp: session.answer.sdp };
          },
        });
        if (!disposed && !failed) await peer.setRemoteDescription(answer);
      } catch (error) {
        fail(error);
      }
    };
    void run();

    return () => {
      disposed = true;
      abort.abort();
      peer?.close();
      closeSession();
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
      setImageUrl(null);
      setFailureReason(null);
      setTurnConfigured(null);
      setState("closed");
    };
  }, [enabled, retryNonce, runtimeId, scope]);

  return { state, failureReason, imageUrl, turnConfigured };
}
