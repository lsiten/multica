import { useQuery } from "@tanstack/react-query";
import { Stack, router, useIsFocused, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { CheckoutSourceControl } from "@/components/project/checkout-source-control";
import { ProjectDirectoryBrowser } from "@/components/project/project-directory-browser";
import { ProjectDirectoryStatus } from "@/components/project/project-directory-status";
import { IconButton } from "@/components/ui/icon-button";
import { useAuthStore } from "@/data/auth-store";
import {
  findProjectDirectoryRuntime,
  projectDirectoryReference,
  relativeDirectoryPathSchema,
} from "@/data/project-directory";
import { projectResourcesOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export default function ProjectDirectory() {
  const { workspace, id, resourceId, relativePath, view } = useLocalSearchParams<{
    workspace: string;
    id: string;
    resourceId: string;
    relativePath?: string;
    view?: string;
  }>();
  const path = relativeDirectoryPathSchema.safeParse(relativePath ?? "").data;
  const focused = useIsFocused();
  const { t } = useT("projects");
  const workspaceId = useWorkspaceStore((s) =>
    s.currentWorkspaceSlug === workspace ? s.currentWorkspaceId : null,
  );
  const userId = useAuthStore((s) => s.user?.id);
  const resources = useQuery(projectResourcesOptions(workspaceId, id));
  const resource = resources.data?.find((item) =>
    item.id === resourceId && item.project_id === id && item.workspace_id === workspaceId,
  );
  const directory = resource && projectDirectoryReference(resource);
  const runtimes = useQuery({
    ...runtimeListOptions(workspaceId),
    enabled: Boolean(workspaceId && directory && userId),
  });
  const runtime = workspaceId && userId && directory && runtimes.data
    ? findProjectDirectoryRuntime({ workspaceId, userId, daemonId: directory.daemon_id }, runtimes.data)
    : undefined;
  const sourceControl = view === "source-control";
  const title = sourceControl
    ? t("resources.git.title")
    : path?.split("/").pop() || resource?.label || directory?.label || t("resources.files.title");

  let content;
  let openSourceControl: (() => void) | undefined;
  if (!focused || !workspaceId || !userId) {
    content = null;
  } else if (resources.isPaused || (directory && runtimes.isPaused)) {
    content = <ProjectDirectoryStatus message={t("common:states.offline")} />;
  } else if (resources.isLoading || (directory && runtimes.isLoading)) {
    content = <ProjectDirectoryStatus loading />;
  } else if (resources.isError || runtimes.isError) {
    content = (
      <ProjectDirectoryStatus
        message={t("resources.files.load_failed")}
        onRetry={() => resources.isError ? void resources.refetch() : void runtimes.refetch()}
      />
    );
  } else if (!directory || !runtime || path === undefined) {
    content = <ProjectDirectoryStatus message={t("resources.files.unavailable")} />;
  } else if (runtime.status === "offline") {
    content = <ProjectDirectoryStatus message={t("resources.files.runtime_offline")} onRetry={() => void runtimes.refetch()} />;
  } else {
    const source = {
      workspaceId, workspaceSlug: workspace, userId, projectId: id,
      resourceId, runtimeId: runtime.id, rootPath: directory.local_path,
    };
    if (!sourceControl && !path) {
      openSourceControl = () => router.push({
        pathname: "/[workspace]/project/[id]/files/[resourceId]",
        params: { workspace, id, resourceId, view: "source-control" },
      });
    }
    content = sourceControl ? (
      <CheckoutSourceControl key={JSON.stringify(source)} source={source} />
    ) : (
      <ProjectDirectoryBrowser
        key={JSON.stringify([source, path])}
        source={source}
        relativePath={path}
        onOpenDirectory={(childPath) => router.push({
          pathname: "/[workspace]/project/[id]/files/[resourceId]",
          params: { workspace, id, resourceId, relativePath: childPath },
        })}
      />
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-background" edges={["bottom"]}>
      <Stack.Screen options={{
        title,
        headerRight: openSourceControl ? () => (
          <IconButton
            name="git-branch-outline"
            accessibilityLabel={t("resources.git.title")}
            onPress={openSourceControl}
          />
        ) : undefined,
      }} />
      {content}
    </SafeAreaView>
  );
}
