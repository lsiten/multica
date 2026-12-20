"use client";

import { useLayoutEffect, useRef, type ComponentProps, type PointerEvent, type RefObject } from "react";
import { DesktopGestures, remotePoint, type Point } from "@multica/core/runtimes/desktop-gestures";

type Ops = ConstructorParameters<typeof DesktopGestures>[0];

export function DeckTouch({ ops, screen, enabled, task, activeGestures, ...props }: ComponentProps<"div"> & {
  activeGestures?: RefObject<DesktopGestures | null>;
  ops: Ops; task?: boolean; screen?: boolean; enabled: boolean;
}) {
  const callbacks = useRef(ops);
  const mouse = useRef<Point | null>(null);
  const instance = useRef<DesktopGestures | null>(null);
  const points = useRef(new Map<number, { x: number; y: number }>());
  const pendingMove = useRef<number | null>(null);
  const flushMove = () => {
    if (pendingMove.current === null) return;
    cancelAnimationFrame(pendingMove.current);
    pendingMove.current = null;
    instance.current?.move([...points.current.values()], Date.now());
  };
  useLayoutEffect(() => { callbacks.current = ops; });
  useLayoutEffect(() => {
    const gestures = new DesktopGestures({
      get frame() { return callbacks.current.frame; },
      get mode() { return callbacks.current.mode; },
      get mac() { return callbacks.current.mac; },
      get assist() { return callbacks.current.assist; },
      get screen() { return callbacks.current.screen; },
      get panPreview() { return callbacks.current.panPreview; },
      get naturalScroll() { return callbacks.current.naturalScroll; },
      get threeDrag() { return callbacks.current.threeDrag; },
      get locked() { return callbacks.current.locked; },
      unlock: () => callbacks.current.unlock?.(),
      zoomed: () => callbacks.current.zoomed?.(),
      consumed: () => callbacks.current.consumed?.(),
      haptic: () => {},
      move: point => callbacks.current.move(point),
      send: input => callbacks.current.send(input),
      finishMotion: () => callbacks.current.finishMotion?.(),
      canCoast: () => callbacks.current.canCoast?.() ?? false,
      pointer: () => callbacks.current.pointer(),
      navigate: (a,b,factor) => callbacks.current.navigate(a,b,factor),
      resetZoom: point => callbacks.current.resetZoom(point),
    });
    instance.current = gestures;
    const tracked = points.current;
    const clear = () => {
      if (pendingMove.current !== null) cancelAnimationFrame(pendingMove.current);
      pendingMove.current = null;
      gestures.cancel();
      tracked.clear();
      mouse.current = null;
    };
    window.addEventListener("blur", clear);
    window.addEventListener("resize", clear);
    return () => {
      window.removeEventListener("blur", clear);
      window.removeEventListener("resize", clear);
      clear();
      if (activeGestures?.current === gestures) activeGestures.current = null;
    };
  }, [activeGestures, enabled, ops.mode, ops.mac]);
  const handle = (event: PointerEvent<HTMLDivElement>, phase: "start" | "move" | "end" | "cancel") => {
    if (!enabled || (event.target instanceof Element && event.target.closest("button,input,textarea,select,form,a")) || (screen && (event.pointerType === "mouse" || !(event.target instanceof HTMLVideoElement)) && !points.current.has(event.pointerId))) return;
    // The video and the pad have independent double-tap timers but share a cursor.
    if (phase === "start" && activeGestures && activeGestures.current !== instance.current) {
      activeGestures.current?.flushTap();
      activeGestures.current = instance.current;
    }
    if (task && event.pointerType === "mouse" && ops.mode !== "view") {
      const rect = event.currentTarget.getBoundingClientRect();
      const point = remotePoint(ops.frame,{x:event.clientX-rect.left, y:event.clientY-rect.top});
      if (phase === "start") {
        mouse.current = point;
        if (point && event.target instanceof HTMLVideoElement) event.target.focus({ preventScroll: true });
        if (point) event.currentTarget.setPointerCapture?.(event.pointerId);
      } else if (phase === "end" && point && mouse.current) {
        const start = mouse.current;
        mouse.current = null;
        ops.move(point);
        if (Math.hypot((start.x-point.x)*ops.frame.width,(start.y-point.y)*ops.frame.height) > 5)
          ops.send({action:"drag",...start,x2:point.x,y2:point.y});
        else ops.send({action:event.button === 2 ? "right_click" : "click", ...point});
      } else if (phase !== "move") mouse.current = null;
      return;
    }
    const map = points.current;
    if (phase !== "start" && !map.has(event.pointerId)) return;
    if (event.cancelable) event.preventDefault();
    if (event.type !== "lostpointercapture") event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    if (phase === "start") event.currentTarget.setPointerCapture?.(event.pointerId);
    if (phase === "start" || phase === "move") {
      map.set(event.pointerId, { x: event.clientX - rect.left, y: event.clientY - rect.top });
      // Browsers report each pointer separately. Classify the pair together
      // so one half of a parallel swipe does not look like a pinch.
      if (phase === "move" && map.size >= 2) {
        pendingMove.current ??= requestAnimationFrame(flushMove);
      } else {
        instance.current?.[phase]([...map.values()], Date.now());
      }
    } else {
      if (phase === "end") flushMove();
      else if (pendingMove.current !== null) {
        cancelAnimationFrame(pendingMove.current);
        pendingMove.current = null;
      }
      map.delete(event.pointerId);
      if (phase === "cancel") { instance.current?.cancel(); map.clear(); }
      else if (!map.size) instance.current?.end(Date.now());
    }
  };
  return <div {...props} onPointerDownCapture={e => handle(e,"start")} onPointerMoveCapture={e => handle(e,"move")}
    onPointerUpCapture={e => handle(e,"end")} onPointerCancelCapture={e => handle(e,"cancel")}
    onLostPointerCapture={e => handle(e,"cancel")} />;
}
