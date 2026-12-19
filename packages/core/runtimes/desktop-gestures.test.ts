// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { CameraFrames, moveCamera, DesktopGestures, desktopFrame, fit, remotePoint, type Mode, type Point } from "./desktop-gestures";

const frame = desktopFrame(400, 400, 2, fit);
const a = { x: 100, y: 150 };
const b = { x: 200, y: 200 };
function setup(mode: Mode, screen = false, display = frame) {
  vi.useFakeTimers();
  let cursor = { x: 0.5, y: 0.5 };
  const ops = { mode, screen, frame: display, pointer: () => cursor, move: (p: Point) => { cursor = p; },
    send: vi.fn(), navigate: vi.fn(), resetZoom: vi.fn(), haptic: vi.fn() };
  return { ...ops, gestures: new DesktopGestures(ops) };
}
afterEach(() => { vi.useRealTimers(); });

it("maps only real video pixels, including a cropped zoomed frame", () => {
  expect(remotePoint(frame, { x: 12, y: 99 })).toBeNull();
  expect(remotePoint(frame, { x: 400, y: 200 })).toBeNull();
  expect(remotePoint(frame, { x: 0, y: 100 })).toEqual({ x: 0, y: 0 });
  expect(remotePoint(frame, b)).toEqual({ x: 0.5, y: 0.5 });
  expect(remotePoint(desktopFrame(400, 400, 2, { x: 200, y: 0, zoom: 2 }), b)).toEqual({ x: 0.25, y: 0.5 });
});
it("never emits input from view-only taps, pinch or pan", () => {
  const { gestures, send, navigate, resetZoom } = setup("view");
  for (const at of [0, 150]) { gestures.start([a], at); gestures.end(at + 25); }
  gestures.start([a, b], 300);
  gestures.move([a, { x: 280, y: 240 }], 360);
  gestures.end(400);
  vi.runAllTimers();
  expect(resetZoom).toHaveBeenCalledWith(a);
  expect(navigate).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
it("cancels taps on interruption and discriminates double and two-finger taps", () => {
  const { gestures, send } = setup("direct");
  gestures.start([a], 0); gestures.end(10); gestures.cancel();
  gestures.start([{ x: 1, y: 1 }], 25); gestures.end(30);
  for (const at of [50, 160]) { gestures.start([a], at); gestures.end(at + 25); }
  gestures.start([a], 400); gestures.start([a, b], 410); gestures.end(460);
  vi.runAllTimers();
  expect(send.mock.calls).toEqual([[{ action: "double_click", x: 0.25, y: 0.25 }],
    [{ action: "right_click", x: 0.375, y: 0.375 }]]);
});
it("submits only completed long drags and does not click after a swipe", () => {
  const { gestures, send } = setup("direct");
  gestures.start([a], 0); gestures.move([b], 30); gestures.end(40);
  gestures.start([a], 100); gestures.move([b], 560); gestures.cancel();
  gestures.start([a], 700); gestures.move([b], 1200); gestures.end(1300);
  vi.runAllTimers();
  expect(send.mock.calls).toEqual([[{ action: "drag", x: 0.25, y: 0.25, x2: 0.5, y2: 0.5 }]]);
});
it("uses relative pad movement, then clicks and scrolls at that pointer", () => {
  const { gestures, send } = setup("pad");
  gestures.start([a], 0); gestures.move([{ x: 180, y: 150 }], 20); gestures.end(30);
  gestures.start([a], 50); gestures.end(70); vi.advanceTimersByTime(310);
  gestures.start([a, b], 500);
  gestures.move([{ x: 100, y: 160 }, { x: 200, y: 210 }], 540);
  gestures.end(560);
  expect(send.mock.calls.map(([event]) => event)).toEqual([
    { action: "move", x: 0.7, y: 0.5 }, { action: "click", x: 0.7, y: 0.5 },
    { action: "scroll", x: 0.7, y: 0.5, dx: 0, dy: -10 },
  ]);
});

it("tracks fine motion in screen pixels and reverses immediately at the edge", () => {
  const { gestures, pointer } = setup("pad");
  gestures.start([a], 0);
  gestures.move([{ x: 104, y: 154 }], 15);
  expect(pointer()).toEqual({ x: 0.51, y: 0.52 });
  gestures.move([{ x: 350, y: 154 }], 30);
  expect(pointer().x).toBe(0.9999);
  gestures.move([{ x: 346, y: 154 }], 45);
  expect(pointer().x).toBeCloseTo(0.9899);
});

it("moves by the same visible distance when the video is zoomed in", () => {
  const zoomed = desktopFrame(400, 400, 2, { ...fit, zoom: 2 });
  const { gestures, pointer } = setup("pad", false, zoomed);
  gestures.start([a], 0);
  gestures.move([{ x: a.x + 40, y: a.y + 40 }], 20);
  expect(pointer()).toEqual({ x: 0.55, y: 0.6 });
});

it("sends a pending tap before a new swipe so it cannot move the cursor back", () => {
  const { gestures, send } = setup("pad");
  gestures.start([a], 0);
  gestures.end(30);
  gestures.start([a], 90);
  gestures.move([b], 100);
  gestures.end(120);
  vi.runAllTimers();
  expect(send.mock.calls).toEqual([
    [{ action: "click", x: 0.5, y: 0.5 }],
    [{ action: "move", x: 0.75, y: 0.75 }],
  ]);
});

it("keeps the virtual pointer in sync after direct clicks so trackpad moves do not jump back", () => {
  const { gestures, pointer, send } = setup("direct");
  gestures.start([a], 0);
  gestures.end(20);
  vi.advanceTimersByTime(300);
  expect(pointer()).toEqual({ x: 0.25, y: 0.25 });
  for (const at of [400, 500]) {
    gestures.start([b], at);
    gestures.end(at + 20);
  }
  expect(pointer()).toEqual({ x: 0.5, y: 0.5 });
  gestures.start([a], 700);
  gestures.start([a, b], 710);
  gestures.end(740);
  expect(pointer()).toEqual({ x: 0.375, y: 0.375 });
  expect(send.mock.calls).toEqual([
    [{ action: "click", x: 0.25, y: 0.25 }],
    [{ action: "double_click", x: 0.5, y: 0.5 }],
    [{ action: "right_click", x: 0.375, y: 0.375 }],
  ]);
});

it("ignores letterboxing even when a landscape screen doubles as the trackpad", () => {
  const { gestures, send } = setup("pad", true);
  gestures.start([{ x: 40, y: 4 }], 0);
  gestures.move([b], 50);
  gestures.end(75);
  vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});

it("keeps the same remote pixel under the pinch midpoint and clamps at the edge", () => {
  const area = { width: 400, height: 200 };
  const next = moveCamera(area, 2, fit, a, {x: 110, y: 155}, 2);
  expect(remotePoint(desktopFrame(400,200,2,next), {x:110,y:155})).toEqual({x:0.25,y:0.75});
  expect(moveCamera(area, 2, next, a, b, 0.1)).toEqual(fit);
  const edge = moveCamera(area, 2, next, a, {x:2000,y:2000},1);
  expect(desktopFrame(400,200,2,edge)).toMatchObject({x:0,y:0});
});

it("uses close-together pinch samples on the landscape screen without sending wheel events", () => {
  const { gestures, navigate, send } = setup("pad", true);
  gestures.start([a,b], 0);
  gestures.move([a, { x: 204, y: 200 }], 8);
  gestures.move([a, { x: 210, y: 200 }], 16);
  gestures.end(20);
  expect(navigate).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it("combines changes before paint without losing deltas, and cancels on unmount", () => {
  const queue = new Map<number, () => void>();
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => { queue.set(1, cb); return 1; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queue.delete(id));
  try {
    const paint = vi.fn();
    const frames = new CameraFrames(paint);
    for (let i=0;i<6;i++) frames.push(fit, old => ({ ...old, x: old.x + 1 }));
    expect(paint).not.toHaveBeenCalled();
    queue.get(1)?.();
    expect(paint).toHaveBeenCalledExactlyOnceWith({ ...fit, x: 6 });
    // The next hardware sample can arrive before React commits the last paint.
    frames.push(fit, old => ({ ...old, x: old.x + 1 }));
    queue.get(1)?.();
    expect(paint).toHaveBeenLastCalledWith({ ...fit, x: 7 });
    frames.rendered({ ...fit, x: 7 });
    frames.push(fit, old => old);
    frames.cancel();
    expect(queue.size).toBe(0);
  } finally { vi.unstubAllGlobals(); }
});
