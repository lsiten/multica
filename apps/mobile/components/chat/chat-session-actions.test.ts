// @vitest-environment node
import { router } from "expo-router";
import { Children, isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionActions } from "./chat-session-actions";

vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));

type Action = { accessibilityLabel?: string; onPress: () => void };

describe("native Chat Files button", () => {
  beforeEach(() => vi.clearAllMocks());

  it("opens the selected saved chat's Files route on press", () => {
    const filesSession = { workspace: "sample-workspace", sessionId: "42bb8edb-72ed-41df-ae33-b744e9791b2d" };
    const tree = ChatSessionActions({ showMore: true, onMorePress: vi.fn(), onNewPress: vi.fn(), filesSession });
    const files = Children.toArray(tree.props.children).find((child) =>
      isValidElement<Action>(child) && child.props.accessibilityLabel === "runtime_files.title",
    );

    if (!isValidElement<Action>(files)) throw new TypeError("Expected a Files action");
    expect(router.push).not.toHaveBeenCalled();
    files.props.onPress();

    expect(router.push).toHaveBeenCalledExactlyOnceWith({
      pathname: "/[workspace]/chat-files/[sessionId]",
      params: filesSession,
    });
  });

  it("does not show Files before a chat is selected", () => {
    const tree = ChatSessionActions({ showMore: false, onMorePress: vi.fn(), onNewPress: vi.fn() });

    expect(Children.toArray(tree.props.children).some((child) =>
      isValidElement<Action>(child) && child.props.accessibilityLabel === "runtime_files.title",
    )).toBe(false);
  });
});
