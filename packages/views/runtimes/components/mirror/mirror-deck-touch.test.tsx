// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { desktopFrame, fit, type DesktopGestures, type Point } from "@multica/core/runtimes/desktop-gestures";
import { describe, expect, it, vi } from "vitest";
import { DeckTouch } from "./mirror-deck-touch";

describe("DeckTouch", () => {
  it("combines separate touch samples before classifying a horizontal two-finger swipe", () => {
    const send = vi.fn();
    const { container } = render(
      <DeckTouch enabled ops={{
        mode: "pad", mac: true, frame: desktopFrame(400, 200, 2, fit),
        pointer: () => ({ x: 0.5, y: 0.5 }), move: vi.fn(), send,
        navigate: vi.fn(), resetZoom: vi.fn(), haptic: vi.fn(),
      }} />,
    );
    const pad = container.firstElementChild as HTMLElement;
    const first = { pointerId: 1, pointerType: "touch", clientX: 80, clientY: 100 };
    const second = { ...first, pointerId: 2, clientX: 160 };
    fireEvent.pointerDown(pad, first);
    fireEvent.pointerDown(pad, second);
    fireEvent.pointerMove(pad, { ...first, clientX: 112 });
    fireEvent.pointerMove(pad, { ...second, clientX: 192 });
    fireEvent.pointerUp(pad, { ...first, clientX: 112 });
    fireEvent.pointerUp(pad, { ...second, clientX: 192 });
    expect(send).toHaveBeenCalledExactlyOnceWith({ action: "scroll", x: 0.5, y: 0.5, dx: -2, dy: 0 });
  });

  it("clears stale pointers on lostpointercapture so the next touch moves instead of scrolling", () => {
    let cursor: Point = { x: 0.5, y: 0.5 };
    const send = vi.fn();
    const { container } = render(
      <DeckTouch
        enabled
        ops={{
          mode: "pad",
          frame: desktopFrame(400, 200, 2, fit),
          pointer: () => cursor,
          move: (next) => { cursor = next; },
          send,
          navigate: vi.fn(),
          resetZoom: vi.fn(),
          haptic: vi.fn(),
        }}
      />,
    );
    const pad = container.firstElementChild as HTMLElement;
    pad.getBoundingClientRect = () => new DOMRect(0, 0, 320, 240);

    fireEvent.pointerDown(pad, { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 100 });
    fireEvent.lostPointerCapture(pad, { pointerId: 1, pointerType: "touch" });
    fireEvent.pointerDown(pad, { pointerId: 2, pointerType: "touch", clientX: 100, clientY: 100 });
    fireEvent.pointerMove(pad, { pointerId: 2, pointerType: "touch", clientX: 180, clientY: 100 });
    fireEvent.pointerUp(pad, { pointerId: 2, pointerType: "touch", clientX: 180, clientY: 100 });

    expect(send).toHaveBeenCalledExactlyOnceWith({ action: "move", x: 0.7, y: 0.5 });
  });

  it("sends the direct tap before an immediate swipe on the separate pad", () => {
    let cursor = { x: 0.5, y: 0.5 };
    const activeGestures = { current: null as DesktopGestures | null };
    const send = vi.fn();
    const ops = {
      frame: desktopFrame(400, 200, 2, fit),
      pointer: () => cursor,
      move: (next: Point) => { cursor = next; },
      send, navigate: vi.fn(), resetZoom: vi.fn(), haptic: vi.fn(),
    };
    const { getByTestId } = render(<>
      <DeckTouch enabled screen activeGestures={activeGestures} ops={{ ...ops, mode: "direct" }}>
        <video data-testid="display" />
      </DeckTouch>
      <DeckTouch enabled data-testid="pad" activeGestures={activeGestures} ops={{ ...ops, mode: "pad" }} />
    </>);
    const display = getByTestId("display");
    const pad = getByTestId("pad");
    const touch = { pointerId: 1, pointerType: "touch", clientX: 100, clientY: 50 };
    fireEvent.pointerDown(display, touch);
    fireEvent.pointerUp(display, touch);
    fireEvent.pointerDown(pad, touch);
    fireEvent.pointerMove(pad, { ...touch, clientX: 140 });
    fireEvent.pointerUp(pad, { ...touch, clientX: 140 });
    expect(send.mock.calls).toEqual([
      [{ action: "click", x: 0.25, y: 0.25 }],
      [{ action: "move", x: 0.35, y: 0.25 }],
    ]);
  });

  it("updates pointer position on mouse clicks in task mode", () => {
    const move = vi.fn();
    const send = vi.fn();
    const { container } = render(
      <DeckTouch
        enabled
        task
        ops={{
          mode: "direct",
          frame: desktopFrame(400, 200, 2, fit),
          pointer: () => ({ x: 0.5, y: 0.5 }),
          move,
          send,
          navigate: vi.fn(),
          resetZoom: vi.fn(),
          haptic: vi.fn(),
        }}
      />,
    );
    const surface = container.firstElementChild as HTMLElement;
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);

    fireEvent.pointerDown(surface, { pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 50, button: 0 });
    fireEvent.pointerUp(surface, { pointerId: 1, pointerType: "mouse", clientX: 100, clientY: 50, button: 0 });

    expect(move).toHaveBeenCalledWith({ x: 0.25, y: 0.25 });
    expect(send).toHaveBeenCalledExactlyOnceWith({ action: "click", x: 0.25, y: 0.25 });
  });
});
