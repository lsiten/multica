import type { Point } from "./desktop-gestures";

// The desktop wheel accepts whole lines, while touch positions are fractional
// screen points. Round the complete displacement, never individual samples.
const pointsPerLine = 16;
const lines = (points: number) => Math.sign(points) * Math.round(Math.abs(points) / pointsPerLine);
const span = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

type PadUpdate =
  | { kind: "scroll"; dx: number; dy: number }
  | { kind: "zoom"; from: Point; to: Point; factor: number }
  | { kind: "key"; key: string };

// Classify a two-finger stroke once. Finger separation naturally changes
// during travel, especially when the fingers do not land at the same time.
export class TrackpadStroke {
  private readonly start: Point;
  private readonly initialSpan: number;
  private last: Point;
  private lastSpan: number;
  private intent?: "scroll" | "pinch" | "rotate";
  private axis?: "x" | "y";
  private sentX = 0;
  private sentY = 0;
  private zoomSteps = 0;
  private lastKeyAt = -Infinity;
  private lastAt = -Infinity;
  private velocity = { x: 0, y: 0 };
  private samples = 0;
  pending?: [Point, Point];
  moved = false;

  constructor(
    private readonly a: Point,
    private readonly b: Point,
    private readonly target: "screen" | "mac" | "preview",
    private readonly natural: boolean,
  ) {
    this.start = this.last = midpoint(a, b);
    this.initialSpan = this.lastSpan = span(a, b);
  }

  update(a: Point, b: Point, now: number): PadUpdate | undefined {
    const center = midpoint(a, b);
    const width = span(a, b);
    const x = center.x - this.start.x;
    const y = center.y - this.start.y;
    const travel = Math.hypot(x, y);
    const separation = Math.abs(width - this.initialSpan);
    if (!this.intent) {
      const cross = Math.abs((this.b.x - this.a.x) * (b.y - a.y) - (this.b.y - this.a.y) * (b.x - a.x));
      const turn = cross / Math.max(this.initialSpan, 1);
      if (!this.moved && Math.max(travel, separation, turn) >= 6) {
        this.moved = true;
        // Some touch drivers report one finger before the matching sample.
        // Give it one update to catch up, then accept an anchored pinch.
        if (this.target !== "screen" && Math.min(span(a, this.a), span(b, this.b)) < 2) {
          this.pending = [a, b];
          return;
        }
      }
      this.pending = undefined;
      if (turn >= Math.max(6, width * 0.12) && turn > Math.max(separation, travel * 1.4)) {
        this.intent = "rotate";
      } else if (travel >= 6 && travel >= separation * 0.8) {
        this.intent = "scroll";
        if (Math.abs(x) > 2.5 * Math.abs(y)) this.axis = "x";
        if (Math.abs(y) > 2.5 * Math.abs(x)) this.axis = "y";
      } else if (separation >= (this.target === "screen" ? 3 : 10) && separation > travel * 1.25) {
        this.intent = "pinch";
        this.moved = true;
      }
    }
    if (this.intent === "scroll") {
      if (this.axis === "x" && Math.abs(y) > Math.max(12, Math.abs(x) * 0.5)) this.axis = undefined;
      if (this.axis === "y" && Math.abs(x) > Math.max(12, Math.abs(y) * 0.5)) this.axis = undefined;
      const sign = this.natural ? 1 : -1;
      const elapsed = now - this.lastAt;
      if (elapsed > 0 && elapsed <= 50) {
        const vx = this.axis === "y" ? 0 : sign * (this.last.x - center.x) / elapsed;
        const vy = this.axis === "x" ? 0 : sign * (center.y - this.last.y) / elapsed;
        if (vx * this.velocity.x + vy * this.velocity.y <= 0) this.samples = 0;
        const weight = this.samples ? 0.4 : 0;
        this.velocity = { x: this.velocity.x * weight + vx * (1 - weight), y: this.velocity.y * weight + vy * (1 - weight) };
        this.samples++;
      } else {
        this.samples = 0;
      }
      this.lastAt = now;
      this.last = center;
      const nextX = this.axis === "y" ? 0 : lines(-x * sign);
      const nextY = this.axis === "x" ? 0 : lines(y * sign);
      const dx = nextX - this.sentX;
      const dy = nextY - this.sentY;
      this.sentX = nextX;
      this.sentY = nextY;
      if (dx || dy) return { kind: "scroll", dx: dx || 0, dy: dy || 0 };
    }
    if (this.intent !== "pinch" || !width || !this.lastSpan) return;
    if (this.target === "mac") {
      // The input engine has no native magnification event. Limit discrete
      // application shortcuts so a high-rate pinch cannot flood the queue.
      const steps = Math.max(-4, Math.min(4, Math.trunc(3 * Math.log2(width / this.initialSpan))));
      if (steps === this.zoomSteps || now - this.lastKeyAt < 90) return;
      const direction = Math.sign(steps - this.zoomSteps);
      this.zoomSteps += direction;
      this.lastKeyAt = now;
      return { kind: "key", key: direction > 0 ? "cmd+equal" : "cmd+minus" };
    }
    const update = { kind: "zoom" as const, from: this.last, to: center, factor: width / this.lastSpan };
    this.last = center;
    this.lastSpan = width;
    return update;
  }

  // Require a sustained flick, not a single coalesced sample or a pause at
  // lift. A short deceleration is interruptible even on a slow display.
  momentum(now: number) {
    if (this.samples < 2 || now - this.lastAt > 48) return;
    const { x, y } = this.velocity;
    const speed = Math.max(Math.abs(x), Math.abs(y));
    if (speed < 1) return;
    const count = Math.min(4, 1 + Math.floor((speed - 1) * 3));
    return { count, dx: Math.round(x / speed) || 0, dy: Math.round(y / speed) || 0 };
  }
}
