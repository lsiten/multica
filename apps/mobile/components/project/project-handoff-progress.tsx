import { View } from "react-native";
import type { WorkspaceHandoffStatus } from "@multica/core/types/workspace-handoff";
import { Text } from "@/components/ui/text";
import { useLocale, useT } from "@/lib/i18n";

type Props = {
  readonly progress: NonNullable<WorkspaceHandoffStatus["progress"]>;
  readonly receivingLabel: string;
};

export function ProjectHandoffProgress({ progress, receivingLabel }: Props) {
  const { t } = useT("projects");
  const locale = useLocale();
  const { received_bytes, total_bytes } = progress;
  const percent = Math.floor((received_bytes / total_bytes) * 100);
  const label = received_bytes === total_bytes ? t("handoff.awaiting_confirmation") : receivingLabel;
  const numbers = new Intl.NumberFormat(locale);
  const bytes = t("handoff.progress_bytes", {
    received: numbers.format(received_bytes),
    total: numbers.format(total_bytes),
  });

  return (
    <View className="gap-1.5">
      <Text className="text-sm" accessibilityLiveRegion="polite">{label}</Text>
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        accessibilityValue={{ min: 0, max: 100, now: percent, text: bytes }}
        className="h-1.5 overflow-hidden rounded-full bg-secondary"
      >
        <View className="h-full rounded-full bg-brand" style={{ width: `${percent}%` }} />
      </View>
      <Text accessible={false} className="text-xs text-muted-foreground">{bytes}</Text>
    </View>
  );
}
