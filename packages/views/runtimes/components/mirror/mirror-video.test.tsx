import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MirrorVideo } from "./mirror-video";
beforeEach(() => vi.stubGlobal("MediaStream", class {}));
afterEach(() => vi.unstubAllGlobals());
describe("MirrorVideo first frame", () => {
  it("reports the active player's intrinsic size on handoff and subsequent resizes", () => {
    const stream = new MediaStream();
    const size = vi.fn();
    const element = (ready: boolean) => (
      <MirrorVideo stream={stream} label="Viewer" onResolution={size} onFrame={vi.fn()} ready={ready} />
    );
    const { getByLabelText, rerender, unmount } = render(element(false));
    const video = getByLabelText("Viewer");
    Object.defineProperties(video, {
      videoWidth: { value: 1280, configurable: true },
      videoHeight: { value: 536, configurable: true },
    });
    fireEvent.resize(video);
    expect(size).not.toHaveBeenCalled();
    rerender(element(true));
    expect(size).toHaveBeenLastCalledWith("1280 × 536");
    Object.defineProperties(video, { videoWidth: { value: 1600 }, videoHeight: { value: 670 } });
    fireEvent.resize(video);
    expect(size).toHaveBeenLastCalledWith("1600 × 670");
    unmount();
    expect(size).toHaveBeenLastCalledWith(null);
  });
  it("waits for an actual decoded frame before reporting readiness", () => {
    // Given
    const onFrame = vi.fn();
    const stream = new MediaStream();
    const { container } = render(
      <MirrorVideo
        stream={stream}
        label="Viewer"
        onFrame={onFrame}
        ready={false}
      />,
    );
    const video = container.querySelector("video");
    if (!video) throw new Error("Video element missing");
    // When
    fireEvent.loadedData(video);
    // Then
    expect(onFrame).not.toHaveBeenCalled();
    expect(video).toHaveClass("invisible");
  });
  it("reports readiness when loadeddata has a decoded nonzero frame", () => {
    // Given
    const onFrame = vi.fn();
    const { container } = render(
      <MirrorVideo
        stream={new MediaStream()}
        label="Viewer"
        onFrame={onFrame}
        ready={false}
      />,
    );
    const video = container.querySelector("video");
    if (!video) throw new Error("Video element missing");
    Object.defineProperty(video, "readyState", { value: 2 });
    Object.defineProperty(video, "videoWidth", { value: 640 });
    // When
    fireEvent.loadedData(video);
    // Then
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("waits for the current stream's compositor callback when available", () => {
    const prototype = HTMLVideoElement.prototype;
    const requestDescriptor = Object.getOwnPropertyDescriptor(prototype, "requestVideoFrameCallback");
    const cancelDescriptor = Object.getOwnPropertyDescriptor(prototype, "cancelVideoFrameCallback");
    const callbacks: Array<() => void> = [];
    const request = vi.fn((callback: () => void) => callbacks.push(callback));
    const cancel = vi.fn();
    Object.defineProperties(prototype, {
      requestVideoFrameCallback: { configurable: true, value: request },
      cancelVideoFrameCallback: { configurable: true, value: cancel },
    });
    const report = vi.fn();
    const replacementReport = vi.fn();
    const { container, rerender, unmount } = render(
      <MirrorVideo stream={new MediaStream()} label="Viewer" ready={false} onFrame={report} />,
    );
    try {
      const video = container.querySelector("video");
      if (!video) throw new Error("Video element missing");
      Object.defineProperty(video, "readyState", { value: 2 });
      Object.defineProperty(video, "videoWidth", { value: 640 });
      fireEvent.loadedData(video);
      expect(report).not.toHaveBeenCalled();

      rerender(<MirrorVideo stream={new MediaStream()} label="Viewer" ready={false} onFrame={replacementReport} />);
      expect(cancel).toHaveBeenCalledWith(1);
      act(() => callbacks[0]?.());
      expect(report).not.toHaveBeenCalled();
      expect(replacementReport).not.toHaveBeenCalled();
      act(() => callbacks[1]?.());
      expect(replacementReport).toHaveBeenCalledExactlyOnceWith(true);
      act(() => callbacks[2]?.());
      expect(replacementReport).toHaveBeenCalledTimes(2);
      unmount();
      expect(cancel).toHaveBeenLastCalledWith(4);
      act(() => callbacks[3]?.());
      expect(replacementReport).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      if (requestDescriptor) Object.defineProperty(prototype, "requestVideoFrameCallback", requestDescriptor);
      else Reflect.deleteProperty(prototype, "requestVideoFrameCallback");
      if (cancelDescriptor) Object.defineProperty(prototype, "cancelVideoFrameCallback", cancelDescriptor);
      else Reflect.deleteProperty(prototype, "cancelVideoFrameCallback");
    }
  });
});

it("forwards wheel events at the transformed video coordinates and suppresses local scrolling", () => {
  const onWheel = vi.fn((point: { x: number; y: number }, event: WheelEvent) => {
    expect(point).toEqual({ x: 0.5, y: 0.5 });
    event.preventDefault();
  });
  const { getByLabelText } = render(
    <MirrorVideo
      stream={new MediaStream()}
      label="Remote display"
      ready
      interactive
      pan={{ x: 40, y: 20 }}
      onFrame={vi.fn()}
      onWheel={onWheel}
    />,
  );
  const video = getByLabelText("Remote display");
  Object.defineProperties(video, {
    videoWidth: { value: 1600 },
    videoHeight: { value: 900 },
    clientWidth: { value: 160 },
    clientHeight: { value: 90 },
    getBoundingClientRect: { value: () => new DOMRect(40, 20, 160, 90) },
  });
  const wheel = new WheelEvent("wheel", {
    clientX: 120, clientY: 65, deltaY: 12, cancelable: true,
  });
  fireEvent(video, wheel);
  expect(onWheel).toHaveBeenCalledOnce();
  expect(wheel.defaultPrevented).toBe(true);
});
