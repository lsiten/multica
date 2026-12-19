import { systemGesture } from "./desktop-tools";
import type { AgentDesktopControlInput } from "../types/vscreen";

export type DesktopInput = Omit<AgentDesktopControlInput, "source">;
export type Point = { x: number; y: number };
export type Frame = Point & { width: number; height: number };
export type Camera = Point & { zoom: number };
export const fit: Camera = { x: 0, y: 0, zoom: 1 };
export type Mode = "view" | "pad" | "direct";
const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const center = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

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

type Contact = { start: Point; last: Point; began: number; moved: boolean; origin: Point;
  span?: number; multi?: boolean; dragging?: boolean; cancelled?: boolean };

export class DesktopGestures {
  private contact?: Contact;
  private system?: { start: Point[]; last: Point[]; drag?: Point };
  private tap?: { at: number; point: Point; flush: () => void; timer: ReturnType<typeof setTimeout> };

  constructor(private readonly ops: {
    mode: Mode;
    frame: Frame;
    pointer: () => Point;
    move: (point: Point) => void;
    send: (event: DesktopInput) => void;
    navigate: (from: Point, to: Point, factor: number) => void;
    resetZoom: (point: Point) => void;
    haptic: () => void;
    mac?: boolean;
    screen?: boolean;
    threeDrag?: boolean;
    locked?: Point;
    unlock?: () => void;
    zoomed?: () => void;
    assist?: boolean;
    consumed?: () => void;
  }) {}

  flushTap() {
    if (!this.tap) return;
    clearTimeout(this.tap.timer);
    this.tap.flush();
  }

  cancel() {
    this.system = undefined;
    this.contact = undefined;
    clearTimeout(this.tap?.timer);
    this.tap = undefined;
  }

  start(points: Point[], now: number) {
    const [a, b] = points;
    if (!a || points.length > 4) return this.cancel();
    if (this.ops.screen && points.some(point => !remotePoint(this.ops.frame, point))) return this.cancel();
    if (this.ops.mode !== "view" && (points.length >= 3 || this.ops.assist)) {
      this.cancel();
      if (!this.ops.mac) return;
      if (this.ops.mode === "direct" && points.some(p => !remotePoint(this.ops.frame, p))) return;
      if (points.length === 3 && this.ops.threeDrag === false) return;
      const drag = points.length === 3 ? (this.ops.mode === "pad" ? this.ops.pointer() : remotePoint(this.ops.frame, a) ?? undefined) : undefined;
      this.system = { start: points, last: points, drag };
      return;
    }
    if (points.length > 2) return this.cancel();
    const { mode, frame } = this.ops;
    const origin = mode === "pad" ? this.ops.pointer() : remotePoint(frame, a);
    if (!origin || (b && mode !== "pad" && !remotePoint(frame, b))) return this.cancel();
    if (b) {
      const invalid = this.contact?.dragging || this.contact?.cancelled;
      this.cancel();
      if (invalid) return;
    }
    const start = b ? center(a, b) : a;
    this.contact = { start, last: start, began: now, origin, moved: false,
      ...(b && { multi: true, span: distance(a, b) }) };
  }

  move(points: Point[], now: number) {
    if (this.system) {
      const { start, drag } = this.system;
      if (!points[0] || !start[0] || points.length !== start.length) return;
      this.system.last = points;
      if (drag) {
        const { width, height } = this.ops.frame;
        if (!(width > 0 && height > 0)) return this.cancel();
        const x = drag.x + (points[0].x - start[0].x) / width;
        const y = drag.y + (points[0].y - start[0].y) / height;
        if (x < 0 || x >= 1 || y < 0 || y >= 1) return this.cancel();
        this.ops.move({ x, y });
      }
      return;
    }
    const c = this.contact;
    const [a, b] = points;
    if (!c || c.cancelled || !a || Boolean(b) !== Boolean(c.multi)) return;
    const { mode, frame, send } = this.ops;
    const p = b ? center(a, b) : a;
    const span = b ? distance(a, b) : 0;
    const navigate = !!b && (mode !== "pad" || this.ops.screen);
    const slop = navigate || (mode === "pad" && !b) ? 2 : 8;
    if (!c.moved && distance(c.start, p) < slop && Math.abs((c.span ?? 0) - span) < slop) return;
    if (!c.moved) this.flushTap();
    if (!c.moved && !b && now - c.began >= 450 && mode !== "view") {
      c.dragging = true;
      this.ops.haptic();
    }
    c.moved = true;
    const dx = p.x - c.last.x;
    const dy = p.y - c.last.y;
    if (mode === "pad" && !navigate) {
      if (b) {
        if (Math.abs((c.span ?? span) - span) >= 8) c.cancelled = true;
        else if (Math.round(dx) || Math.round(dy)) send({ action: "scroll", ...c.origin,
          dx: clamp(Math.round(-dx) || 0, -200, 200), dy: clamp(Math.round(-dy) || 0, -200, 200) });
      } else {
        if (!(frame.width > 0 && frame.height > 0)) return;
        // Use the displayed frame for equal travel on both axes at any zoom.
        // Integrate from the clamped cursor so reversing at an edge reacts immediately.
        const cursor = this.ops.pointer();
        const target = {
          x: clamp(cursor.x + dx / frame.width, 0, 0.9999),
          y: clamp(cursor.y + dy / frame.height, 0, 0.9999),
        };
        this.ops.move(target);
        if (!c.dragging && !this.ops.locked) send({ action: "move", ...target });
      }
    } else if (b || mode === "view") {
      this.ops.navigate(c.last, p, b && c.span ? span / c.span : 1);
      c.span = span;
    } else if (c.dragging) {
      const target = remotePoint(frame, p);
      if (!target) c.cancelled = true;
      else this.ops.move(target);
    }
    c.last = p;
  }

  end(now: number) {
    if (this.system) {
      const { start, last, drag } = this.system;
      this.system = undefined;
      if (drag) {
        const end = this.ops.pointer();
        if (start[0] && last[0] && distance(start[0], last[0]) >= 8) this.ops.send({ action: "drag", ...drag, x2: end.x, y2: end.y });
      } else {
        const key = systemGesture(start, last);
        if (key) this.ops.send({ action: "press", key });
      }
      this.ops.consumed?.();
      return;
    }
    const c = this.contact;
    this.contact = undefined;
    if (!c || c.cancelled) return;
    const { mode, send, frame } = this.ops;
    // Submit a single drag only on release. No remote mouse-down survives interruption.
    if (c.multi && c.moved && (mode !== "pad" || this.ops.screen)) this.ops.zoomed?.();
    if (mode === "pad" && this.ops.locked && !c.multi) {
      const end = this.ops.pointer();
      send({ action: "drag", ...this.ops.locked, x2: end.x, y2: end.y });
      this.ops.unlock?.();
      return;
    }
    if (c.dragging) {
      const end = this.ops.pointer();
      send({ action: "drag", ...c.origin, x2: end.x, y2: end.y });
      return;
    }
    if (c.moved || now - c.began >= 450) return;
    const point = mode === "pad" ? c.origin : remotePoint(frame, c.start);
    if (!point) return;
    if (mode === "direct") this.ops.move(point);
    if (c.multi) {
      if (mode !== "view") send({ action: "right_click", ...point });
      return;
    }
    const prev = this.tap;
    if (prev) {
      this.cancel();
      if (now - prev.at <= 240 && distance(prev.point, c.start) <= 22) {
        if (mode === "view") this.ops.resetZoom(c.start);
        else send({ action: "double_click", ...point });
        return;
      }
      prev.flush();
    }
    const single = () => {
      this.tap = undefined;
      if (mode !== "view") send({ action: "click", ...point });
    };
    this.tap = { at: now, point: c.start, flush: single, timer: setTimeout(single, 240) };
  }
}
