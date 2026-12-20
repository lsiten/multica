import { applyVocabulary, dictationSeparator, removeSpokenFillers } from "@multica/core/voice/text";

export function speechEdit(
  draft: string,
  selection: { start: number; end: number } | undefined,
  transcript: string,
  prefs: { removeFillers: boolean; vocabulary: string[] },
) {
  const cleaned = applyVocabulary(
    prefs.removeFillers ? removeSpokenFillers(transcript) : transcript.trim(),
    prefs.vocabulary,
  );
  if (!cleaned.trim()) return null;
  const start = Math.max(0, Math.min(draft.length, selection?.start ?? draft.length));
  const before = draft.slice(0, start);
  const after = draft.slice(Math.max(start, selection?.end ?? start));
  const prefix = before + dictationSeparator(before, cleaned) + cleaned;
  return { text: prefix + dictationSeparator(cleaned, after) + after, caret: prefix.length };
}
