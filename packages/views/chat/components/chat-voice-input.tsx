"use client";

import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { createPortal } from "react-dom";
import { cancelVoice, getVoiceState, stopVoice } from "@multica/core/voice";
import { normalizeVoiceTranscript } from "@multica/core/chat/transcript-locale";
import type { DictationDraft } from "../../editor/dictation-draft";
import { useLocale } from "../../i18n";
import { useComposerVoice, VoiceErrorRow, VoiceHud, VoiceMicButton, VoiceSetupDialog, VoiceStrip } from "../../voice";

export interface ChatVoiceInputRef {
  cancel: () => void;
  isActive: () => boolean;
  finish: () => Promise<boolean>;
}

export function ChatVoiceInput({ agentId, disabled, onBegin, onActiveChange, feedbackContainer, ref }: {
  readonly agentId: string;
  readonly disabled: boolean;
  readonly onBegin: () => DictationDraft | null;
  readonly onActiveChange: (active: boolean) => void;
  readonly feedbackContainer?: HTMLElement | null;
  readonly ref?: Ref<ChatVoiceInputRef>;
}) {
  const locale = useLocale();
  const draft = useRef<DictationDraft | null>(null);
  const voice = useComposerVoice({
    disabled,
    scope: agentId,
    beginDraft() {
      draft.current = onBegin();
      return draft.current !== null;
    },
    cancelDraft() {
      draft.current?.cancel();
      draft.current = null;
    },
    insert(text) {
      if (!draft.current) return false;
      draft.current.update(normalizeVoiceTranscript(text, locale));
      draft.current.finish();
      draft.current = null;
      return true;
    },
  });
  const active = voice.showStrip || voice.holding;
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const composer = container.current?.closest("[data-chat-composer]");
    if (!composer) return;
    composer.addEventListener("focusin", voice.onFocusCapture);
    return () => composer.removeEventListener("focusin", voice.onFocusCapture);
  }, [voice.onFocusCapture, voice.available]);
  useEffect(() => {
    onActiveChange(active);
    return () => { if (active) onActiveChange(false); };
  }, [active, onActiveChange]);
  useImperativeHandle(ref, () => ({
    cancel: () => { if (getVoiceState().targetId === voice.id) cancelVoice(); },
    isActive: () => {
      const state = getVoiceState();
      return state.targetId === voice.id && state.phase !== "error" && state.phase !== "setup";
    },
    finish: async () => {
      if (getVoiceState().targetId !== voice.id) return false;
      stopVoice();
      return true;
    },
  }), [voice.id]);
  if (!voice.available) return null;
  const feedback = <VoiceErrorRow voice={voice} className="mx-3 mb-1" />;
  return <div ref={(element) => { container.current = element; voice.rootRef(element); }} data-chat-voice-input
    className={voice.showStrip ? "flex min-w-0 flex-1 items-center" : "flex shrink-0 items-center"}>
    {voice.showStrip ? <VoiceStrip voice={voice} /> : <VoiceMicButton voice={voice} />}
    <VoiceHud voice={voice} />
    <VoiceSetupDialog voice={voice} />
    {feedbackContainer ? createPortal(feedback, feedbackContainer) : feedback}
  </div>;
}
