// @vitest-environment node
import { Children, isValidElement, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { DeckAction, GestureKey, RemoteRail } from "./desktop-deck";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" }, UIManager: { getViewManagerConfig: () => null },
  Pressable: "Pressable", ScrollView: "ScrollView", View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ Ionicons: "Ionicons" }));
vi.mock("expo-router", () => ({ useTheme: () => ({ colors: { text: "black", primary: "blue" } }) }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));

function actions(overrides: Partial<ComponentProps<typeof RemoteRail>> = {}) {
  const props: ComponentProps<typeof RemoteRail> = {
    wide: false, active: true, panel: "pad", direct: true,
    agent: vi.fn(), open: vi.fn(), options: vi.fn(), mode: vi.fn(), hideTools: vi.fn(),
    ...overrides,
  };
  const fragment = RemoteRail(props).props.children;
  const buttons = Children.toArray(fragment.props.children).flatMap(node =>
    isValidElement<ComponentProps<typeof DeckAction>>(node) && node.type === DeckAction
      ? [DeckAction(node.props).props] : []);
  return {
    props,
    labels: buttons.map(button => button.accessibilityLabel),
    button: (label: string) => buttons.find(button => button.accessibilityLabel === label),
  };
}

describe("remote desktop rail", () => {
  it("exposes four portrait actions and routes each to its own panel", () => {
    const { props, labels, button } = actions();
    expect(labels).toEqual(["desktop_ref.pad", "desktop_control.keyboard", "desktop_tools.agent", "desktop_tools.more"]);
    expect(button("desktop_ref.pad").accessibilityState.selected).toBe(true);
    button("desktop_control.keyboard").onPress();
    expect(props.open).toHaveBeenCalledExactlyOnceWith("keyboard");
    button("desktop_tools.agent").onPress();
    expect(props.agent).toHaveBeenCalledOnce();
    button("desktop_tools.more").onPress();
    expect(props.options).toHaveBeenCalledOnce();
  });

  it("omits an unavailable agent and disables keyboard input while viewing", () => {
    const { labels, button } = actions({ active: false, agent: undefined });
    expect(labels).toEqual(["desktop_ref.pad", "desktop_control.keyboard", "desktop_tools.more"]);
    expect(button("desktop_control.keyboard").accessibilityState.disabled).toBe(true);
  });

  it("adds reversible rail and input mode controls only in landscape", () => {
    const { props, button } = actions({ wide: true, direct: false });
    button("desktop_ref.hide_tools").onPress();
    button("desktop_ref.mouse").onPress();
    expect(props.hideTools).toHaveBeenCalledOnce();
    expect(props.mode).toHaveBeenCalledOnce();
  });

  it("keeps tap and hold assistance off the main rail", () => {
    const setAssist = vi.fn();
    const key = GestureKey({ wide: false, assist: null, setAssist });
    expect(actions().labels).not.toContain(key.props.label);
    key.props.onPress();
    expect(setAssist).toHaveBeenLastCalledWith("once");
    key.props.onLongPress();
    expect(setAssist).toHaveBeenLastCalledWith("hold");
    GestureKey({ wide: false, assist: "hold", setAssist }).props.onPressOut();
    expect(setAssist).toHaveBeenLastCalledWith(null);
  });
});
