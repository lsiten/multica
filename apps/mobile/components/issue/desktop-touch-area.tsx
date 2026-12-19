import { useLayoutEffect, useRef, type ReactNode } from "react";
import { View, type GestureResponderEvent } from "react-native";
import * as Haptics from "expo-haptics";
import { DesktopGestures } from "@multica/core/runtimes/desktop-gestures";

function touches(event: GestureResponderEvent) {
  return event.nativeEvent.touches.map(touch => ({ x: touch.locationX, y: touch.locationY }));
}

export function DesktopTouchArea({ ops, children, label, className }: {
  ops: Omit<ConstructorParameters<typeof DesktopGestures>[0], "haptic">;
  children?: ReactNode;
  label: string;
  className: string;
}) {
  const current = useRef(ops);
  const gestures = useRef<DesktopGestures | null>(null);
  useLayoutEffect(() => {
    current.current = ops;
  });
  useLayoutEffect(() => {
    const handler = new DesktopGestures({
      get frame() { return current.current.frame; },
      get screen() { return current.current.screen; },
      get threeDrag() { return current.current.threeDrag; },
      get locked() { return current.current.locked; },
      unlock: () => current.current.unlock?.(),
      zoomed: () => current.current.zoomed?.(),
      get mac() { return current.current.mac; },
      get assist() { return current.current.assist; },
      consumed: () => current.current.consumed?.(),
      get mode() { return current.current.mode; },
      pointer: () => current.current.pointer(),
      move: (p) => current.current.move(p),
      navigate: (a, b, scale) => current.current.navigate(a, b, scale),
      resetZoom: (point) => current.current.resetZoom(point),
      send: (event) => current.current.send(event),
      haptic: () => { void Haptics.selectionAsync(); },
    });
    gestures.current = handler;
    return () => handler.cancel();
  }, [ops.mode]);
  return <View accessibilityLabel={label} className={className}
    onStartShouldSetResponder={() => true}
    onResponderStart={event => gestures.current?.start(touches(event), Date.now())}
    onResponderMove={event => gestures.current?.move(touches(event), Date.now())}
    onResponderRelease={() => gestures.current?.end(Date.now())}
    onResponderTerminate={() => gestures.current?.cancel()}
    onLayout={() => gestures.current?.cancel()}>
    <View pointerEvents="none">{children}</View>
  </View>;
}
