import { useDraftGuard } from "@/lib/use-draft-guard";
import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_JEV_MODEL,
  DEFAULT_JEV_REVISION,
  validRemoteJev,
  type WorkspaceJevConfig,
  type JevSource,
} from "@multica/core/types/jev";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api, ApiError } from "@/data/api";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";

export default function JevSettings() {
  const { t } = useT("runtime");
  const { ws, admin, member, userId, slug } = useWorkspaceAccess();
  const key = ["jev-settings", ws, userId] as const;
  const qc = useQueryClient();
  const config = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.jevConfig(ws, signal),
    enabled: member,
    retry: false,
  });
  const [edited, setEdited] = useState<{ ws: string; revision: number; config: WorkspaceJevConfig }>();
  const active = edited?.ws === ws ? edited : config.data;
  const draft = active?.config;
  const save = useMutation({
    mutationFn: () => {
      if (!admin || !active) throw new Error("not_authorized");
      return api.jevConfig(ws, undefined, {
        revision: active.revision,
        config: { ...active.config, revision: 0 },
      });
    },
    onMutate: () => qc.cancelQueries({ queryKey: key }),
    onSuccess: (value) => {
      qc.setQueryData(key, value);
      setEdited(undefined);
      Alert.alert(t("jev.saved"));
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        Alert.alert(t("jev.conflict"), undefined, [
          { text: t("collaboration:cancel"), style: "cancel" },
          {
            text: t("jev.retry"),
            onPress: () => {
              setEdited(undefined);
              void config.refetch();
            },
          },
        ]);
      } else Alert.alert(t("jev.save_failed"));
    },
  });
  const dirty = !!edited && edited.ws===ws && !!draft &&
    (["source","model_id","model_revision","device","endpoint","credential_env","timeout_seconds"] as const)
      .some((field)=>(draft[field]??"")!==(config.data?.config[field]??""));
  useDraftGuard(dirty,save.isPending,t("collaboration:discardSettings"));
  if (!draft || !member)
    return (
      <View className="flex-1 justify-center gap-4 bg-background p-4">
        <Text>{t(config.isLoading ? "jev.loading" : "jev.load_failed")}</Text>
        {member && (
          <Button onPress={() => void config.refetch()}>
            <Text>{t("jev.retry")}</Text>
          </Button>
        )}
      </View>
    );
  const disabled = !admin || save.isPending;
  const edit = (updates: Partial<WorkspaceJevConfig>) =>
    setEdited({ ws, revision: active.revision, config: { ...draft, ...updates } });
  const selectSource = (source: JevSource) => {
    if (draft.source === source) return;
    const next: WorkspaceJevConfig = { source, revision: 0, timeout_seconds: draft.timeout_seconds };
    if (source === "local")
      Object.assign(next, {
        model_id: DEFAULT_JEV_MODEL,
        model_revision: DEFAULT_JEV_REVISION,
        device: "auto",
      });
    setEdited({ ws, revision: active.revision, config: next });
  };
  const valid =
    draft.timeout_seconds >= 1 &&
    draft.timeout_seconds <= 300 &&
    (draft.source !== "remote" || validRemoteJev(draft)) &&
    (draft.source !== "local" ||
      (!!draft.model_id?.trim() && /^[a-f0-9]{40}$/.test(draft.model_revision ?? "")));
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Text accessibilityRole="header" className="font-semibold">
        {t("jev.source_title")}
      </Text>
      {(["agent_context", "local", "remote"] as const).map((source) => (
        <Button
          key={source}
          disabled={disabled}
          variant={source === draft.source ? "default" : "outline"}
          onPress={() => selectSource(source)}
          accessibilityState={{ selected: source === draft.source }}
        >
          <Text>{t(`jev.${source}`)}</Text>
        </Button>
      ))}
      {draft.source === "agent_context" && (
        <Text className="text-sm text-muted-foreground">{t("jev.self_assessment_hint")}</Text>
      )}
      {draft.source !== "agent_context" && (
        <>
          <Text>{t("jev.model_id")}</Text>
          <TextField
            value={draft.model_id ?? ""}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={200}
            accessibilityLabel={t("jev.model_id")}
            onChangeText={(model_id) => edit({ model_id })}
          />
        </>
      )}
      {draft.source === "local" && (
        <>
          <Text className="text-sm text-muted-foreground">{t("jev.local_description")}</Text>
          <Text>{t("jev.repository_revision")}</Text>
          <TextField
            value={draft.model_revision ?? ""}
            editable={!disabled}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={40}
            accessibilityLabel={t("jev.repository_revision")}
            onChangeText={(model_revision) => edit({ model_revision })}
          />
          <Text>{t("jev.device")}</Text>
          <View className="flex-row flex-wrap gap-2">
            {(["auto", "cpu", "mps", "cuda"] as const).map((device) => (
              <Button
                key={device}
                variant={draft.device === device ? "default" : "outline"}
                disabled={disabled}
                onPress={() => edit({ device })}
              >
                <Text>{device.toUpperCase()}</Text>
              </Button>
            ))}
          </View>
        </>
      )}
      {draft.source === "remote" && (
        <>
          <Text>{t("jev.endpoint")}</Text>
          <TextField
            value={draft.endpoint ?? ""}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!disabled}
            placeholder={t("jev.endpoint_placeholder")}
            onChangeText={(endpoint) => edit({ endpoint })}
          />
          <Text>{t("jev.credential_env")}</Text>
          <TextField
            value={draft.credential_env ?? ""}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!disabled}
            placeholder={t("jev.credential_env_placeholder")}
            onChangeText={(credential_env) => edit({ credential_env })}
          />
          {!validRemoteJev(draft) && (
            <Text className="text-sm text-destructive">{t("jev.remote_invalid")}</Text>
          )}
        </>
      )}
      <Text>{t("jev.timeout")}</Text>
      <TextField
        value={draft.timeout_seconds ? String(draft.timeout_seconds) : ""}
        editable={!disabled}
        keyboardType="numeric"
        accessibilityLabel={t("jev.timeout")}
        onChangeText={(text) => {
          if (/^\d*$/.test(text)) edit({ timeout_seconds: Number(text) });
        }}
      />
      {admin ? (
        <>
          <Button disabled={!dirty || !valid || save.isPending} onPress={() => save.mutate()}>
            <Text>{t(save.isPending ? "jev.saving" : "jev.save")}</Text>
          </Button>
          <Button variant="outline" onPress={() => slug && router.push(`/${slug}/more/settings/decisions`)}>
            <Text>{t("jev_logs.title")}</Text>
          </Button>
        </>
      ) : (
        <Text className="text-sm text-muted-foreground">{t("jev.admin_only")}</Text>
      )}
    </ScrollView>
  );
}
