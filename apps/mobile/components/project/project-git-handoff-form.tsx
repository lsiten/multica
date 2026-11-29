import { useState } from "react";
import { Pressable, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceGitHandoffRequest } from "@multica/core/types/workspace-git-handoff";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { ProjectDirectorySource } from "@/data/project-directory";
import {
  createGitHandoffRequest, gitDestinationCheckouts, gitSourceCheckouts, gitTargetHeadOptions,
} from "@/data/project-git-handoff";
import { projectListOptions, projectResourcesOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly head: string;
  readonly onSend: (request: WorkspaceGitHandoffRequest, sender: ProjectDirectorySource) => void;
};

export function ProjectGitHandoffForm({ source, head, onSend }: Props) {
  const { t } = useT("projects");
  const [repositoryId, setRepositoryId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [destinationId, setDestinationId] = useState("");
  const projects = useQuery(projectListOptions(source.workspaceId));
  const runtimes = useQuery(runtimeListOptions(source.workspaceId));
  const sourceResources = useQuery(projectResourcesOptions(source.workspaceId, source.projectId));
  const targetResources = useQuery(projectResourcesOptions(source.workspaceId, projectId));
  const runtimeData = runtimes.data ?? [];
  const sources = gitSourceCheckouts(source, sourceResources.data ?? [], runtimeData);
  const origin = sources.find(({ repository }) => repository.id === repositoryId);
  const eligibleProjects = projects.data?.filter((project) => project.workspace_id === source.workspaceId && !project.archived_at) ?? [];
  const destinationProject = eligibleProjects.find(({ id }) => id === projectId);
  const destinations = origin && destinationProject ? gitDestinationCheckouts(
    origin,
    { projectId, resources: targetResources.data ?? [] },
    runtimeData,
  ).map((checkout) => ({
    ...checkout,
    id: JSON.stringify([origin.directory.runtimeId, checkout.directory.resourceId, checkout.directory.runtimeId, checkout.directory.rootPath, checkout.repository.id]),
  })) : [];
  const target = destinations.find(({ id }) => id === destinationId);
  const history = useQuery(gitTargetHeadOptions(target));
  const base = history.data;
  const baseReady = !!base && base !== head && base.length === head.length;
  const pending = projects.isFetching || runtimes.isFetching || sourceResources.isFetching ||
    (!!projectId && targetResources.isFetching) || (!!target && history.isFetching);
  const offline = projects.isPaused || runtimes.isPaused || sourceResources.isPaused || targetResources.isPaused || history.isPaused;
  const failed = projects.isError || runtimes.isError || sourceResources.isError || targetResources.isError || history.isError;
  const send = () => {
    if (!target || !origin || !base || !baseReady || pending || failed || offline) return;
    const request = createGitHandoffRequest(origin, target, { base, head });
    if (request) onSend(request, origin.directory);
  };

  return (
    <View className="gap-4">
      <HandoffChoices label={t("git_handoff.repository")} options={sources.map(({ repository }) => repository)}
        selected={repositoryId} onChoose={(id) => { setRepositoryId(id); setDestinationId(""); }} />
      {origin && (
        <HandoffChoices label={t("handoff.project")}
          options={eligibleProjects.map(({ id, title }) => ({ id, label: title }))}
          selected={projectId} onChoose={(id) => { setProjectId(id); setDestinationId(""); }} />
      )}
      {destinationProject && origin && (
        <HandoffChoices label={t("handoff.directory")} options={destinations}
          selected={destinationId} onChoose={setDestinationId} />
      )}
      {target && baseReady && (
        <View className="gap-1">
          <Text className="text-sm font-medium">{t("git_handoff.target_head")}</Text>
          <Text selectable className="font-mono text-xs text-muted-foreground">{base}</Text>
        </View>
      )}
      {offline ? <ProjectDirectoryStatus message={t("common:states.offline")} /> :
        failed ? <ProjectDirectoryStatus message={t("handoff.load_failed")} onRetry={() => {
          if (projects.isError) void projects.refetch();
          if (runtimes.isError) void runtimes.refetch();
          if (sourceResources.isError) void sourceResources.refetch();
          if (targetResources.isError) void targetResources.refetch();
          if (history.isError) void history.refetch();
        }} /> :
          pending ? <ProjectDirectoryStatus loading /> :
            target && !baseReady ? <ProjectDirectoryStatus message={t("git_handoff.base_unavailable")} /> :
              (!sources.length || (origin && !eligibleProjects.length) ||
                (destinationProject && !destinations.length)) && (
                <ProjectDirectoryStatus message={t("git_handoff.unavailable")} />
              )}
      <Button onPress={send} disabled={pending || offline || failed || !target || !baseReady}>
        <Text>{t("git_handoff.send")}</Text>
      </Button>
    </View>
  );
}

function HandoffChoices({ label, options, selected, onChoose }: {
  readonly label: string;
  readonly options: readonly { readonly id: string; readonly label: string; readonly runtimeLabel?: string }[];
  readonly selected: string;
  readonly onChoose: (id: string) => void;
}) {
  if (!options.length) return null;
  return (
    <View className="gap-1">
      <Text className="text-sm font-medium">{label}</Text>
      {options.map((item) => (
        <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: item.id === selected }}
          className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary" onPress={() => onChoose(item.id)}>
          <Text className={item.id === selected ? "font-semibold text-brand" : ""} numberOfLines={2}>{item.label}</Text>
          {item.runtimeLabel && <Text className="text-xs text-muted-foreground" numberOfLines={1}>{item.runtimeLabel}</Text>}
        </Pressable>
      ))}
    </View>
  );
}
