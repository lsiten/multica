// @vitest-environment node
import { expect, it, vi } from "vitest";
import { DesktopGestures, desktopFrame, fit, type Mode } from "./desktop-gestures";
import { defaultKeys, displayScale, shortcutOrder, systemGesture } from "./desktop-tools";
import { selection } from "./desktop-selection";

it("keeps configured order but drops malformed and unsupported shortcuts", () => {
  expect(shortcutOrder('["cmd+shift+z","f12","space"]')).toEqual(["cmd+shift+z","f12","space"]);
  for (const bad of [null, "[]", "x", '["a","a"]', '["option+x"]', '["cmd+cmd+x"]', '[false]']) {
    expect(shortcutOrder(bad)).toEqual(defaultKeys);
  }
});

it("maps only deliberate swipes and pinches", () => {
  const start = [{ x: 120, y: 90 }, { x: 240, y: 90 }];
  expect(systemGesture(start, [{ x: 80, y: 90 }, { x: 280, y: 90 }])).toBe("f11");
  expect(systemGesture(start, [{ x: 160, y: 90 }, { x: 200, y: 90 }])).toBe("f4");
  expect(systemGesture(start, start.map(({x,y}) => ({ x: x+50, y: y+50 })))).toBeUndefined();
  expect(systemGesture(start, start.map(({x,y}) => ({ x, y: y-80 })))).toBe("ctrl+up");
});

function setup(mode: Mode, mac = true, assist = false) {
  let pointer = { x: 0.5, y: 0.5 };
  const send = vi.fn(), consumed = vi.fn();
  const gestures = new DesktopGestures({
    mode, mac, assist, frame: desktopFrame(400, 300, 4 / 3, fit),
    pointer: () => pointer, move: p => { pointer = p; }, send, consumed,
    navigate: vi.fn(), resetZoom: vi.fn(), haptic: vi.fn(),
  });
  return { gestures, send, consumed };
}
const fingers = [100, 150, 200, 250].map(x => ({ x, y: 150 }));
const swipe = fingers.map(p => ({ x: p.x - 64, y: p.y }));
it.each([
  [-70, 0, 1, "ctrl+right"],
  [70, 0, 1, "ctrl+left"],
  [0, -70, 1, "ctrl+up"],
  [0, 70, 1, "ctrl+down"],
  [0, 0, 0.45, "f4"],
  [0, 0, 1.65, "f11"],
] as const)("maps a four-finger stroke (%i, %i, scale %f) to %s on release", (dx, dy, scale, key) => {
  const { gestures, send } = setup("pad");
  gestures.start(fingers, 0);
  gestures.move(fingers.map(({ x, y }) => ({ x: 175 + (x - 175) * scale + dx, y: y + dy })), 130);
  expect(send).not.toHaveBeenCalled();
  gestures.end(165);
  expect(send).toHaveBeenCalledExactlyOnceWith({ action: "press", key });
});

it("discards a cancelled four-finger gesture and an accidental fifth contact", () => {
  const { gestures, send } = setup("pad");
  gestures.start(fingers, 0);
  gestures.move(swipe, 90);
  gestures.cancel();
  gestures.end(120);
  gestures.start(fingers, 200);
  gestures.move(swipe, 240);
  gestures.start([...swipe, { x: 300, y: 200 }], 265);
  gestures.end(300);
  expect(send).not.toHaveBeenCalled();
});
it("cancels lower finger counts when more fingers join", () => {
  const { gestures, send } = setup("direct");
  for (let n = 1; n <= 4; n++) gestures.start(fingers.slice(0,n), n);
  gestures.move(swipe, 50);
  gestures.end(70);
  expect(send.mock.calls).toEqual([[{ action: "press", key: "ctrl+right" }]]);
});
it("limits three-finger drag and one-shot gestures to controlled Macs", () => {
  const { gestures, send } = setup("pad");
  gestures.start(fingers.slice(0,3), 0);
  gestures.move(swipe.slice(0,3), 100);
  gestures.end(110);
  expect(send).toHaveBeenCalledWith({ action: "drag", x: 0.5, y: 0.5, x2: expect.closeTo(0.34), y2: 0.5 });
  const single = setup("direct", true, true);
  single.gestures.start([fingers[0]!], 0);
  single.gestures.move([swipe[0]!], 50);
  single.gestures.end(70);
  expect(single.consumed).toHaveBeenCalledOnce();
  expect(single.send).toHaveBeenCalledWith({ action: "press", key: "ctrl+right" });
  for (const current of [setup("view"), setup("direct", false), setup("pad", false)]) {
    current.gestures.start(fingers, 0);
    current.gestures.move(swipe, 55);
    current.gestures.end(70);
    expect(current.send).not.toHaveBeenCalled();
  }
});
it("clips selections, accepts reverse drags and rejects empty regions", () => {
  expect(selection({ x: 1.2, y: 0.75 }, { x: 0.25, y: -0.1 })).toEqual({ x: 0.25, y: 0, w: 0.75, h: 0.75 });
  expect(selection(fingers[0]!, fingers[0]!)).toBeNull();
  expect(selection({ x: 0.3, y: 0 }, { x: 0.31, y: 1 })).toBeNull();
});
it("uses screen density for actual pixels and crops the shorter axis for fill", () => {
  expect(displayScale(400, 400, 2, 1200, 3, false)).toBe(1);
  expect(displayScale(400, 400, 2, 1200, 3, true)).toBe(2);
});
