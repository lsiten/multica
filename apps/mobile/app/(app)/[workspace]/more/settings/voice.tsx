import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { AGENT_VOICE } from "@multica/core/voice/destination";
import {
  MAX_VOCABULARY_WORD_LENGTH,
  MAX_VOCABULARY_WORDS,
  VOICE_LANGUAGES,
} from "@multica/core/voice/contracts";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Switch } from "@/components/ui/switch";
import { useVoiceDestination, useVoicePreferences } from "@/data/queries/voice";
import { useT } from "@/lib/i18n";

const languages = {
  zh: "中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  yue: "粵語",
  pt: "Português",
  fr: "Français",
  ru: "Русский",
  es: "Español",
};

export default function VoiceSettings() {
  const { t } = useT("collaboration");
  const { prefs, ready, update, failed } = useVoicePreferences();
  const { hosts, refresh, status, loading, error } = useVoiceDestination({ inspect: true, enabled: true });
  const [words, setWords] = useState<string>();
  const names = new Map(hosts.map((h) => [h.id, runtimeDisplayLabel(h)]));
  names.set(AGENT_VOICE, t("voice.agent"));
  const move = (index: number, by: number) => {
    const order = [...prefs.order];
    const item = order.splice(index, 1)[0];
    if (!item) return;
    order.splice(index + by, 0, item);
    update({ order });
  };
  if (!ready) return <Text className="p-4">{t("loading")}</Text>;
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <View className="min-h-12 flex-row items-center justify-between gap-4">
        <Text className="flex-1 font-medium">{t("voice.enable")}</Text>
        <Switch
          accessibilityLabel={t("voice.title")}
          checked={prefs.enabled}
          onCheckedChange={(enabled) => update({ enabled })}
        />
      </View>
      {failed && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("saveFailed")}
        </Text>
      )}
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("voice.order")}
      </Text>
      <Text className="text-sm text-muted-foreground">{t("voice.hint")}</Text>
      <View className="rounded-lg border border-border px-3">
        {prefs.order.map((id, index) => {
          const name = names.get(id) ?? String(t("unknown"));
          return (
            <View key={id} className="min-h-14 flex-row items-center gap-1 py-2">
              <View className="flex-1">
                <Text numberOfLines={2}>
                  {index + 1}. {name}
                </Text>
                {id !== AGENT_VOICE && <Text className="text-xs text-muted-foreground">{status(id)}</Text>}
              </View>
              <IconButton
                name="arrow-up"
                accessibilityLabel={t("voice.up", { name })}
                onPress={() => move(index, -1)}
                disabled={!index}
              />
              <IconButton
                name="arrow-down"
                accessibilityLabel={t("voice.down", { name })}
                onPress={() => move(index, 1)}
                disabled={index + 1 === prefs.order.length}
              />
              <IconButton
                name="close"
                accessibilityLabel={t("remove")}
                onPress={() => update({ order: prefs.order.filter((s) => s !== id) })}
              />
            </View>
          );
        })}
        {!prefs.order.length && (
          <Text className="py-4 text-muted-foreground">{t("voice.status.unconfigured")}</Text>
        )}
      </View>
      <View className="flex-row items-center justify-between">
        <Text accessibilityRole="header" className="font-semibold">
          {t("voice.add")}
        </Text>
        <Button variant="ghost" size="sm" onPress={refresh}>
          <Text>{t("voice.check")}</Text>
        </Button>
      </View>
      {loading || error ? (
        <Text>{t(error ? "failed" : "loading")}</Text>
      ) : (
        Array.from(names)
          .filter(([id]) => !prefs.order.includes(id))
          .map(([id, name]) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              className="min-h-12 justify-center rounded-md bg-secondary px-3 py-2 active:opacity-60"
              onPress={() => update({ order: [...prefs.order, id] })}
            >
              <Text>{name}</Text>
              {id !== AGENT_VOICE && <Text className="text-xs text-muted-foreground">{status(id)}</Text>}
            </Pressable>
          ))
      )}
      <Text accessibilityRole="header" className="font-semibold">
        {t("voice.language")}
      </Text>
      <View className="flex-row flex-wrap gap-2">
        {VOICE_LANGUAGES.map((language) => (
          <Button
            key={language}
            variant={language === prefs.language ? "default" : "outline"}
            accessibilityState={{ selected: language === prefs.language }}
            onPress={() => update({ language })}
          >
            <Text>{language === "auto" ? t("voice.detect") : languages[language]}</Text>
          </Button>
        ))}
      </View>
      <Text accessibilityRole="header" className="font-semibold">
        {t("voice.activation")}
      </Text>
      {(["auto", "toggle", "hold"] as const).map((activation) => (
        <Button
          key={activation}
          variant={activation === prefs.activation ? "default" : "outline"}
          accessibilityState={{ selected: activation === prefs.activation }}
          onPress={() => update({ activation })}
        >
          <Text>{t(`voice.${activation}`)}</Text>
        </Button>
      ))}
      <View className="min-h-12 flex-row items-center justify-between gap-4">
        <Text className="flex-1">{t("voice.fillers")}</Text>
        <Switch
          accessibilityLabel={t("voice.fillers")}
          checked={prefs.removeFillers}
          onCheckedChange={(removeFillers) => update({ removeFillers })}
        />
      </View>
      <Text className="font-semibold">{t("voice.vocabulary")}</Text>
      <TextField
        accessibilityLabel={t("voice.vocabulary")}
        value={words ?? prefs.vocabulary.join(", ")}
        onChangeText={setWords}
        placeholder={t("voice.vocabularyHint")}
        onEndEditing={({ nativeEvent }) => {
          const vocabulary = [
            ...new Set(
              nativeEvent.text
                .split(/[,，]/)
                .map((word) => word.trim().slice(0, MAX_VOCABULARY_WORD_LENGTH))
                .filter(Boolean),
            ),
          ].slice(0, MAX_VOCABULARY_WORDS);
          update({ vocabulary });
          setWords(undefined);
        }}
      />
      <Text className="text-sm text-muted-foreground">{t("voice.privacy")}</Text>
    </ScrollView>
  );
}
