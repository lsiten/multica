// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { CameraFrames, moveCamera, DesktopGestures, desktopFrame, fit, remotePoint, type Mode, type Point } from "./desktop-gestures";

const frame = desktopFrame(400, 400, 2, fit);
const a = { x: 100, y: 150 };
const b = { x: 200, y: 200 };
function setup(mode: Mode, screen = false, display = frame, extra: Partial<ConstructorParameters<typeof DesktopGestures>[0]> = {}) {
  vi.useFakeTimers();
  let cursor = { x: 0.5, y: 0.5 };
  const ops = { mode, screen, frame: display, pointer: () => cursor, move: (p: Point) => { cursor = p; },
    send: vi.fn(), navigate: vi.fn(), resetZoom: vi.fn(), haptic: vi.fn() };
  return { ...ops, gestures: new DesktopGestures({ ...ops, ...extra }) };
}
afterEach(() => { vi.useRealTimers(); });

function pair(dx = 0, dy = 0, spread = 0) {
  return [{ x: 130 + dx - spread / 2, y: 230 + dy }, { x: 210 + dx + spread / 2, y: 230 + dy }];
}

it.each([false, true])("keeps scrolling through finger drift on a pad (landscape: %s)", (screen) => {
  const { gestures, send, navigate, pointer } = setup("pad", screen, frame, { mac: true });
  gestures.start(pair(), 0);
  for (let i = 1; i <= 30; i++) gestures.move(pair(i % 3, -i * 4, i * 0.8), i * 16);
  gestures.end(490);
  vi.runAllTimers();
  expect(send.mock.calls.map(([event]) => event)).toEqual(
    Array.from({ length: 8 }, () => ({ action: "scroll", x: 0.5, y: 0.5, dx: 0, dy: -1 })),
  );
  expect(navigate).not.toHaveBeenCalled();
  expect(pointer()).toEqual({ x: 0.5, y: 0.5 });
});

it("accumulates fractional samples, preserves diagonal travel and immediately reverses", () => {
  const { gestures, send } = setup("pad");
  gestures.start(pair(), 0);
  for (let i = 1; i <= 120; i++) gestures.move(pair(i * 0.4, i * 0.4), i * 8);
  gestures.move(pair(32, 32), 1000);
  gestures.end(1010);
  expect(send.mock.calls.map(([{ dx, dy }]) => [dx, dy])).toEqual([[-1, 1], [-1, 1], [-1, 1], [1, -1]]);
});

it("does not saw back and forth when two resting fingers straddle a wheel line", () => {
  const { gestures, send } = setup("pad");
  gestures.start(pair(), 0);
  [8.2, 7.8, 8.1, 7.9, 8.4, 7.9, 16, 24.1, 23.9, 24.2, 9].forEach((dy, index) =>
    gestures.move(pair(0, dy), 16 * (index + 1)));
  gestures.end(195);
  expect(send.mock.calls.map(([event]) => event.dy)).toEqual([1, 1, -1]);
});

it("responds to a deliberate turn without dumping all previous axis drift", () => {
  const { gestures, send } = setup("pad");
  gestures.start(pair(), 0);
  for (let i = 1; i <= 12; i++) gestures.move(pair(i * 2, i * 16), i * 16);
  expect(send.mock.calls.every(([event]) => event.dx === 0)).toBe(true);
  for (let i = 1; i <= 4; i++) gestures.move(pair(24 + i * 8, 192), 192 + i * 16);
  gestures.end(270);
  expect(send.mock.calls.filter(([event]) => !!event.dx).map(([event]) => event.dx)).toEqual([-1, -1]);
});

it("keeps a parallel swipe with uneven finger travel out of pinch mode", () => {
  const { gestures, send, navigate } = setup("pad", false, frame, { mac: true });
  const [a, b] = pair();
  gestures.start(pair(), 0);
  gestures.move([{ ...a!, x: 133 }, { ...b!, x: 228 }], 16);
  gestures.move(pair(32), 32);
  gestures.end(50);
  expect(send.mock.calls.map(([event]) => [event.action, event.dx])).toEqual([["scroll", -1], ["scroll", -1]]);
  expect(navigate).not.toHaveBeenCalled();
});

it("waits for the lagging finger and still supports an anchored pinch on release", () => {
  const { gestures, send } = setup("pad", false, frame, { mac: true });
  const [first, second] = pair();
  gestures.start(pair(), 0);
  gestures.move([{ x: first!.x - 32, y: first!.y }, second!], 15);
  gestures.move(pair(-32), 21);
  gestures.end(25);
  gestures.start(pair(), 100);
  gestures.move([{ x: first!.x - 32, y: first!.y }, second!], 165);
  gestures.end(175);
  expect(send.mock.calls).toEqual([
    [{ action: "scroll", x: 0.5, y: 0.5, dx: 2, dy: 0 }],
    [{ action: "press", key: "cmd+equal" }],
  ]);
});

it("reverses both axes when natural scrolling is disabled, without changing pointer movement", () => {
  const { gestures, send } = setup("pad", false, frame, { naturalScroll: false });
  gestures.start(pair(), 0);
  gestures.move(pair(32, -48), 120);
  gestures.end(140);
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "scroll", x: 0.5, y: 0.5, dx: 2, dy: 3 });
});

it("keeps a zoomed landscape preview pannable without scrolling the host", () => {
  const { gestures, send, navigate } = setup("pad", true, frame, { panPreview: true });
  gestures.start(pair(), 0);
  gestures.move(pair(40), 70);
  gestures.end(95);
  expect(navigate).toHaveBeenCalledWith({ x: 170, y: 230 }, { x: 210, y: 230 }, 1);
  expect(send).not.toHaveBeenCalled();
});

it("turns deliberate pad pinches into bounded app zoom shortcuts on Mac only", () => {
  const { gestures, send } = setup("pad", false, frame, { mac: true });
  gestures.start(pair(), 0);
  for (let i = 1; i <= 64; i++) gestures.move(pair(0, 0, i * 2), i * 8);
  gestures.end(520);
  gestures.start(pair(), 600);
  gestures.move(pair(0, 0, -42), 740);
  gestures.end(770);
  expect(send.mock.calls.map(([event]) => event.key)).toEqual(["cmd+equal", "cmd+equal", "cmd+equal", "cmd+equal", "cmd+minus"]);
  const other = setup("pad");
  other.gestures.start(pair(), 0);
  other.gestures.move(pair(0, 0, 40), 80);
  other.gestures.end(100);
  expect(other.send).not.toHaveBeenCalled();
  expect(other.navigate).toHaveBeenCalledWith({ x: 200, y: 200 }, { x: 200, y: 200 }, 1.5);
});

it.each(["pad", "direct"] as const)("never treats rotation as a secondary click in %s mode", mode => {
  const { gestures, send } = setup(mode, false, frame, { mac: true });
  gestures.start(pair(), 0);
  gestures.move([{ x: 138, y: 206 }, { x: 202, y: 254 }], 70);
  gestures.end(120);
  vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});

it("uses second contact time for a two-finger double tap and never leaks a context menu", () => {
  const { gestures, send, resetZoom } = setup("pad");
  gestures.start(pair(), 0);
  gestures.end(50);
  vi.advanceTimersByTime(320);
  gestures.start([pair()[0]!], 370);
  gestures.start(pair(4), 378);
  vi.advanceTimersByTime(90);
  gestures.end(468);
  vi.runAllTimers();
  expect(resetZoom).toHaveBeenCalledExactlyOnceWith({ x: 200, y: 200 });
  expect(send).not.toHaveBeenCalled();
  gestures.start(pair(), 1000);
  gestures.end(1070);
  vi.runAllTimers();
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "right_click", x: 0.5, y: 0.5 });
});

it("does not turn a change in finger count during travel into a click or lookup", () => {
  const { gestures, send } = setup("pad", false, frame, { mac: true });
  gestures.start([a], 0);
  gestures.move([b], 40);
  gestures.start(pair(), 48);
  gestures.end(92);
  gestures.start(pair(), 150);
  gestures.move(pair(0, -32), 190);
  gestures.start([...pair(0, -32), a], 200);
  gestures.end(240);
  vi.runAllTimers();
  expect(send.mock.calls.map(([event]) => event.action)).toEqual(["move", "scroll"]);
});

it("rolls back an interrupted drag preview and never leaves a remote mouse button down", () => {
  const { gestures, pointer, send } = setup("pad", false, frame, { mac: true });
  gestures.start([a], 0);
  gestures.move([b], 500);
  expect(pointer()).toEqual({ x: 0.75, y: 0.75 });
  gestures.cancel();
  expect(pointer()).toEqual({ x: 0.5, y: 0.5 });
  const fingers = [...pair(), a];
  gestures.start(fingers, 600);
  gestures.move(fingers.map(p => ({ ...p, x: p.x + 120 })), 670);
  expect(pointer().x).toBeCloseTo(0.8);
  gestures.cancel();
  expect(pointer()).toEqual({ x: 0.5, y: 0.5 });
  expect(send).not.toHaveBeenCalled();
});

it("uses three-finger desktop swipes instead of drags when three-finger drag is off", () => {
  const { gestures, send } = setup("pad", false, frame, { mac: true, threeDrag: false });
  const fingers = [...pair(), a];
  gestures.start(fingers, 0);
  gestures.move(fingers.map(p => ({ ...p, x: p.x - 60 })), 115);
  gestures.end(126);
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "press", key: "ctrl+right" });
});

it("distinguishes a three-finger tap, a centroid drag and an assisted page swipe", () => {
  const { gestures, send } = setup("pad", false, frame, { mac: true });
  const fingers = [...pair(), { x: 170, y: 180 }];
  gestures.start(fingers, 0);
  gestures.end(70);
  gestures.start(fingers, 100);
  gestures.move([fingers[2]!, fingers[0]!, fingers[1]!].map(p => ({ x: p.x - 40, y: p.y })), 190);
  gestures.end(200);
  expect(send.mock.calls).toEqual([
    [{ action: "press", key: "ctrl+cmd+d" }],
    [{ action: "drag", x: 0.5, y: 0.5, x2: 0.4, y2: 0.5 }],
  ]);
  const helper = setup("pad", false, frame, { mac: true, assist: true });
  for (const dx of [70, -70]) {
    helper.gestures.start(pair(), 300);
    helper.gestures.move(pair(dx), 390);
    helper.gestures.end(420);
  }
  expect(helper.send.mock.calls.map(([event]) => event.key)).toEqual(["cmd+leftbracket", "cmd+rightbracket"]);
});

it.each(["coast", "touch", "cancel", "slow", "pause"])("bounds scroll momentum after a flick (%s)", scenario => {
  const { gestures, send } = setup("pad", false, frame, { canCoast: () => scenario !== "slow" });
  gestures.start(pair(), 0);
  for (let i = 1; i <= 4; i++) gestures.move(pair(0, -i * 32), i * 16);
  gestures.end(scenario === "pause" ? 165 : 70);
  if (scenario === "touch") gestures.start([a], 80);
  if (scenario === "cancel") gestures.cancel();
  vi.advanceTimersByTime(400);
  expect(send).toHaveBeenCalledTimes(scenario === "coast" ? 8 : 4);
  expect(vi.getTimerCount()).toBe(0);
});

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
    { action: "scroll", x: 0.7, y: 0.5, dx: 0, dy: 1 },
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
