// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fit } from "@multica/core/runtimes/desktop-gestures";
import { renderWithI18n } from "../../../test/i18n";
import { MirrorDeck } from "./mirror-deck";

function mount({ wide = false, mac = true, active = true, agent = true } = {}) {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const contentRect = wide ? { width: 844, height: 390 } : { width: 390, height: 844 };
      this.callback([{ target, contentRect } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
    unobserve() {}
  });
  const send = vi.fn(async () => ({ clipboard: null }));
  const stop = vi.fn();
  const props = {
    enabled: true, controlling: active, account: "fixture", platform: mac ? "macos" : "linux",
    target: "Test display", upload: true, send, change: vi.fn(), exit: vi.fn(), ratio: 16 / 9, viewport: fit,
    agent: agent ? { name: "Test agent", send: vi.fn() } : undefined,
    children: <button type="button" onClick={stop}>Stop control</button>,
  };
  const { rerender } = renderWithI18n(<MirrorDeck {...props} />);
  return { send, stop, revoke: () => rerender(<MirrorDeck {...props} controlling={false} />) };
}

const rail = () => within(screen.getByRole("group", { name: "Remote control" }));

afterEach(() => vi.unstubAllGlobals());

describe("mirror deck tools", () => {
  it("lets the full preference label toggle natural scrolling without sending desktop input", () => {
    const { send } = mount();
    fireEvent.click(rail().getByRole("button", { name: "More" }));
    const sheet = within(screen.getByRole("dialog"));
    const natural = sheet.getByRole("checkbox", { name: "Natural scrolling" });
    expect(natural).toBeChecked();
    fireEvent.click(sheet.getByText("Natural scrolling"));
    expect(natural).not.toBeChecked();
    expect(sheet.getByRole("group", { name: "Clipboard" })).toBeVisible();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps four portrait actions and places gesture assistance next to the mouse buttons", () => {
    mount();
    expect(rail().getAllByRole("button").map(button => button.textContent)).toEqual([
      "Trackpad", "Keyboard", "Agent", "More",
    ]);
    const mouse = screen.getByRole("button", { name: "Right click" }).parentElement!;
    expect(within(mouse).getByRole("button", { name: "Gestures" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "All windows" })).toBeNull();
    fireEvent.click(rail().getByRole("button", { name: "Keyboard" }));
    expect(screen.getByRole("button", { name: "Computer keyboard" })).toBeVisible();
    fireEvent.click(rail().getByRole("button", { name: "Agent" }));
    expect(screen.getByRole("dialog", { name: "Agent" })).toHaveTextContent("Test agent");
    expect(screen.queryByRole("button", { name: "Computer keyboard" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(rail().getByRole("button", { name: "Trackpad" })).toHaveAttribute("aria-pressed", "true");
  });

  it.each([["All windows", "ctrl+up"], ["Show desktop", "f11"]])(
    "routes %s through More and closes the single tools sheet",
    (label, key) => {
      const { send } = mount();
      fireEvent.click(rail().getByRole("button", { name: "More" }));
      const sheet = within(screen.getByRole("dialog", { name: "Remote control" }));
      fireEvent.click(sheet.getByRole("button", { name: "Launcher" }));
      fireEvent.click(sheet.getByRole("button", { name: label }));
      expect(send).toHaveBeenCalledExactlyOnceWith({ action: "press", key });
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("omits unavailable features and closes the sheet when control ends", () => {
    const { revoke, send } = mount({ mac: false, agent: false });
    expect(rail().queryByRole("button", { name: "Agent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Gestures" })).toBeNull();
    fireEvent.click(rail().getByRole("button", { name: "More" }));
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.queryByRole("button", { name: "Launcher" })).toBeNull();
    expect(sheet.queryByText("Three-finger drag")).toBeNull();
    fireEvent.click(sheet.getByRole("button", { name: "Shortcuts" }));
    expect(sheet.getByRole("button", { name: "Esc" })).toBeEnabled();
    expect(sheet.queryByRole("button", { name: /⌘/ })).toBeNull();
    revoke();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rail().getByRole("button", { name: "Keyboard" })).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
  });

  it("hides both landscape rails without removing the stop action", () => {
    const { stop } = mount({ wide: true });
    fireEvent.click(rail().getByRole("button", { name: "Hide tools" }));
    expect(screen.queryByRole("button", { name: "Keyboard" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Gestures" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop control" }));
    expect(stop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Show tools" }));
    expect(rail().getByRole("button", { name: "Keyboard" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Gestures" })).toBeEnabled();
  });
});
