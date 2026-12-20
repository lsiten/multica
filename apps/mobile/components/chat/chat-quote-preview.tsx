import { useState } from "react";
import { Pressable, View, ScrollView, Modal } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import type { ChatReference } from "@multica/core/chat/document-reference";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

export function ChatQuotePreview({ reference, remove }: { reference: ChatReference; remove: () => void }) {
  const [open, setOpen] = useState(false);
  const { t } = useT("collaboration");
  return (
    <View className="mx-4 mb-1 flex-row items-center gap-2 rounded-md bg-secondary px-3">
      <Pressable
        accessibilityRole="button"
        onPress={() => setOpen(true)}
        className="min-h-12 flex-1 justify-center"
      >
        <Text numberOfLines={1} className="text-sm font-medium">
          {reference.label}
        </Text>
        <Text numberOfLines={1} className="text-xs text-muted-foreground">
          {reference.content}
        </Text>
      </Pressable>
      <Button
        size="sm"
        variant="ghost"
        accessibilityLabel={t("chat.removeRef", { name: reference.label })}
        onPress={remove}
      >
        <Text>{t("remove")}</Text>
      </Button>
      {open && (
        <Modal presentationStyle="pageSheet" onRequestClose={() => setOpen(false)}>
          <SafeAreaProvider>
            <SafeAreaView className="flex-1 bg-background">
              <View className="flex-row items-center gap-2 border-b border-border px-4 py-2">
                <Text accessibilityRole="header" className="flex-1 font-semibold">
                  {reference.label}
                </Text>
                <Button variant="ghost" onPress={() => setOpen(false)}>
                  <Text>{t("done")}</Text>
                </Button>
              </View>
              <ScrollView contentContainerClassName="p-4">
                <Text selectable className="font-mono text-sm">
                  {reference.content}
                </Text>
              </ScrollView>
            </SafeAreaView>
          </SafeAreaProvider>
        </Modal>
      )}
    </View>
  );
}
