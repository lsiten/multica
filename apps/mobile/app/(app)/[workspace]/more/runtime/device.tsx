import { confirmsDeviceSave, devicePolicyDraft, devicePolicyUpdate, sameDeviceSettings, type DevicePolicyDraft } from "@/lib/device-policy-draft";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { router, useLocalSearchParams, useIsFocused } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  testDeviceOperations,
  testDevicePrincipalKinds,
  type TestDevice,
  type TestDeviceGrant,
} from "@multica/core/types/test-device";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import { projectListOptions } from "@/data/queries/projects";
import { deviceKey, deviceOptions } from "@/data/queries/test-devices";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";

export default function DeviceSheet() {
  const { t } = useT("runtime");
  const { device } = useLocalSearchParams<{ device: string }>();
  const { ws, member, userId } = useWorkspaceAccess();
  const list = useQuery({ ...deviceOptions(ws), enabled: member });
  const item = list.data?.find((row) => row.id === device);
  if (!member || !item?.can_manage)
    return (
      <View className="gap-3 p-4">
        <Text>{t(list.isLoading ? "test_devices.loading" : "collaboration:unknown")}</Text>
        {list.isError && (
          <Button onPress={() => void list.refetch()}>
            <Text>{t("collaboration:retry")}</Text>
          </Button>
        )}
      </View>
    );
  return <DeviceForm key={JSON.stringify([ws,userId,device])} ws={ws} device={item} />;
}

function DeviceForm({ device, ws }: { device: TestDevice; ws: string }) {
  const { t } = useT("runtime");
  const qc = useQueryClient();
  const [draft, setDraft] = useState<DevicePolicyDraft | null>(null);
  const latest = devicePolicyDraft(device);
  const value = draft ?? latest;
  const { name, registered, automatic, confirmation, grants, revision } = value;
  const dirty = draft !== null;
  const submitting = useRef(false);
  const [rejectedRevision, setRejectedRevision] = useState<number>();
  const members = useQuery(memberListOptions(ws));
  const agents = useQuery(agentListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  const directory = {
    member: (members.data ?? []).map((m) => ({ id: m.id, name: m.name || m.email })),
    project: (projects.data ?? []).filter((p) => !p.archived_at).map((p) => ({ id: p.id, name: p.title })),
    agent: (agents.data ?? []).filter((a) => !a.archived_at),
  };
  const save = useMutation({
    mutationFn: async (submitted: DevicePolicyDraft) => {
      const rows = await api.testDevices(ws, undefined, {
        id: device.id,
        update: devicePolicyUpdate(submitted),
      });
      const saved = rows.find((row) => row.id === device.id);
      if (!saved || !confirmsDeviceSave(saved, submitted)) throw new Error("Unconfirmed device settings");
      return saved;
    },
    onSuccess: async (saved) => {
      await qc.cancelQueries({ queryKey: deviceKey(ws) });
      qc.setQueryData<TestDevice[]>(deviceKey(ws), (items) =>
        items?.map((item) =>
          item.id === saved.id && item.policy_revision <= saved.policy_revision ? saved : item,
        ),
      );
    },
    onSettled: async () => {
      try {
        await qc.cancelQueries({ queryKey: deviceKey(ws) });
        await qc.invalidateQueries({ queryKey: deviceKey(ws) });
      } finally {
        submitting.current = false;
      }
    },
    onError: (error, submitted) => {
      if ("status" in error && error.status === 409) setRejectedRevision(submitted.revision);
      Alert.alert(t("collaboration:saveFailed"));
    },
  });
  const focused = useIsFocused();
  const returned = useRef(false);
  const confirmed = save.isSuccess && save.variables === draft && save.data.policy_revision >= device.policy_revision;
  const locked = save.isPending || confirmed;
  const conflict = dirty && !locked && (revision !== latest.revision || rejectedRevision === revision);
  useDraftGuard(dirty && !confirmed, save.isPending, t("collaboration:discardSettings"));
  useEffect(() => {
    if (focused && confirmed && !returned.current) {
      returned.current = true;
      router.back();
    }
  }, [focused, confirmed]);
  const edit = (patch: Partial<DevicePolicyDraft>) => {
    if (submitting.current || locked) return;
    const next = { ...value, ...patch };
    setDraft(sameDeviceSettings(next, latest) ? null : next);
    save.reset();
  };
  const change = (index: number, patch: Partial<TestDeviceGrant>) =>
    edit({ grants: grants.map((g, i) => (i === index ? { ...g, ...patch } : g)) });
  const resolveConflict = (keep: boolean) => {
    if (!conflict || submitting.current) return;
    Alert.alert(t(keep ? "test_devices.keep_local" : "test_devices.reload"), t(keep ?
      "test_devices.replace_warning" : "collaboration:discardSettings"), [
      { text: t("collaboration:cancel"), style: "cancel" },
      { text: t("collaboration:confirm"), style: "destructive", onPress: () => {
        if (submitting.current) return;
        setRejectedRevision(undefined);
        save.reset();
        setDraft(keep && !sameDeviceSettings(value, latest) ? { ...value, revision: latest.revision } : null);
      } },
    ]);
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("test_devices.manage")}
      </Text>
      <View className="gap-3">
        <Text className="text-sm text-muted-foreground">
          {t("test_devices.access_help", { name: device.name })}
        </Text>
        <TextField
          value={name}
          editable={!locked}
          onChangeText={(name) => edit({ name })}
          maxLength={180}
          accessibilityLabel={t("test_devices.name")}
        />
        <DeviceToggle label={t("test_devices.registered")} locked={locked} checked={registered} update={(registered) => edit({ registered })} />
        <DeviceToggle label={t("test_devices.automatic")} locked={locked} checked={automatic} update={(automatic) => edit({ automatic })} />
        <DeviceToggle label={t("test_devices.confirmation")} locked={locked} checked={confirmation} update={(confirmation) => edit({ confirmation })} />
        {grants.map((grant, index) => (
          <View key={index} className="gap-2 rounded-lg border border-border p-3">
            <View className="flex-row flex-wrap gap-2">
              {testDevicePrincipalKinds.map((kind) => (
                <Button
                  key={kind}
                  disabled={locked}
                  size="sm"
                  variant={grant.principal.kind === kind ? "default" : "outline"}
                  onPress={() => change(index, { principal: { kind, id: "" } })}
                >
                  <Text>{t(`test_devices.principal.${kind}`)}</Text>
                </Button>
              ))}
            </View>
            <Text className="text-sm font-medium">{t("test_devices.select_principal")}</Text>
            {directory[grant.principal.kind].map((item) => (
              <Button
                key={item.id}
                disabled={locked}
                size="sm"
                variant={grant.principal.id === item.id ? "default" : "outline"}
                onPress={() => change(index, { principal: { ...grant.principal, id: item.id } })}
              >
                <Text numberOfLines={1}>{item.name}</Text>
              </Button>
            ))}
            <Text className="text-sm">{t("test_devices.applications")}</Text>
            <TextField
              editable={!locked}
              value={grant.applications.join(",")}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(text) => change(index, { applications: text.split(",") })}
              accessibilityLabel={t("test_devices.applications")}
            />
            {testDeviceOperations.map((op) => (
              <DeviceToggle
                key={op}
                label={t(`test_devices.operation.${op}`)}
                checked={grant.operations.includes(op)}
                locked={locked}
                update={(checked) => change(index, {
                  operations: checked
                    ? [...grant.operations, op]
                    : grant.operations.filter((entry) => entry !== op),
                })}
              />
            ))}
            <Button variant="ghost" disabled={locked} onPress={() => edit({ grants: grants.filter((_, i) => i !== index) })}>
              <Text>{t("test_devices.remove_grant")}</Text>
            </Button>
          </View>
        ))}
        <Button
          variant="outline"
          disabled={locked}
          onPress={() => edit({ grants: [
            ...grants,
            { principal: { kind: "member", id: "" }, applications: [], operations: [] },
          ] })}
        >
          <Text>{t("test_devices.add_grant")}</Text>
        </Button>
      </View>
      {conflict && (
        <View className="gap-2 rounded-lg border border-border p-3">
          <Text accessibilityRole="alert" className="text-sm font-medium">
            {t(rejectedRevision === revision ? "collaboration:saveFailed" : "test_devices.changed_elsewhere")}
          </Text>
          <Text>{t("test_devices.remote_settings", { revision: latest.revision, name: latest.name })}</Text>
          {(["registered", "automatic", "confirmation"] as const).map((field) => (
            <Text key={field}>{t(`test_devices.${field}`)} · {t(latest[field] ? "test_devices.on" : "test_devices.off")}</Text>
          ))}
          {latest.grants.map((grant, index) => (
            <Text key={index}>
              {t(`test_devices.principal.${grant.principal.kind}`)} · {directory[grant.principal.kind].find((item) => item.id === grant.principal.id)?.name ?? grant.principal.id}
              {"\n"}{grant.applications.join(", ")} · {grant.operations.map((op) => t(`test_devices.operation.${op}`)).join(", ")}
            </Text>
          ))}
          {latest.grants.length === 0 && <Text>{t("test_devices.no_grants")}</Text>}
          {revision === latest.revision ? (
            <Button variant="outline" onPress={() => void qc.invalidateQueries({ queryKey: deviceKey(ws) })}>
              <Text>{t("collaboration:retry")}</Text>
            </Button>
          ) : (
            <>
              <Button variant="outline" onPress={() => resolveConflict(false)}><Text>{t("test_devices.reload")}</Text></Button>
              <Button variant="outline" onPress={() => resolveConflict(true)}><Text>{t("test_devices.keep_local")}</Text></Button>
            </>
          )}
        </View>
      )}
      <Button
        disabled={
          !dirty || locked || conflict ||
          grants.some((g) => !g.principal.id || !g.operations.length || !g.applications.some((s) => s.trim()))
        }
        onPress={() => {
          if (!draft || submitting.current || conflict || locked) return;
          submitting.current = true;
          save.mutate(draft);
        }}
      >
        <Text>{t("collaboration:save")}</Text>
      </Button>
    </ScrollView>
  );
}

function DeviceToggle({ label, checked, update, locked }: {
  label: string;
  checked: boolean;
  update: (value: boolean) => void;
  locked: boolean;
}) {
  return (
    <View className="min-h-11 flex-row items-center justify-between gap-3">
      <Text className="flex-1">{label}</Text>
      <Switch checked={checked} onCheckedChange={update} accessibilityLabel={label} disabled={locked} />
    </View>
  );
}
