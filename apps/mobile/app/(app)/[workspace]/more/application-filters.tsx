import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { applicationStatusFilterSchema, type ApplicationFilters } from "@multica/core/applications/filters";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { emptyFilters, useApplicationFilters } from "@/data/queries/applications";
import { projectListOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export default function ApplicationFiltersSheet() {
  const { t } = useT("applications");
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { owner, projectId, runtimeId } = useLocalSearchParams<{
    owner: string;
    projectId?: string;
    runtimeId?: string;
  }>();
  const saved = useApplicationFilters((s) => s.filters[owner]);
  const [draft, setDraft] = useState<ApplicationFilters>(
    saved ?? {
      ...emptyFilters,
      projectId: projectId || "all",
      runtimeIds: runtimeId ? [runtimeId] : null,
    },
  );
  const projects = useQuery(projectListOptions(ws));
  const runtimes = useQuery(runtimeListOptions(ws));
  const option = (id: string, label: string, selected: boolean, onPress: () => void) => (
    <Button
      key={id}
      variant={selected ? "default" : "outline"}
      accessibilityState={{ selected }}
      onPress={onPress}
      className="max-w-full"
    >
      <Text numberOfLines={1}>{label}</Text>
    </Button>
  );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("title")}
      </Text>
      <View className="gap-3">
        <Text className="font-medium">{t("status_filter")}</Text>
        <View className="flex-row flex-wrap gap-2">
          {applicationStatusFilterSchema
            .unwrap()
            .options.map((status) =>
              option(
                status,
                t(
                  status === "all"
                    ? "all_statuses"
                    : status === "attention"
                      ? "unhealthy_count"
                      : `status.${status}`,
                ),
                draft.status === status,
                () => setDraft({ ...draft, status }),
              ),
            )}
        </View>
        <Text className="font-medium">{t("kind")}</Text>
        <View className="flex-row flex-wrap gap-2">
          {(["all", "service", "composition"] as const).map((kind) =>
            option(kind, t(kind === "all" ? "all_kinds" : kind), draft.kind === kind, () =>
              setDraft({ ...draft, kind }),
            ),
          )}
        </View>
        <Text className="font-medium">{t("publication_filter")}</Text>
        <View className="flex-row flex-wrap gap-2">
          {(["all", "published", "unpublished"] as const).map((publication) =>
            option(
              publication,
              t(publication === "all" ? "all_publications" : publication),
              draft.publication === publication,
              () => setDraft({ ...draft, publication }),
            ),
          )}
        </View>
        <Text className="font-medium">{t("project")}</Text>
        {option("all", t("all_projects"), draft.projectId === "all", () =>
          setDraft({ ...draft, projectId: "all" }),
        )}
        {projects.data?.map((project) =>
          option(project.id, project.title, draft.projectId === project.id, () =>
            setDraft({ ...draft, projectId: project.id }),
          ),
        )}
        <Text className="font-medium">{t("runtimes")}</Text>
        {option("all", t("all_runtimes"), !draft.runtimeIds, () => setDraft({ ...draft, runtimeIds: null }))}
        {runtimes.data?.map((host) =>
          option(host.id, runtimeDisplayLabel(host), !!draft.runtimeIds?.includes(host.id), () => {
            const ids = new Set(draft.runtimeIds);
            if (ids.has(host.id)) ids.delete(host.id);
            else ids.add(host.id);
            setDraft({ ...draft, runtimeIds: ids.size ? [...ids] : null });
          }),
        )}
        {(projects.isError || runtimes.isError) && (
          <Button
            onPress={() => {
              void projects.refetch();
              void runtimes.refetch();
            }}
          >
            <Text>{t("retry")}</Text>
          </Button>
        )}
      </View>
      <View className="flex-row gap-2">
        <Button variant="ghost" onPress={() => setDraft(emptyFilters)}>
          <Text>{t("clear_filters")}</Text>
        </Button>
        <Button
          className="flex-1"
          onPress={() => {
            if (owner)
              useApplicationFilters.setState(({ filters }) => ({ filters: { ...filters, [owner]: draft } }));
            router.back();
          }}
        >
          <Text>{t("collaboration:done")}</Text>
        </Button>
      </View>
    </ScrollView>
  );
}
