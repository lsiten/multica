import { useDraftGuard } from "@/lib/use-draft-guard";
import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { canAssignAgentToIssue, canEditAgent } from "@multica/core/permissions/rules";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { agentListOptions } from "@/data/queries/agents";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { api } from "@/data/api";
import { useT } from "@/lib/i18n";

export default function AgentDetails() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, slug, role, userId, member } = useWorkspaceAccess();
  const agents = useQuery({ ...agentListOptions(ws), enabled: member });
  const hosts = useQuery({ ...runtimeListOptions(ws), enabled: member });
  const agent = agents.data?.find(
    (entry) => entry.id === id && entry.workspace_id === ws && !entry.archived_at,
  );
  const { t } = useT("collaboration");
  if (!agent || !slug)
    return (
      <View className="flex-1 gap-3 bg-background p-4">
        <Text>{t(agents.isLoading ? "loading" : "unknown")}</Text>
        {agents.isError && (
          <Button onPress={() => void agents.refetch()}>
            <Text>{t("retry")}</Text>
          </Button>
        )}
      </View>
    );
  const runtime = hosts.data?.find((host) => host.id === agent.runtime_id);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Stack.Screen options={{ title: agent.name }} />
      <View className="flex-row items-center gap-3">
        <ActorAvatar
          type="agent"
          id={agent.id}
          name={agent.name}
          avatarUrl={agent.avatar_url}
          showPresence
          size={44}
        />
        <View className="flex-1">
          <Text className="text-lg font-semibold">{agent.name}</Text>
          <Text className="text-sm text-muted-foreground">
            {runtime ? runtimeDisplayLabel(runtime) : t("unknown")} {agent.model}
          </Text>
        </View>
      </View>
      {!!agent.description && <Text selectable>{agent.description}</Text>}
      {member && canAssignAgentToIssue(agent, { userId, role }).allowed && (
        <Button
          onPress={() =>
            router.push({
              pathname: "/[workspace]/chat-context",
              params: { workspace: slug, agentId: id, restart: "open" },
            })
          }
        >
          <Text>{t("chat.start")}</Text>
        </Button>
      )}
      {runtime && (
        <Button
          variant="outline"
          onPress={() =>
            router.push({
              pathname: "/[workspace]/more/runtime/[id]",
              params: { workspace: slug, id: runtime.id },
            })
          }
        >
          <Text>{t("navigation:more_menu.runtimes")}</Text>
        </Button>
      )}
      {member && canEditAgent(agent, { userId, role }).allowed && (
        <Identity key={JSON.stringify([ws, id, userId])} ws={ws} id={id} />
      )}
    </ScrollView>
  );
}

function Identity({ ws, id }: { ws: string; id: string }) {
  const { t } = useT("runtime");
  const qc = useQueryClient();
  const key = ["agent-identity", ws, id] as const;
  const identity = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.agentIdentity(ws, id, signal),
    retry: false,
    gcTime: 0,
  });
  const [draft, setDraft] = useState<{ email: string; phone: string }>();
  const fields = draft ?? { email: identity.data?.email ?? "", phone: identity.data?.phone ?? "" };
  const save = useMutation({
    mutationFn: () =>
      api.agentIdentity(ws, id, undefined, { email: fields.email.trim(), phone: fields.phone.trim() }),
    onMutate: () => qc.cancelQueries({ queryKey: key }),
    onSuccess: async (value) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData(key, value);
      setDraft(undefined);
      Alert.alert(t("identity.saved_toast"));
    },
    onError: () => Alert.alert(t("identity.save_failed_toast")),
  });
  const dirty =
    !!draft &&
    (draft.email !== (identity.data?.email ?? "") || draft.phone !== (identity.data?.phone ?? ""));
  useDraftGuard(dirty, save.isPending, t("collaboration:discardSettings"));
  return (
    <View className="gap-3 border-t border-border pt-4">
      <Text accessibilityRole="header" className="font-semibold">
        {t("identity_title")}
      </Text>
      <Text className="text-sm text-muted-foreground">{t("identity.description")}</Text>
      {identity.isError && !identity.data ? (
        <Button onPress={() => void identity.refetch()}>
          <Text>{t("identity.retry")}</Text>
        </Button>
      ) : !identity.data ? (
        <Text>{t("collaboration:loading")}</Text>
      ) : (
        <>
          <TextField
            value={fields.email}
            autoCapitalize="none"
            keyboardType="email-address"
            editable={!save.isPending}
            accessibilityLabel={t("identity.email_label")}
            placeholder={t("identity.email_label")}
            onChangeText={(email) => setDraft({ ...fields, email })}
          />
          <TextField
            value={fields.phone}
            keyboardType="phone-pad"
            editable={!save.isPending}
            accessibilityLabel={t("identity.phone_label")}
            placeholder={t("identity.phone_placeholder")}
            onChangeText={(phone) => setDraft({ ...fields, phone })}
          />
          <Button disabled={!dirty || save.isPending} onPress={() => save.mutate()}>
            <Text>{t("identity.save")}</Text>
          </Button>
        </>
      )}
    </View>
  );
}
