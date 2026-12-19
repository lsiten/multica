"use client";

import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { isImeComposing } from "@multica/core/utils";
import { remoteKeyCombo } from "./mirror-keyboard";
import type { DeckSend } from "./mirror-deck-share";

export function MirrorLiveInput({ input, label, send, failed }: {
  input: RefObject<HTMLInputElement | null>; label: string; send: DeckSend; failed: () => void;
}) {
  const composing = useRef(false);
  const frame = useRef<number | undefined>(undefined);
  const editing = useRef(true);
  const emit = useCallback((event: Parameters<DeckSend>[0]) => {
    if (!editing.current) return;
    void send(event).then(result => {
      if (!result && editing.current) failed();
    });
  }, [send, failed]);
  useLayoutEffect(() => {
    editing.current = true;
    const field = input.current;
    const before = (event: InputEvent) => {
      if (composing.current || event.isComposing || !editing.current) return;
      if (event.inputType !== "deleteContentBackward" && event.inputType !== "insertLineBreak") return;
      event.preventDefault();
      emit({ action: "press", key: event.inputType === "deleteContentBackward" ? "delete" : "return" });
    };
    field?.addEventListener("beforeinput", before);
    return () => {
      field?.removeEventListener("beforeinput", before);
      editing.current = false;
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, [input, emit]);
  const flush = () => {
    const field = input.current;
    if (!field || composing.current || !field.value || !editing.current) return;
    const text = field.value;
    field.value = "";
    emit({ action: "text", text });
  };
  return <input ref={input} className="pointer-events-none absolute left-0 top-0 size-px border-0 p-0 text-[16px] opacity-0" tabIndex={-1}
    autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
    maxLength={16000} aria-label={label} onBlur={event => { composing.current = false; event.currentTarget.value = ""; }}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => {
      composing.current = false;
      // Browsers disagree on whether the final input precedes compositionend.
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(flush);
    }}
    onInput={event => {
      if (!(event.nativeEvent as InputEvent).isComposing && !composing.current) flush();
    }}
    onKeyDown={event => {
      if (isImeComposing(event)) {
        event.stopPropagation();
        return;
      }
      if (composing.current) {
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") return;
      event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey &&
        !["Tab","Enter","Backspace","Delete","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
      const key = remoteKeyCombo(event.nativeEvent);
      if (!key) return;
      event.preventDefault();
      flush();
      emit({ action: "press", key });
    }}
  />;
}
