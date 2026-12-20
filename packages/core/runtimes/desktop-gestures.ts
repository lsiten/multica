import { systemGesture } from "./desktop-tools";
import { TrackpadStroke } from "./desktop-trackpad";
import type { AgentDesktopControlInput } from "../types/vscreen";

export type DesktopInput = Omit<AgentDesktopControlInput, "source">;
export type Point = { x: number; y: number };
export type Frame = Point & { width: number; height: number };
export type Camera = Point & { zoom: number };
export const fit: Camera = { x: 0, y: 0, zoom: 1 };
export type Mode = "view" | "pad" | "direct";
const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const tapWindow = (multi: boolean) => multi ? 380 : 240;
const center = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const centroid = (points: Point[]) => ({
  x: points.reduce((total, point) => total + point.x, 0) / points.length,
  y: points.reduce((total, point) => total + point.y, 0) / points.length,
});
const screenPoint = (frame: Frame, point: Point) => ({
  x: frame.x + frame.width * point.x,
  y: frame.y + frame.height * point.y,
});

export function desktopFrame(width: number, height: number, ratio: number, camera: Camera): Frame {
  const w = Math.min(width, height * ratio) * camera.zoom;
  const h = w / ratio;
  const mx = Math.max(0, (w - width) / 2);
  const my = Math.max(0, (h - height) / 2);
  return { x: (width - w) / 2 + clamp(camera.x, -mx, mx),
    y: (height - h) / 2 + clamp(camera.y, -my, my), width: w, height: h };
}

export function remotePoint(frame: Frame, p: Point): Point | null {
  const x = (p.x - frame.x) / frame.width;
  const y = (p.y - frame.y) / frame.height;
  return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : null;
}

// Preserve the point under the fingers across scale and pan, including letterboxing.
export function moveCamera(area: { width: number; height: number }, ratio: number, old: Camera,
  from: Point, to: Point, factor: number): Camera {
  const { width, height } = area;
  if (!(width > 0 && height > 0 && ratio > 0 && factor > 0 && old.zoom > 0)) return old;
  const before = desktopFrame(width, height, ratio, old);
  const zoom = clamp(old.zoom * factor, 1, 6);
  const scale = zoom / old.zoom;
  const after = desktopFrame(width, height, ratio, {
    zoom, x: to.x - width/2 - (from.x - before.x - before.width/2) * scale,
    y: to.y - height/2 - (from.y - before.y - before.height/2) * scale,
  });
  return { zoom, x: after.x + (after.width-width)/2, y: after.y + (after.height-height)/2 };
}

// A trackpad can emit several updates between paints. Accumulate each delta
// against the pending camera instead of repeatedly using the last render.
export class CameraFrames {
  private pending?: Camera;
  private painted?: Camera;
  private handle?: number;
  constructor(private paint: (camera: Camera) => void) {}
  push(camera: Camera, update: (previous: Camera) => Camera) {
    this.pending = update(this.pending ?? this.painted ?? camera);
    if (this.handle === undefined) this.handle = requestAnimationFrame(() => this.flush());
  }
  flush() {
    const next = this.pending;
    if (this.handle !== undefined) cancelAnimationFrame(this.handle);
    this.handle = undefined;
    this.pending = undefined;
    if (next) {
      this.painted = next;
      this.paint(next);
    }
    return next;
  }
  rendered(camera: Camera) {
    const last = this.painted;
    if (last && last.zoom === camera.zoom && last.x === camera.x && last.y === camera.y) this.painted = undefined;
  }
  cancel() {
    this.painted = undefined;
    if (this.handle !== undefined) cancelAnimationFrame(this.handle);
    this.handle = undefined;
    this.pending = undefined;
  }
}

type Contact = {
  start: Point;
  last: Point;
  began: number;
  moved: boolean;
  origin: Point;
  suppressTap: boolean;
  span?: number;
  multi?: boolean;
  dragging?: boolean;
  cancelled?: boolean;
  stroke?: TrackpadStroke;
  navigated?: boolean;
  first?: Point;
};

export class DesktopGestures {
  private contact?: Contact;
  private system?: { start: Point[]; last: Point[]; began: number; drag?: Point; moved?: boolean; suppressTap: boolean };
  private beforeDrag?: Point;
  private tap?: { at: number; point: Point; multi: boolean; flush: () => void; timer: ReturnType<typeof setTimeout> };
  private coast?: ReturnType<typeof setTimeout>;

  constructor(private readonly ops: {
    mode: Mode;
    frame: Frame;
    pointer: () => Point;
    move: (point: Point) => void;
    send: (event: DesktopInput) => void;
    finishMotion?: () => void;
    canCoast?: () => boolean;
    navigate: (from: Point, to: Point, factor: number) => void;
    resetZoom: (point: Point) => void;
    haptic: () => void;
    mac?: boolean;
    screen?: boolean;
    panPreview?: boolean;
    naturalScroll?: boolean;
    threeDrag?: boolean;
    locked?: Point;
    unlock?: () => void;
    zoomed?: () => void;
    assist?: boolean;
    consumed?: () => void;
  }) {}

  flushTap() {
    clearTimeout(this.coast);
    if (!this.tap) return;
    clearTimeout(this.tap.timer);
    this.tap.flush();
  }

  cancel() {
    clearTimeout(this.coast);
    if (this.beforeDrag) this.ops.move(this.beforeDrag);
    this.beforeDrag = undefined;
    this.system = undefined;
    this.contact = undefined;
    clearTimeout(this.tap?.timer);
    this.tap = undefined;
  }

  start(points: Point[], now: number) {
    clearTimeout(this.coast);
    const [a, b] = points;
    if (!a || points.length > 4) return this.cancel();
    if (this.system && points.length < this.system.start.length) return this.cancel();
    if (this.ops.screen && points.some(point => !remotePoint(this.ops.frame, point))) return this.cancel();
    const suppressTap = !!(this.contact?.moved || this.contact?.suppressTap || this.system?.moved || this.system?.suppressTap);
    if (this.ops.mode !== "view" && (points.length >= 3 || this.ops.assist)) {
      this.flushTap();
      this.cancel();
      if (!this.ops.mac) return;
      if (this.ops.mode === "direct" && points.some(p => !remotePoint(this.ops.frame, p))) return;
      const drag = points.length === 3 && this.ops.threeDrag !== false
        ? (this.ops.mode === "pad" ? this.ops.pointer() : remotePoint(this.ops.frame, centroid(points)) ?? undefined)
        : undefined;
      this.system = { start: points, last: points, began: now, drag, suppressTap };
      return;
    }
    if (points.length > 2) return this.cancel();
    const { mode, frame } = this.ops;
    const origin = mode === "pad" ? this.ops.pointer() : remotePoint(frame, a);
    if (!origin || (b && mode !== "pad" && !remotePoint(frame, b))) return this.cancel();
    if (b) {
      const invalid = this.contact?.dragging || this.contact?.cancelled;
      if (invalid) return this.cancel();
    }
    const start = b ? center(a, b) : a;
    // Compare the second landing, not its release. A pause while the second
    // finger lands must not open the context menu halfway through a double tap.
    if (this.tap && this.tap.multi === !!b && now - this.tap.at <= tapWindow(!!b) && distance(start, this.tap.point) <= 22) {
      clearTimeout(this.tap.timer);
    }
    const stroke = b && mode === "pad" && !(this.ops.screen && this.ops.panPreview)
      ? new TrackpadStroke(a, b, this.ops.screen ? "screen" : this.ops.mac ? "mac" : "preview", this.ops.naturalScroll !== false)
      : undefined;
    this.contact = { start, last: start, began: now, origin, moved: false, suppressTap,
      ...(b && { multi: true, span: distance(a, b), stroke, first: a }) };
  }

  move(points: Point[], now: number) {
    if (this.system) {
      const { start, drag } = this.system;
      if (!points[0] || !start[0] || points.length !== start.length) return;
      this.system.last = points;
      const from = centroid(start);
      const to = centroid(points);
      if (distance(from, to) >= 8) this.system.moved = true;
      if (points.some((point, index) => distance(point, start[index]!) >= 8)) this.system.suppressTap = true;
      if (drag) {
        if (!this.system.moved) return;
        this.beforeDrag ??= this.ops.pointer();
        const { width, height } = this.ops.frame;
        if (!(width > 0 && height > 0)) return this.cancel();
        const x = clamp(drag.x + (to.x - from.x) / width, 0, 0.9999);
        const y = clamp(drag.y + (to.y - from.y) / height, 0, 0.9999);
        this.ops.move({ x, y });
      }
      return;
    }
    const c = this.contact;
    const [a, b] = points;
    if (!c || c.cancelled || !a || Boolean(b) !== Boolean(c.multi)) return;
    const { mode, frame, send } = this.ops;
    if (b && c.stroke) {
      const update = c.stroke.update(a, b, now);
      if (!c.moved && c.stroke.moved) this.flushTap();
      c.moved = c.stroke.moved;
      if (update?.kind === "scroll") {
        send({ action: "scroll", ...c.origin, dx: update.dx, dy: update.dy });
      } else if (update?.kind === "key") {
        send({ action: "press", key: update.key });
      } else if (update?.kind === "zoom") {
        const anchor = screenPoint(frame, c.origin);
        this.ops.navigate(this.ops.screen ? update.from : anchor, this.ops.screen ? update.to : anchor, update.factor);
        c.navigated = true;
      }
      return;
    }
    const p = b ? center(a, b) : a;
    const span = b ? distance(a, b) : 0;
    const slop = b || mode === "pad" ? 2 : 8;
    if (!c.moved && distance(c.start, p) < slop && Math.abs((c.span ?? 0) - span) < slop) {
      if (b && c.first && distance(a, c.first) >= 6) c.cancelled = true;
      return;
    }
    if (!c.moved) this.flushTap();
    if (!c.moved && !b && now - c.began >= 450 && mode !== "view") {
      c.dragging = true;
      this.beforeDrag = this.ops.pointer();
      this.ops.haptic();
    }
    c.moved = true;
    const dx = p.x - c.last.x;
    const dy = p.y - c.last.y;
    if (mode === "pad" && !b) {
      if (!(frame.width > 0 && frame.height > 0)) return;
      if (this.ops.locked) this.beforeDrag ??= this.ops.pointer();
      // Use the displayed frame for equal travel on both axes at any zoom.
      // Integrate from the clamped cursor so reversing at an edge reacts immediately.
      const cursor = this.ops.pointer();
      const target = {
        x: clamp(cursor.x + dx / frame.width, 0, 0.9999),
        y: clamp(cursor.y + dy / frame.height, 0, 0.9999),
      };
      this.ops.move(target);
      if (!c.dragging && !this.ops.locked) send({ action: "move", ...target });
    } else if (b || mode === "view") {
      this.ops.navigate(c.last, p, b && c.span ? span / c.span : 1);
      c.navigated = true;
      c.span = span;
    } else if (c.dragging) {
      const target = remotePoint(frame, p);
      if (!target) return this.cancel();
      else this.ops.move(target);
    }
    c.last = p;
  }

  end(now: number) {
    const pending = this.contact?.stroke?.pending;
    if (pending) this.move(pending, now);
    if (this.system) {
      const { start, last, drag, moved, began, suppressTap } = this.system;
      this.system = undefined;
      this.beforeDrag = undefined;
      if (start.length === 3 && !suppressTap && !moved && now - began < 350) {
        this.ops.send({ action: "press", key: "ctrl+cmd+d" });
      } else if (drag) {
        const end = this.ops.pointer();
        if (moved && distance(drag, end) > 0) this.ops.send({ action: "drag", ...drag, x2: end.x, y2: end.y });
      } else {
        const key = systemGesture(start, last);
        if (key) this.ops.send({ action: "press", key });
      }
      this.ops.consumed?.();
      return;
    }
    const c = this.contact;
    this.contact = undefined;
    this.beforeDrag = undefined;
    if (!c || c.cancelled) return;
    const { mode, send, frame } = this.ops;
    // Submit a single drag only on release. No remote mouse-down survives interruption.
    if (c.multi && c.navigated && (mode !== "pad" || this.ops.screen)) this.ops.zoomed?.();
    if (mode === "pad" && this.ops.locked && !c.multi) {
      const end = this.ops.pointer();
      if (c.moved) send({ action: "drag", ...this.ops.locked, x2: end.x, y2: end.y });
      this.ops.unlock?.();
      return;
    }
    if (c.dragging) {
      const end = this.ops.pointer();
      send({ action: "drag", ...c.origin, x2: end.x, y2: end.y });
      return;
    }
    if (c.moved || c.suppressTap || now - c.began >= 450) {
      if (c.moved && mode === "pad") this.ops.finishMotion?.();
      this.flushTap();
      const tail = c.stroke?.momentum(now);
      if (tail && this.ops.canCoast?.()) {
        const { dx, dy, count } = tail;
        const started = Date.now();
        const step = (index: number) => {
          this.coast = setTimeout(() => {
            if (!this.ops.canCoast?.() || Date.now() - started > 220) return;
            send({ action: "scroll", ...c.origin, dx, dy });
            if (index + 1 < count) step(index + 1);
          }, 24 + 14 * index);
        };
        step(0);
      }
      return;
    }
    const point = mode === "pad" ? c.origin : remotePoint(frame, c.start);
    if (!point) return;
    if (mode === "direct") this.ops.move(point);
    if (c.multi && mode !== "pad") {
      this.flushTap();
      if (mode !== "view") send({ action: "right_click", ...point });
      return;
    }
    const multi = !!c.multi;
    const interval = tapWindow(multi);
    const prev = this.tap;
    if (prev) {
      this.cancel();
      if (prev.multi === multi && c.began - prev.at <= interval && distance(prev.point, c.start) <= 22) {
        if (multi) this.ops.resetZoom(screenPoint(frame, point));
        else if (mode === "view") this.ops.resetZoom(c.start);
        else send({ action: "double_click", ...point });
        return;
      }
      prev.flush();
    }
    const single = () => {
      this.tap = undefined;
      if (mode !== "view") send({ action: multi ? "right_click" : "click", ...point });
    };
    this.tap = { at: now, point: c.start, multi, flush: single, timer: setTimeout(single, interval) };
  }
}
