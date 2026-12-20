/**
 * Description input block shared by `new-issue.tsx` and `issue/[id]/edit.tsx`.
 *
 * Focus-tinted `rounded-xl` container wrapping the `AutosizeTextArea` —
 * matches the "write markdown body" treatment used by the comment composer
 * so all three surfaces feel like the same control.
 *
 * Pure UI shell. The mention pipeline lives in the caller's `useMentionInput`
 * instance, passed in as `description`. Callers also own the floating
 * `MentionSuggestionBar` (it has to sit above the keyboard, outside the
 * scroll view).
 */
import { useState } from "react";
import { View } from "react-native";
import { ComposerVoice } from "@/components/voice/voice-controls";
import { useVoicePreferences } from "@/data/queries/voice";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { MIN_BODY_INPUT_HEIGHT_PX } from "@/components/ui/input-tokens";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import type { UseMentionInputReturn } from "@/lib/use-mention-input";
import { continuousCorners } from "@/lib/radius";

export function DescriptionField({
  description,
  disabled,
  placeholder,
  scope,
  dictating,
  onDictating,
}: {
  description: UseMentionInputReturn;
  disabled: boolean;
  placeholder?: string;
  scope: string;
  dictating: boolean;
  onDictating: (busy: boolean) => void;
}) {
  const { t } = useT("issues");
  const { prefs } = useVoicePreferences();
  const [focused, setFocused] = useState(false);
  const resolvedPlaceholder = placeholder ?? t("new.description_placeholder");
  return (
    <View
      className={cn(
        "rounded-xl border px-3",
        focused ? "border-primary/30 bg-secondary" : "border-transparent bg-secondary/40",
      )}
      style={continuousCorners}
    >
      <AutosizeTextArea
        value={description.text}
        onChangeText={description.handlers.onChangeText}
        selection={description.selection}
        onSelectionChange={description.handlers.onSelectionChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={resolvedPlaceholder}
        className="py-2"
        minHeight={MIN_BODY_INPUT_HEIGHT_PX}
        editable={!disabled && !dictating}
      />
      {prefs.enabled && (
        <ComposerVoice
          key={scope}
          context={{ scope, inline: true }}
          text={description.text}
          change={description.handlers.onChangeText}
          selection={{ current: description.selection }}
          moveSelection={description.setSelection}
          disabled={disabled}
          onBusy={onDictating}
        />
      )}
    </View>
  );
}
