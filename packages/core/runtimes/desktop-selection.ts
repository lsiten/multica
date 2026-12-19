import type { Point } from "./desktop-gestures";
export type Box = { x: number; y: number; w: number; h: number };
export function selection(a: Point, b: Point): Box | null {
  const x = Math.max(0, Math.min(a.x, b.x)), y = Math.max(0, Math.min(a.y, b.y));
  const w = Math.min(1, Math.max(a.x, b.x)) - x, h = Math.min(1, Math.max(a.y, b.y)) - y;
  return w >= 0.02 && h >= 0.02 ? { x, y, w, h } : null;
}
