import { useState } from "react";
import { Alert, View } from "react-native";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  environmentPolicySchema,
  type EnvironmentPolicyStatus,
  type EnvironmentPolicy,
} from "@multica/core/types/environment-operations";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { useT } from "@/lib/i18n";

export function EnvironmentPolicyForm({ ws, id, disabled }: { ws: string; id: string; disabled: boolean }) {
  const key = ["environment-policy", ws, id] as const;
  const { t } = useT("runtime");
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.environmentPolicy(ws, id, signal),
    retry: false,
  });
  const save = useMutation({
    mutationFn: (policy: EnvironmentPolicy) => api.environmentPolicy(ws, id, undefined, policy),
    onSuccess: (status) => {
      client.setQueryData(key, status);
      Alert.alert(t("environments.policy.saved"));
    },
    onError: () => Alert.alert(t("collaboration:saveFailed")),
  });
  if (query.isError)
    return (
      <Button onPress={() => void query.refetch()}>
        <Text>{t("collaboration:retry")}</Text>
      </Button>
    );
  if (!query.data) return <Text>{t("collaboration:loading")}</Text>;
  return (
    <Policy
      key={JSON.stringify(query.data.policy)}
      status={query.data}
      disabled={disabled || save.isPending}
      save={save.mutate}
    />
  );
}

function Policy({
  status,
  disabled,
  save,
}: {
  status: EnvironmentPolicyStatus;
  disabled: boolean;
  save: (policy: EnvironmentPolicy) => void;
}) {
  const { t } = useT("runtime");
  const [policy, setPolicy] = useState(status.policy);
  const fields = [
    ["archive_after_hours", "archive_hours", 1],
    ["cache_after_hours", "cache_hours", 1],
    ["pressure_cache_after_hours", "pressure_cache_hours", 1],
    ["max_idle_environments", "max_count", 1],
    ["max_directory_bytes", "max_size", 1024 ** 3],
    ["minimum_free_bytes", "min_free", 1024 ** 3],
  ] as const;
  const [edits, setEdits] = useState<Record<string, string>>({});
  const parsed = environmentPolicySchema.safeParse({
    ...policy,
    archive_after_hours: status.task_retention_supported ? 0 : policy.archive_after_hours,
  });
  const valid = Object.values(edits).every((value) => value.trim() && Number.isFinite(Number(value)));
  return (
    <View className="gap-3">
      <Text className="text-sm text-muted-foreground">
        {t(
          status.task_retention_supported
            ? "environments.policy.task_retention_help"
            : "environments.policy.retention_help",
        )}
      </Text>
      <View className="min-h-11 flex-row items-center justify-between gap-3">
        <Text className="flex-1">{t("environments.policy.enabled")}</Text>
        <Switch
          disabled={disabled}
          checked={policy.enabled}
          onCheckedChange={(enabled) => setPolicy({ ...policy, enabled })}
          accessibilityLabel={t("environments.policy.enabled")}
        />
      </View>
      {fields.map(([key, name, divisor]) =>
        key === "archive_after_hours" && status.task_retention_supported ? null : (
          <View key={key} className="gap-1">
            <Text className="text-sm">{t(`environments.policy.${name}`)}</Text>
            <TextField
              value={edits[key] ?? String(policy[key] / divisor)}
              keyboardType="decimal-pad"
              editable={!disabled}
              accessibilityLabel={t(`environments.policy.${name}`)}
              onChangeText={(value) => {
                setEdits({ ...edits, [key]: value });
                setPolicy({
                  ...policy,
                  [key]: divisor === 1 ? Number(value) : Math.round(Number(value) * divisor),
                });
              }}
            />
          </View>
        ),
      )}
      <Button
        disabled={disabled || !valid || !parsed.success}
        onPress={() => {
          if (parsed.success) save(parsed.data);
        }}
      >
        <Text>{t("environments.policy.save")}</Text>
      </Button>
    </View>
  );
}
