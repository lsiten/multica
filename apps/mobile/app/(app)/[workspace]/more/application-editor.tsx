import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  applicationTemplates,
  buildApplicationConfig,
  type PreparationDraft,
} from "@multica/core/applications/config";
import { applicationEnvironmentText } from "@multica/core/applications/display";
import { parseApplicationImport, type ApplicationImportFormat } from "@multica/core/applications/importers";
import {
  defaultApplicationConfig,
  type Application,
  type ApplicationConfig,
  type ApplicationRelation,
} from "@multica/core/applications/schema";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { useApplicationBoard } from "@/data/queries/applications";
import { projectListOptions, projectResourcesOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";

export default function ApplicationEditor() {
  const { id, projectId } = useLocalSearchParams<{ id?: string; projectId?: string }>();
  const { t } = useT("applications");
  const { board, ws } = useApplicationBoard();
  const initial = board.data?.applications.find((app) => app.id === id);
  if (id && !initial)
    return (
      <View className="flex-1 gap-3 bg-background p-4">
        <Text>{t(board.isPending ? "collaboration:loading" : "load_failed")}</Text>
        {!board.isPending && (
          <Button onPress={() => void board.refetch()}>
            <Text>{t("retry")}</Text>
          </Button>
        )}
      </View>
    );
  return <Form key={ws + "/" + (id ?? "new")} initial={initial} projectId={projectId} />;
}

function Form({ initial, projectId }: { initial?: Application; projectId?: string }) {
  const { t } = useT("applications");
  const { ws, slug, board, refresh } = useApplicationBoard();
  const projects = useQuery(projectListOptions(ws));
  const [base] = useState(initial);
  const [name, setName] = useState(base?.name ?? "");
  const [description, setDescription] = useState(base?.description ?? "");
  const [selected, setSelected] = useState(base?.project_id ?? projectId ?? "");
  const project = selected || (projects.data?.length === 1 ? projects.data[0]?.id : "") || "";
  const [kind, setKind] = useState<"service" | "composition">(
    base?.kind === "composition" ? "composition" : "service",
  );
  const [config, setConfig] = useState(base?.config ?? defaultApplicationConfig());
  const [program, setProgram] = useState(config.command[0] ?? "");
  const [args, setArgs] = useState(JSON.stringify(config.command.slice(1)));
  const [environment, setEnvironment] = useState(applicationEnvironmentText(config.environment));
  const [localEnv, setLocalEnv] = useState(applicationEnvironmentText(config.local_env));
  const [prepare, setPrepare] = useState<PreparationDraft[]>(
    config.prepare.map((step) => ({
      program: step.args[0] ?? "",
      arguments: JSON.stringify(step.args.slice(1)),
      timeout: step.timeout_seconds,
    })),
  );
  const [relations, setRelations] = useState(base?.relations ?? []);
  const [format, setFormat] = useState<ApplicationImportFormat>("compose");
  const [importText, setImportText] = useState("");
  const resources = useQuery(projectResourcesOptions(ws, project));
  const related = board.data?.applications.filter((a) => a.id !== base?.id && a.project_id === project) ?? [];
  const snapshot = JSON.stringify([
    name,
    description,
    kind,
    selected,
    config,
    program,
    args,
    environment,
    localEnv,
    prepare,
    relations,
  ]);
  const [baseline] = useState(snapshot);
  const dirty = baseline !== snapshot;
  const save = useMutation({
    mutationFn: async () => {
      if (!name.trim() || !project || (base && base.revision !== initial?.revision))
        throw new Error("invalid_config");
      const next = buildApplicationConfig({
        kind,
        config,
        program,
        argumentsText: args,
        environmentText: environment,
        localEnvText: localEnv,
        prepare,
      });
      const common = { name: name.trim(), description: description.trim(), config: next };
      return base
        ? api.saveApplication(ws, {
            kind: "update",
            id: base.id,
            input: { ...common, revision: base.revision, relations },
          })
        : api.saveApplication(ws, { kind: "create", input: { ...common, project_id: project, kind } });
    },
    onSuccess: (saved) => {
      if (base || !slug) router.back();
      else
        router.replace({
          pathname: "/[workspace]/more/application/[id]",
          params: { workspace: slug, id: saved.id },
        });
    },
    onSettled: () => refresh(),
    onError: () => Alert.alert(t("invalid_config")),
  });
  const set = (patch: Partial<ApplicationConfig>) => setConfig((old) => ({ ...old, ...patch }));
  const changeRelation = (index: number, patch: Partial<ApplicationRelation>) =>
    setRelations((items) => items.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  const setStep = (i: number, patch: Partial<PreparationDraft>) =>
    setPrepare((items) => items.map((entry, j) => (j === i ? { ...entry, ...patch } : entry)));
  const applyImport = () => {
    try {
      const imported = parseApplicationImport(format, importText);
      if (imported.command[0]) {
        setProgram(imported.command[0]);
        setArgs(JSON.stringify(imported.command.slice(1)));
      }
      if (Object.keys(imported.environment).length)
        setEnvironment(applicationEnvironmentText(imported.environment));
      set({ port: imported.port || config.port, entry_path: imported.entryPath || config.entry_path });
      setImportText("");
    } catch {
      Alert.alert(t("import_failed"));
    }
  };
  const field = (key: string, value: string, change: (value: string) => void, multi = false) => {
    const label: string = t(key);
    const props = {
      value,
      onChangeText: change,
      accessibilityLabel: label,
      autoCorrect: false,
      editable: !save.isPending,
    };
    return (
      <View className="gap-2">
        <Text className="text-sm font-medium">{label}</Text>
        {multi ? (
          <AutosizeTextArea {...props} minHeight={76} autoCapitalize="none" />
        ) : (
          <TextField {...props} autoCapitalize="none" />
        )}
      </View>
    );
  };
  const number = (key: string, value: number, change: (next: number) => void) =>
    field(key, value ? String(value) : "", (text) => {
      if (/^\d*$/.test(text)) change(Number(text));
    });
  const toggle = (key: string, value: boolean, update: (value: boolean) => void) => (
    <View className="min-h-11 flex-row items-center justify-between gap-4">
      <Text className="flex-1 text-sm">{t(key)}</Text>
      <Switch
        accessibilityLabel={t(key)}
        checked={value}
        disabled={save.isPending}
        onCheckedChange={update}
      />
    </View>
  );
  const choice = (id: string, label: string, active: boolean, pick: () => void) => (
    <Button
      key={id}
      variant={active ? "default" : "outline"}
      className="max-w-full"
      accessibilityState={{ selected: active }}
      onPress={pick}
      disabled={save.isPending}
    >
      <Text numberOfLines={1}>{label}</Text>
    </Button>
  );
  const close = () => {
    if (!dirty) {
      router.back();
      return;
    }
    Alert.alert(t("discard_title"), t("discard_help"), [
      { text: t("keep_editing"), style: "cancel" },
      { text: t("discard"), style: "destructive", onPress: () => router.back() },
    ]);
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Stack.Screen options={{ gestureEnabled: !dirty && !save.isPending }} />
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t(base ? "edit" : "new")}
      </Text>
      <View className="gap-3 pb-3">
        {field("name", name, setName)}
        {field("description", description, setDescription, true)}
        {!base && (
          <>
            <Text className="font-semibold">{t("project")}</Text>
            {projects.data
              ?.filter((item) => !item.archived_at)
              .map((item) =>
                choice(item.id, item.title, project === item.id, () => {
                  setSelected(item.id);
                  set({ resource_id: "", connections: [] });
                }),
              )}
            <Text className="font-semibold">{t("kind")}</Text>
            <View className="flex-row flex-wrap gap-2">
              {(["service", "composition"] as const).map((item) =>
                choice(item, t(item), kind === item, () => setKind(item)),
              )}
            </View>
          </>
        )}
        {(projects.isError || resources.isError) && (
          <Button
            variant="outline"
            onPress={() => {
              void projects.refetch();
              if (project) void resources.refetch();
            }}
          >
            <Text>{t("retry")}</Text>
          </Button>
        )}
        {kind === "service" && (
          <>
            <Text className="font-semibold">{t("mode")}</Text>
            <View className="flex-row flex-wrap gap-2">
              {(["managed", "external"] as const).map((mode) =>
                choice(mode, t(mode), config.mode === mode, () => set({ mode })),
              )}
            </View>
            {config.mode === "external" ? (
              <Text className="text-sm text-muted-foreground">{t("external_help")}</Text>
            ) : (
              <>
                <Text className="font-semibold">{t("resource")}</Text>
                {!resources.data?.length && (
                  <Text className="text-sm text-muted-foreground">
                    {t(resources.isLoading ? "collaboration:loading" : "no_resources")}
                  </Text>
                )}
                {resources.data?.map((item) =>
                  choice(item.id, item.label || item.resource_type, item.id === config.resource_id, () =>
                    set({ resource_id: item.id }),
                  ),
                )}
                <Text className="font-semibold">{t("template")}</Text>
                <View className="flex-row flex-wrap gap-2">
                  {Object.entries(applicationTemplates).map(([key, template]) =>
                    choice(key, t(`template_${key}`), false, () => {
                      setProgram(template.program);
                      setArgs(JSON.stringify(template.args));
                      set({
                        port: template.port,
                        health: { ...config.health, kind: "http", path: template.path },
                      });
                    }),
                  )}
                </View>
                <View className="flex-row flex-wrap gap-2">
                  {(["compose", "procfile", "package"] as const).map((item) =>
                    choice(item, t(`import_${item}`), format === item, () => setFormat(item)),
                  )}
                </View>
                {field("import_config", importText, setImportText, true)}
                <Button variant="outline" disabled={!importText.trim()} onPress={applyImport}>
                  <Text>{t("import_apply")}</Text>
                </Button>
                {field("program", program, setProgram)}
                {field("arguments", args, setArgs, true)}
                <Text className="text-sm text-muted-foreground">{t("arguments_help")}</Text>
                {field("work_dir", config.work_dir, (work_dir) => set({ work_dir }))}
                {field("ref", config.ref, (ref) => set({ ref }))}
                {field("environment", environment, setEnvironment, true)}
                {field("local_env", localEnv, setLocalEnv, true)}
                <Text className="text-sm text-muted-foreground">{t("local_env_help")}</Text>
                <Text className="font-semibold">{t("prepare")}</Text>
                {prepare.map((row, index) => (
                  <View key={index} className="gap-2 rounded-lg border border-border p-3">
                    {field("program", row.program, (program) => setStep(index, { program }))}
                    {field("arguments", row.arguments, (args) => setStep(index, { arguments: args }))}
                    {number("timeout", row.timeout, (timeout) => setStep(index, { timeout }))}
                    <Button
                      variant="ghost"
                      onPress={() => setPrepare((old) => old.filter((_, i) => i !== index))}
                    >
                      <Text>{t("remove")}</Text>
                    </Button>
                  </View>
                ))}
                <Button
                  variant="outline"
                  onPress={() => setPrepare([...prepare, { program: "", arguments: "[]", timeout: 60 }])}
                >
                  <Text>{t("add_prepare")}</Text>
                </Button>
                {toggle("restart_policy", config.restart.enabled, (enabled) =>
                  set({ restart: { ...config.restart, enabled } }),
                )}
                {config.restart.enabled && (
                  <>
                    {number("restart_attempts", config.restart.max_attempts, (max_attempts) =>
                      set({ restart: { ...config.restart, max_attempts } }),
                    )}
                    {number("restart_delay", config.restart.delay_seconds, (delay_seconds) =>
                      set({ restart: { ...config.restart, delay_seconds } }),
                    )}
                  </>
                )}
                {toggle("restore", config.restart.restore, (restore) =>
                  set({ restart: { ...config.restart, restore } }),
                )}
              </>
            )}
            {number("port", config.port, (port) => set({ port }))}
            {field("entry_path", config.entry_path, (entry_path) => set({ entry_path }))}
            {toggle("auto_publish", config.auto_publish, (auto_publish) => set({ auto_publish }))}
            <Text className="font-semibold">{t("health")}</Text>
            <View className="flex-row flex-wrap gap-2">
              {(["none", "tcp", "http"] as const).map((value) =>
                choice(value, t(`health_${value}`), config.health.kind === value, () =>
                  set({ health: { ...config.health, kind: value } }),
                ),
              )}
            </View>
            {config.health.kind === "http" &&
              field("health_path", config.health.path, (path) => set({ health: { ...config.health, path } }))}
            {number("timeout", config.health.timeout_seconds, (timeout_seconds) =>
              set({ health: { ...config.health, timeout_seconds } }),
            )}
            {number("interval", config.health.interval_seconds, (interval_seconds) =>
              set({ health: { ...config.health, interval_seconds } }),
            )}
          </>
        )}
        {base && (
          <>
            <Text className="font-semibold">{t("orchestration")}</Text>
            {relations.map((relation, index) => (
              <View key={index} className="gap-2 rounded-lg border border-border p-3">
                <Text>
                  {related.find((item) => item.id === relation.target_id)?.name ?? relation.target_id}
                </Text>
                <View className="flex-row flex-wrap gap-2">
                  {(["depends_on", "related", "contains"] as const)
                    .filter((type) => type !== "contains" || kind === "composition")
                    .map((type) =>
                      choice(type, t(type), relation.type === type, () =>
                        changeRelation(index, {
                          type,
                          condition: type === "depends_on" ? "healthy" : "",
                          start_external: false,
                        }),
                      ),
                    )}
                </View>
                {relation.type === "contains" &&
                  toggle("required", relation.required, (required) => changeRelation(index, { required }))}
                {relation.type === "depends_on" && (
                  <>
                    <View className="flex-row flex-wrap gap-2">
                      {(["started", "healthy"] as const).map((condition) =>
                        choice(condition, t(condition), relation.condition === condition, () =>
                          changeRelation(index, { condition }),
                        ),
                      )}
                    </View>
                    {toggle("start_external", relation.start_external, (start_external) =>
                      changeRelation(index, { start_external }),
                    )}
                    {kind === "service" &&
                      config.mode === "managed" &&
                      field(
                        "connection_variable",
                        config.connections.find((item) => item.target_id === relation.target_id)
                          ?.url_variable ?? "",
                        (value) => {
                          const remaining = config.connections.filter(
                            (item) => item.target_id !== relation.target_id,
                          );
                          set({
                            connections: value
                              ? [...remaining, { target_id: relation.target_id, url_variable: value }]
                              : remaining,
                          });
                        },
                      )}
                  </>
                )}
                <Button
                  variant="ghost"
                  onPress={() => {
                    setRelations(relations.filter((_, i) => i !== index));
                    set({
                      connections: config.connections.filter((item) => item.target_id !== relation.target_id),
                    });
                  }}
                >
                  <Text>{t("remove")}</Text>
                </Button>
              </View>
            ))}
            {related
              .filter((app) => !relations.some((row) => row.target_id === app.id))
              .map((target) =>
                choice(target.id, t("add_relation") + " · " + target.name, false, () =>
                  setRelations([
                    ...relations,
                    {
                      source_id: base.id,
                      target_id: target.id,
                      type: kind === "composition" ? "contains" : "depends_on",
                      required: true,
                      condition: kind === "composition" ? "" : "healthy",
                      start_external: false,
                    },
                  ]),
                ),
              )}
          </>
        )}
      </View>
      <View className="flex-row gap-3">
        <Button variant="outline" disabled={save.isPending} onPress={close}>
          <Text>{t("cancel")}</Text>
        </Button>
        <Button
          className="flex-1"
          disabled={!dirty || !project || !name.trim() || save.isPending}
          onPress={() => save.mutate()}
        >
          <Text>{t("save")}</Text>
        </Button>
      </View>
    </ScrollView>
  );
}
