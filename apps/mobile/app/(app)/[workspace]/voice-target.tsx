import { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { ScrollView, Pressable, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { useVoiceDestination, useVoiceOverrides, useVoicePreferences } from "@/data/queries/voice";
import { useT } from "@/lib/i18n";

export default function VoiceTarget() {
  const { t } = useT("collaboration");
  const { scope, meeting } = useLocalSearchParams<{ scope: string; meeting?: string }>();
  const { hosts, status, refresh, loading, error, key } = useVoiceDestination({
    inspect: true,
    enabled: true,
  });
  const { prefs, update, ready } = useVoicePreferences();
  const selected = useVoiceOverrides((s) => s.values[scope]);
  const [once, setOnce] = useState(!!meeting && selected !== undefined);
  const current = meeting ? (once ? (selected ?? prefs.meetingRuntime) : prefs.meetingRuntime) : selected;
  const pick = (id: string) => {
    if (!ready || !scope?.startsWith(key + "/")) return;
    if (meeting && !once) update({ meetingRuntime: id });
    useVoiceOverrides.setState((s) => {
      const values = { ...s.values };
      if (meeting && !once) delete values[scope];
      else values[scope] = id;
      return { values };
    });
    router.back();
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="mb-2 text-lg font-semibold">
        {t("voice.destination")}
      </Text>
      {meeting && (
        <View className="min-h-12 flex-row items-center gap-2">
          <Text className="flex-1">{t("meeting.once")}</Text>
          <Switch accessibilityLabel={t("meeting.once")} checked={once} onCheckedChange={setOnce} />
        </View>
      )}
      <View>
        <Pressable
          accessibilityRole="radio"
          accessibilityState={{ checked: !current }}
          onPress={() => pick("")}
          className="min-h-12 justify-center border-b border-border py-3 active:bg-secondary"
        >
          <Text className={!current ? "font-semibold text-brand" : ""}>{t("voice.automatic")}</Text>
        </Pressable>
        {error || loading ? (
          <Text className="py-4">{t(error ? "failed" : "loading")}</Text>
        ) : (
          hosts.map((host) => (
            <Pressable
              key={host.id}
              onPress={() => pick(host.id)}
              accessibilityRole="radio"
              accessibilityState={{ checked: host.id === current, disabled: host.status !== "online" }}
              disabled={host.status !== "online"}
              className="min-h-12 justify-center border-b border-border py-3 active:bg-secondary"
            >
              <Text className={host.id === current ? "font-semibold text-brand" : ""}>
                {runtimeDisplayLabel(host)}
              </Text>
              <Text className="text-sm text-muted-foreground">{status(host.id)}</Text>
            </Pressable>
          ))
        )}
        <Button variant="ghost" onPress={refresh}>
          <Text>{t("voice.check")}</Text>
        </Button>
      </View>
    </ScrollView>
  );
}
