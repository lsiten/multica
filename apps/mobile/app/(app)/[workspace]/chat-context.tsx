import { useState } from "react";
import { ScrollView } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ChatScopeFields } from "@/components/chat/chat-scope-fields";
import { useChatScope, useChatScopeChoice, type ChatScopeChoice } from "@/data/queries/chat-scope";
import { agentListOptions } from "@/data/queries/agents";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useT } from "@/lib/i18n";

export default function ChatContextSheet() {
  const { t } = useT("collaboration");
  const { agentId, projectId, restart } = useLocalSearchParams<{
    agentId: string;
    projectId?: string;
    restart?: string;
  }>();
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const agents = useQuery(agentListOptions(wsId));
  const agent = agents.data?.find((entry) => entry.id === agentId && !entry.archived_at);
  const [choice, setChoice] = useState<ChatScopeChoice>();
  const scope = useChatScope(agentId, null, !!agent, choice);
  const initial = projectId && !choice && scope.loaded;
  if (initial) setChoice({ key: scope.key, projectId, squadId: null });
  const apply = () => {
    if (scope.blocked || !agent) return;
    useChatScopeChoice.setState({ key: scope.key, projectId: scope.projectId, squadId: scope.squadId });
    if (restart === "open" && slug) {
      router.replace({
        pathname: "/[workspace]/(tabs)/chat",
        params: { workspace: slug, newAgent: agent.id },
      });
    } else {
      if (restart) useChatSessionPickerStore.getState().requestSelect(null, agent.id);
      router.back();
    }
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("chat.title")}
      </Text>
      <Text className="mb-3 text-sm text-muted-foreground">{agent?.name}</Text>
      {scope.failed || agents.isError ? (
        <Button
          variant="outline"
          onPress={() => {
            void agents.refetch();
            scope.refresh();
          }}
        >
          <Text>{t("retry")}</Text>
        </Button>
      ) : !scope.loaded ? (
        <Text>{t(agents.isSuccess && !agent ? "unknown" : "loading")}</Text>
      ) : (
        <>
          <ChatScopeFields scope={scope} setChoice={setChoice} />
          <Button
            variant="outline"
            disabled={scope.blocked || !slug}
            onPress={() => {
              if (!slug) return;
              router.replace({
                pathname: "/[workspace]/chat-settings",
                params: {
                  workspace: slug,
                  agentId,
                  projectId: scope.projectId ?? "",
                  squadId: scope.squadId ?? "",
                  restart: restart ?? "",
                },
              });
            }}
          >
            <Text>{t("group.new")}</Text>
          </Button>
          <Button className="mt-3" disabled={scope.blocked} onPress={apply}>
            <Text>{t(restart ? "chat.start" : "done")}</Text>
          </Button>
        </>
      )}
    </ScrollView>
  );
}
