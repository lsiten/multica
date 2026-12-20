import { useState } from "react";
import { View } from "react-native";
import type { ChatAutonomyPolicyOverride } from "@multica/core/types";
import { chatPolicyFromDraft } from "@multica/core/chat/autonomy";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";

export function ChatPolicy({
  policy,
  change,
  disabled,
}: {
  policy: ChatAutonomyPolicyOverride | null;
  change: (policy: ChatAutonomyPolicyOverride | null) => void;
  disabled: boolean;
}) {
  const { t } = useT("chat");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ duration: "0", tokens: "0", cost: "0" });
  const next = chatPolicyFromDraft(draft);
  const fields = [
    ["duration", "composer.autonomy_duration"],
    ["tokens", "composer.autonomy_tokens"],
    ["cost", "composer.autonomy_cost"],
  ] as const;
  return (
    <View className="gap-1 px-3">
      <Button
        size="sm"
        variant={policy ? "secondary" : "ghost"}
        disabled={disabled}
        onPress={() => {
          setDraft({
            duration: String(policy?.max_duration_seconds ?? 0),
            tokens: String(policy?.max_token_count ?? 0),
            cost: String(policy?.max_cost_usd_ticks ?? 0),
          });
          setOpen(!open);
        }}
      >
        <Text>{t(policy ? "composer.autonomy_enabled" : "composer.autonomy_off")}</Text>
      </Button>
      {open && (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">{t("composer.autonomy_zero_unlimited")}</Text>
          {fields.map(([field, label]) => (
            <View key={field} className="flex-row items-center gap-2">
              <Text className="flex-1 text-sm">{t(label)}</Text>
              <TextField
                className="w-32"
                keyboardType="number-pad"
                accessibilityLabel={t(label)}
                value={draft[field]}
                onChangeText={(value) => setDraft({ ...draft, [field]: value })}
              />
            </View>
          ))}
          {!next && (
            <Text accessibilityRole="alert" className="text-destructive">
              {t("composer.autonomy_invalid")}
            </Text>
          )}
          <View className="flex-row justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onPress={() => {
                change(null);
                setOpen(false);
              }}
            >
              <Text>{t("composer.autonomy_off")}</Text>
            </Button>
            <Button
              size="sm"
              disabled={!next || disabled}
              onPress={() => {
                if (next) change(next);
                setOpen(false);
              }}
            >
              <Text>{t("composer.autonomy_configure")}</Text>
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}
