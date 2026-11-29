import { ActivityIndicator, View } from "react-native";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useT } from "@/lib/i18n";

type Props = {
  readonly loading?: boolean;
  readonly message?: string;
  readonly onRetry?: () => void;
};

export function ProjectDirectoryStatus({ loading, message, onRetry }: Props) {
  const { t } = useT("common");
  return (
    <View className="items-center gap-3 px-6 py-8">
      {loading && (
        <ActivityIndicator accessibilityRole="progressbar" accessibilityLabel={t("states.loading")} />
      )}
      {message && (
        <Text className="text-center text-sm text-muted-foreground" accessibilityLiveRegion="polite">
          {message}
        </Text>
      )}
      {onRetry && (
        <Button variant="outline" onPress={onRetry}>
          <Text>{t("actions.retry")}</Text>
        </Button>
      )}
    </View>
  );
}
