import { useRef } from "react";
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useChatFocusRedirect } from "./use-chat-focus-redirect";
import type { ChatInputHandle } from "./chat-input";

function Harness({
  active = true,
  canType = true,
  allowBodyTarget = true,
  canStop = false,
  onStop,
  onEditLatestQueued,
  handle,
}: {
  active?: boolean;
  canType?: boolean;
  allowBodyTarget?: boolean;
  canStop?: boolean;
  onStop?: () => void;
  onEditLatestQueued?: () => void;
  handle: ChatInputHandle;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<ChatInputHandle | null>(handle);
  useChatFocusRedirect({
    active,
    canType,
    allowBodyTarget,
    containerRef,
    inputRef,
    canStop,
    onStop,
    onEditLatestQueued,
  });
  return (
    <div>
      <div ref={containerRef} data-testid="chat-stage">
        <div data-testid="message-area">Hello world</div>
        <button type="button" data-testid="action-btn">Action</button>
      </div>
      <input data-testid="outside-input" />
    </div>
  );
}

function makeHandle(overrides: Partial<ChatInputHandle> = {}): ChatInputHandle {
  return {
    hasDraft: vi.fn(() => false),
    editPrompt: vi.fn(),
    focus: vi.fn(),
    focusAndInsertText: vi.fn(),
    uploadFiles: vi.fn(),
    containsNode: vi.fn(() => false),
    quote: vi.fn(),
    ...overrides,
  };
}

describe("useChatFocusRedirect", () => {
  it("redirects printable keys to composer from chat area or body", () => {
    const handle = makeHandle();
    const { getByTestId } = render(<Harness handle={handle} />);

    fireEvent.keyDown(getByTestId("message-area"), { key: "h" });
    expect(handle.focusAndInsertText).toHaveBeenCalledWith("h");

    fireEvent.keyDown(document.body, { key: "i" });
    expect(handle.focusAndInsertText).toHaveBeenCalledWith("i");
  });

  it("ignores buttons, editable inputs, Space, and modifier shortcuts", () => {
    const handle = makeHandle();
    const { getByTestId } = render(<Harness handle={handle} />);

    fireEvent.keyDown(getByTestId("action-btn"), { key: "a" });
    fireEvent.keyDown(getByTestId("outside-input"), { key: "b" });
    fireEvent.keyDown(getByTestId("message-area"), { key: " " });
    fireEvent.keyDown(getByTestId("message-area"), { key: "k", metaKey: true });

    expect(handle.focusAndInsertText).not.toHaveBeenCalled();
  });

  it("stops an active run on single Escape and edits latest queued message on Alt+ArrowUp", () => {
    const handle = makeHandle();
    const onStop = vi.fn();
    const onEditLatestQueued = vi.fn();
    const { getByTestId } = render(
      <Harness
        handle={handle}
        canStop
        onStop={onStop}
        onEditLatestQueued={onEditLatestQueued}
      />,
    );

    fireEvent.keyDown(getByTestId("message-area"), { key: "Escape" });
    expect(onStop).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(getByTestId("message-area"), { key: "ArrowUp", altKey: true });
    expect(onEditLatestQueued).toHaveBeenCalledTimes(1);
  });

  it("respects allowBodyTarget=false so Space right-pane body shortcuts are untouched", () => {
    const handle = makeHandle();
    render(<Harness handle={handle} allowBodyTarget={false} />);

    fireEvent.keyDown(document.body, { key: "c" });
    expect(handle.focusAndInsertText).not.toHaveBeenCalled();
  });

  it("fires Alt+ArrowUp even when the main composer has an active draft, but ignores other editable controls", () => {
    const composerEl = document.createElement("div");
    composerEl.setAttribute("contenteditable", "true");
    const handle = makeHandle({
      hasDraft: vi.fn(() => true),
      containsNode: vi.fn((node) => node === composerEl),
    });
    const onEditLatestQueued = vi.fn();
    const { getByTestId } = render(
      <Harness handle={handle} onEditLatestQueued={onEditLatestQueued} />,
    );
    const stage = getByTestId("chat-stage");
    stage.appendChild(composerEl);
    const inlineTextarea = document.createElement("textarea");
    stage.appendChild(inlineTextarea);

    // Works from composer while composer has an active draft.
    fireEvent.keyDown(composerEl, { key: "ArrowUp", altKey: true });
    expect(onEditLatestQueued).toHaveBeenCalledTimes(1);

    // Works from chat message area while composer has an active draft.
    fireEvent.keyDown(getByTestId("message-area"), { key: "ArrowUp", altKey: true });
    expect(onEditLatestQueued).toHaveBeenCalledTimes(2);

    // Ignored when focus sits inside a non-composer editable control (e.g. inline queue editor).
    fireEvent.keyDown(inlineTextarea, { key: "ArrowUp", altKey: true });
    expect(onEditLatestQueued).toHaveBeenCalledTimes(2);
  });

  it("keeps Alt+Up native for selections, later paragraphs and repeat events", () => {
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    editor.setAttribute("contenteditable", "true");
    const first = editor.appendChild(document.createElement("p")).appendChild(document.createTextNode("First"));
    const next = editor.appendChild(document.createElement("p")).appendChild(document.createTextNode("Next"));
    const handle = makeHandle({ containsNode: (node) => editor.contains(node) });
    const onEditLatestQueued = vi.fn();
    const { getByTestId, rerender } = render(<Harness handle={handle} onEditLatestQueued={onEditLatestQueued} />);
    getByTestId("chat-stage").appendChild(editor);
    const selection = document.getSelection()!;
    const press = () => fireEvent.keyDown(editor, { key: "ArrowUp", altKey: true });
    selection.collapse(first, 2);
    expect(press()).toBe(true);
    selection.collapse(next, 0);
    expect(press()).toBe(true);
    selection.setBaseAndExtent(first, 0, first, 4);
    expect(press()).toBe(true);
    selection.collapse(first, 0);
    fireEvent.keyDown(editor, { key: "ArrowUp", altKey: true, repeat: true });
    fireEvent.keyDown(editor, { key: "ArrowUp", altKey: true, isComposing: true });
    fireEvent.keyDown(getByTestId("action-btn"), { key: "ArrowUp", altKey: true });
    expect(onEditLatestQueued).not.toHaveBeenCalled();
    expect(press()).toBe(false);
    expect(onEditLatestQueued).toHaveBeenCalledTimes(1);
    rerender(<Harness handle={handle} canType={false} onEditLatestQueued={onEditLatestQueued} />);
    expect(press()).toBe(true);
    expect(onEditLatestQueued).toHaveBeenCalledTimes(1);
    selection.removeAllRanges();
  });

  it("only suppresses Escape stop while a quotation overlay is open, preserving paste-anywhere, Alt+ArrowUp, and marker Esc stop", () => {
    const handle = makeHandle();
    const onStop = vi.fn();
    const onEditLatestQueued = vi.fn();
    const { getByTestId } = render(
      <Harness
        handle={handle}
        canStop
        onStop={onStop}
        onEditLatestQueued={onEditLatestQueued}
      />,
    );

    // Active quotation popup ("Add to reply" or AnnotationComposer) suppresses Esc stop,
    // without blocking paste-anywhere or Alt+ArrowUp from the message area.
    const composerOverlay = document.createElement("div");
    composerOverlay.setAttribute("data-reply-annotation-overlay", "chat:sess-1");
    composerOverlay.setAttribute("data-reply-annotation-role", "composer");
    document.body.appendChild(composerOverlay);
    try {
      const messageArea = getByTestId("message-area");
      fireEvent.keyDown(messageArea, { key: "Escape" });
      expect(onStop).not.toHaveBeenCalled();

      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, "clipboardData", {
        value: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? "copied quote" : ""),
        },
      });
      messageArea.dispatchEvent(pasteEvent);
      expect(handle.focusAndInsertText).toHaveBeenCalledWith("copied quote");

      fireEvent.keyDown(messageArea, { key: "ArrowUp", altKey: true });
      expect(onEditLatestQueued).toHaveBeenCalledTimes(1);
    } finally {
      composerOverlay.remove();
    }

    // Passive numbered marker for an already-saved annotation does NOT block Esc stop.
    const markerOverlay = document.createElement("div");
    markerOverlay.setAttribute("data-reply-annotation-overlay", "chat:sess-1");
    markerOverlay.setAttribute("data-reply-annotation-role", "marker");
    document.body.appendChild(markerOverlay);
    try {
      fireEvent.keyDown(getByTestId("message-area"), { key: "Escape" });
      expect(onStop).toHaveBeenCalledTimes(1);
    } finally {
      markerOverlay.remove();
    }
  });
});
