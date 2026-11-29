import { useState } from "react";
import { Pressable, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { workspaceOperationPathSchema } from "@multica/core/types/workspace-file-operation";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { projectHandoffDestinations, type HandoffDestination, type HandoffSelection } from "@/data/project-handoff";
import { projectListOptions, projectResourcesOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";

type Props = {
  readonly selection: HandoffSelection;
  readonly onStart: (destination: HandoffDestination, path: string) => void;
};

const destinationKey = (destination: HandoffDestination) =>
  JSON.stringify([destination.resourceId, destination.runtimeId, destination.sourceRuntimeId, destination.rootPath]);

export function ProjectHandoffForm({ selection, onStart }: Props) {
  const { t } = useT("projects");
  const [projectId, setProjectId] = useState("");
  const [destinationId, setDestinationId] = useState("");
  const [path, setPath] = useState(selection.path.split("/").at(-1) ?? "");
  const { workspaceId } = selection.source;
  const projects = useQuery(projectListOptions(workspaceId));
  const resources = useQuery(projectResourcesOptions(workspaceId, projectId));
  const runtimes = useQuery({ ...runtimeListOptions(workspaceId), enabled: Boolean(projectId) });
  const allowedProjects = projects.data?.filter((project) => project.workspace_id === workspaceId && !project.archived_at);
  const selectedProject = allowedProjects?.find(({ id }) => id === projectId);
  const eligible = selectedProject && !resources.isError && !runtimes.isError
    ? projectHandoffDestinations(selection, { projectId, resources: resources.data ?? [] }, runtimes.data ?? [])
    : [];
  const selected = eligible.find((destination) => destinationKey(destination) === destinationId);
  const pathValid = workspaceOperationPathSchema.safeParse(path).success;
  const busy = projects.isPending || (!!projectId && (resources.isPending || runtimes.isPending));
  const offline = projects.isPaused || resources.isPaused || runtimes.isPaused;
  const failed = projects.isError || resources.isError || runtimes.isError;
  const ready = !!selected && pathValid && !offline && !failed &&
    !projects.isFetching && !resources.isFetching && !runtimes.isFetching;
  const pathLabel = t("handoff.path");

  return (
    <View className="gap-4">
      <View className="gap-1">
        <Text className="text-sm font-medium">{t("handoff.project")}</Text>
        {selectedProject ? (
          <View className="flex-row items-center gap-2">
            <Text className="flex-1" numberOfLines={2}>{selectedProject.title}</Text>
            <Button variant="ghost" onPress={() => { setProjectId(""); setDestinationId(""); }}>
              <Text>{t("handoff.change")}</Text>
            </Button>
          </View>
        ) : allowedProjects?.map((project) => (
          <Pressable key={project.id} accessibilityRole="button" onPress={() => {
            setProjectId(project.id);
            setDestinationId("");
          }} className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary">
            <Text numberOfLines={2}>{project.title}</Text>
          </Pressable>
        ))}
      </View>
      {selectedProject && (
        <View className="gap-1">
          <Text className="text-sm font-medium">{t("handoff.directory")}</Text>
          {eligible.map((destination) => (
            <Pressable
              key={destinationKey(destination)}
              accessibilityRole="button"
              accessibilityState={{ selected: selected === destination }}
              onPress={() => setDestinationId(destinationKey(destination))}
              className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
            >
              <Text numberOfLines={2} className={selected === destination ? "font-semibold text-brand" : ""}>
                {destination.label}
              </Text>
              <Text numberOfLines={1} className="text-xs text-muted-foreground">{destination.runtimeLabel}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {offline ? <ProjectDirectoryStatus message={t("common:states.offline")} /> :
        failed ? <ProjectDirectoryStatus message={t("handoff.load_failed")} onRetry={() => {
          if (projects.isError) void projects.refetch();
          if (resources.isError) void resources.refetch();
          if (runtimes.isError) void runtimes.refetch();
        }} /> :
          busy ? <ProjectDirectoryStatus loading /> :
            ((allowedProjects?.length ?? 0) === 0 || (!!selectedProject && eligible.length === 0)) &&
            <ProjectDirectoryStatus message={t("handoff.unavailable")} />}
      {selected && (
        <View className="gap-2">
          <Text className="text-sm font-medium">{pathLabel}</Text>
          <TextField accessibilityLabel={pathLabel} value={path} onChangeText={setPath}
            autoCapitalize="none" autoCorrect={false} invalid={!pathValid} maxLength={4096} />
          {!pathValid && <Text className="text-sm text-destructive">{t("file_operations.invalid_path")}</Text>}
          <Button onPress={() => { if (ready) onStart(selected, path); }} disabled={!ready}>
            <Text>{t(selection.intent === "move" ? "handoff.start_move" : "handoff.start_copy")}</Text>
          </Button>
        </View>
      )}
    </View>
  );
}
