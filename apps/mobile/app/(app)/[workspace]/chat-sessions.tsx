/**
 * Chat session-switch sheet — presented as a formSheet by the parent Stack.
 * Reads the session list from the chat cache and writes the user's pick
 * through a shared "active session" store so the chat tab picks it up on
 * dismiss.
 *
 * Why a tiny dedicated store: the chat tab's `activeSessionId` used to live
 * as a `useState` inside `chat.tsx`, but now that session picking happens
 * on a separate route screen, we need a cross-screen channel. Same minimum
 * pattern as `useNewIssueDraftStore` for the new-issue form.
 */
import { useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import type { ChatSession } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { chatSessionsOptions } from "@/data/queries/chat";
import { useDeleteChatSession } from "@/data/mutations/chat";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { cn } from "@/lib/utils";
import { chatSessionDisplayTitle } from "@/lib/chat-session-title";
import { useT } from "@/lib/i18n";

export default function ChatSessionsRoute() {
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { t } = useT("chat");
  const list = useQuery(chatSessionsOptions(wsId));
  const sessions = list.data ?? [];
  const activeSessionId = useChatSessionPickerStore((s) => s.activeSessionId);
  const requestSelect = useChatSessionPickerStore((s) => s.requestSelect);
  const deleteSession = useDeleteChatSession();
  const [archiveView, setArchiveView] = useState(
    sessions.some((row) => row.id === activeSessionId && row.status === "archived"),
  );
  const archived = sessions.filter((row) => row.status === "archived");
  const visible = archiveView ? archived : sessions.filter((row) => row.status === "active");

  const confirmDelete = (session: ChatSession) => {
    if (session.is_project_default) return;
    Alert.alert(
      t("alerts.delete_title"),
      chatSessionDisplayTitle(session.title, t),
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: t("alerts.delete_confirm"),
          style: "destructive",
          onPress: () => {
            void deleteSession.mutateAsync(session.id).then(
              () => {
                if (session.id === useChatSessionPickerStore.getState().activeSessionId) requestSelect(null);
              },
              () => Alert.alert(t("collaboration:chat.deletedFailed")),
            );
          },
        },
      ],
      { cancelable: true },
    );
  };

  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <View className="flex-row items-center justify-between gap-3 px-4 pt-4 pb-3">
        <Text className="flex-1 text-base font-semibold text-foreground">{t("sessions.title")}</Text>
        {slug && (
          <Button
            size="sm"
            variant="outline"
            onPress={() =>
              router.replace({
                pathname: "/[workspace]/chat-settings",
                params: { workspace: slug },
              })
            }
          >
            <Text>{t("collaboration:group.new")}</Text>
          </Button>
        )}
      </View>
      {(archiveView || archived.length > 0) && (
        <View className="flex-row gap-2 px-4 pb-2">
          <Button
            size="sm"
            variant={archiveView ? "outline" : "default"}
            onPress={() => setArchiveView(false)}
          >
            <Text>{t("collaboration:group.active")}</Text>
          </Button>
          <Button
            size="sm"
            variant={archiveView ? "default" : "outline"}
            onPress={() => setArchiveView(true)}
          >
            <Text>
              {t("sessions.archived")} ({archived.length})
            </Text>
          </Button>
        </View>
      )}
      <View>
        {list.isError ? (
          <Button variant="outline" onPress={() => void list.refetch()}>
            <Text>{t("collaboration:retry")}</Text>
          </Button>
        ) : list.isLoading ? (
          <Text className="p-4">{t("collaboration:loading")}</Text>
        ) : visible.length === 0 ? (
          <View className="px-4 py-8">
            <Text className="text-sm text-muted-foreground text-center">{t("sessions.empty")}</Text>
          </View>
        ) : (
          visible.map((session) => {
            const selected = session.id === activeSessionId;
            const archived = session.status === "archived";
            return (
              <Pressable
                key={session.id}
                onPress={() => {
                  requestSelect(session.id);
                  router.back();
                }}
                onLongPress={session.is_project_default ? undefined : () => confirmDelete(session)}
                className={cn(
                  "flex-row items-center gap-3 px-4 py-3 active:bg-secondary",
                  selected && "bg-secondary/60",
                )}
              >
                <View
                  className={cn(
                    "h-2 w-2 rounded-full",
                    !archived && session.has_unread ? "bg-primary" : "bg-transparent",
                  )}
                />
                <ActorAvatar type="agent" id={session.agent_id} size={32} showPresence />
                <View className="flex-1">
                  <Text
                    className={cn(
                      "text-sm text-foreground",
                      !archived && session.has_unread && "font-semibold",
                    )}
                    numberOfLines={1}
                  >
                    {chatSessionDisplayTitle(session.title, t)}
                  </Text>
                  {(session.kind === "group" || session.pinned) && (
                    <Text className="mt-0.5 text-xs text-muted-foreground">
                      {[
                        session.kind === "group" && t("collaboration:group.label"),
                        session.pinned && t("collaboration:group.pinned"),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  )}
                  {archived ? (
                    <Text className="text-xs text-muted-foreground mt-0.5">{t("sessions.archived")}</Text>
                  ) : null}
                </View>
                {selected ? <Text className="text-sm text-primary font-semibold">✓</Text> : null}
              </Pressable>
            );
          })
        )}
      </View>
    </ScrollView>
  );
}
