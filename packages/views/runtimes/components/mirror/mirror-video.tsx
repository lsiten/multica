"use client";
import { useEffect, useEffectEvent, useRef } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

export interface MirrorVideoPoint {
  readonly x: number;
  readonly y: number;
}

export function MirrorVideo({
  stream,
  label,
  onFrame,
  onResolution,
  ready,
  fit = "contain",
  zoom = 1,
  pan = { x: 0, y: 0 },
  interactive = false,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onDoubleClick,
  onWheel,
  onKeyDown,
}: {
  readonly stream: MediaStream;
  readonly label: string;
  readonly onFrame: (compositor?: boolean) => void;
  readonly onResolution?: (size: string | null) => void;
  readonly ready: boolean;
  readonly fit?: "contain" | "cover" | "actual";
  readonly zoom?: number;
  readonly pan?: { readonly x: number; readonly y: number };
  readonly interactive?: boolean;
  readonly onPointerDown?: (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => void;
  readonly onPointerMove?: (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => void;
  readonly onPointerUp?: (point: MirrorVideoPoint, event: ReactPointerEvent<HTMLVideoElement>) => void;
  readonly onPointerCancel?: (event: ReactPointerEvent<HTMLVideoElement>) => void;
  readonly onDoubleClick?: (point: MirrorVideoPoint, event: ReactMouseEvent<HTMLVideoElement>) => void;
  readonly onWheel?: (point: MirrorVideoPoint, event: WheelEvent) => void;
  readonly onKeyDown?: (event: ReactKeyboardEvent<HTMLVideoElement>) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (!ready || !element || !onResolution) return;
    const measure = () => {
      if (element.srcObject !== stream) return;
      const { videoWidth, videoHeight } = element;
      onResolution(videoWidth && videoHeight ? `${videoWidth} × ${videoHeight}` : null);
    };
    measure();
    element.addEventListener("resize", measure);
    return () => {
      element.removeEventListener("resize", measure);
      onResolution(null);
    };
  }, [ready, stream, onResolution]);
  const reportFrame = useEffectEvent((presentedStream: MediaStream, compositor: boolean) => {
    if (stream === presentedStream) onFrame(compositor);
  });
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    let disposed = false;
    let callback: number | undefined;
    const present = () => {
      if (disposed || element.srcObject !== stream) return;
      reportFrame(stream, true);
      if (!disposed) callback = element.requestVideoFrameCallback(present);
    };
    const loaded = () => {
      if (disposed || element.srcObject !== stream || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || element.videoWidth <= 0) return;
      element.removeEventListener("loadeddata", loaded);
      reportFrame(stream, false);
    };
    callback = element.requestVideoFrameCallback?.(present);
    if (callback === undefined) element.addEventListener("loadeddata", loaded);
    element.srcObject = stream;
    return () => {
      disposed = true;
      if (callback === undefined) element.removeEventListener("loadeddata", loaded);
      else element.cancelVideoFrameCallback?.(callback);
      element.srcObject = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reportFrame is an Effect Event.
  }, [stream]);
  const forwardWheel = useEffectEvent((element: HTMLVideoElement, event: WheelEvent) => {
    const point = videoPoint(element, event.clientX, event.clientY, fit, zoom);
    if (point) onWheel?.(point, event);
  });
  useEffect(() => {
    const element = video.current;
    if (!interactive || !element) return;
    const handleWheel = (event: WheelEvent) => forwardWheel(element, event);
    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- forwardWheel is an Effect Event.
  }, [interactive]);
  return (
    <video
      ref={video}
      autoPlay
      muted
      playsInline
      draggable={false}
      aria-label={label}
      tabIndex={interactive ? 0 : undefined}
      onPointerDown={(event) => {
        const point = videoPoint(event.currentTarget, event.clientX, event.clientY, fit, zoom);
        if (point) onPointerDown?.(point, event);
      }}
      onPointerMove={(event) => {
        const point = videoPoint(event.currentTarget, event.clientX, event.clientY, fit, zoom);
        if (point) onPointerMove?.(point, event);
      }}
      onPointerUp={(event) => {
        const point = videoPoint(event.currentTarget, event.clientX, event.clientY, fit, zoom);
        if (point) onPointerUp?.(point, event);
        else onPointerCancel?.(event);
      }}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onContextMenu={interactive ? (event) => event.preventDefault() : undefined}
      onDoubleClick={(event) => {
        const point = videoPoint(event.currentTarget, event.clientX, event.clientY, fit, zoom);
        if (point) onDoubleClick?.(point, event);
      }}
      onKeyDown={onKeyDown}
      style={{
        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        transformOrigin: "center center",
        cursor: interactive ? "crosshair" : undefined,
        touchAction: interactive ? "none" : undefined,
      }}
      className={
        fit === "actual"
          ? `max-h-none max-w-none ${ready ? "" : "invisible"}`
          : `h-full w-full ${fit === "cover" ? "object-cover" : "object-contain"} ${ready ? "" : "invisible"}`
      }
    />
  );
}

function videoPoint(
  video: HTMLVideoElement,
  clientX: number,
  clientY: number,
  fit: "contain" | "cover" | "actual",
  zoom: number,
): MirrorVideoPoint | null {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const rect = video.getBoundingClientRect();
  if (fit === "actual") {
    return normalized(clientX, clientY, rect.left, rect.top, rect.width, rect.height);
  }
  const sourceAspect = video.videoWidth / video.videoHeight;
  const boxAspect = video.clientWidth / video.clientHeight;
  let width = video.clientWidth;
  let height = video.clientHeight;
  if (fit === "contain" ? sourceAspect > boxAspect : sourceAspect < boxAspect) {
    height = width / sourceAspect;
  } else {
    width = height * sourceAspect;
  }
  width *= zoom;
  height *= zoom;
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  return normalized(clientX, clientY, centerX - width / 2, centerY - height / 2, width, height);
}

function normalized(
  clientX: number,
  clientY: number,
  left: number,
  top: number,
  width: number,
  height: number,
): MirrorVideoPoint | null {
  if (width <= 0 || height <= 0) return null;
  const x = (clientX - left) / width;
  const y = (clientY - top) / height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}
