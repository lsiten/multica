import { useQuery } from "@tanstack/react-query";
import type { ChatSessionFilesResponse } from "@multica/core/types";
import { Stack, router, useIsFocused, useLocalSearchParams } from "expo-router";
import { Pressable, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CheckoutSourceControl } from "@/components/project/checkout-source-control";
import { ProjectDirectoryBrowser } from "@/components/project/project-directory-browser";
import { ProjectDirectoryStatus } from "@/components/project/project-directory-status";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { useAuthStore } from "@/data/auth-store";
import {
  chatDirectorySource, chatFilesParamsSchema, selectableChatProjects, selectedChatProject, type ChatFilesScope,
} from "@/data/chat-files";
import { chatFilesOptions } from "@/data/queries/chat-files";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import type { z } from "zod";

type Params = z.infer<typeof chatFilesParamsSchema>;
type Target = Partial<Pick<Params, "projectId" | "resourceId" | "relativePath" | "view">>;

export default function ChatFiles() {
  const params = chatFilesParamsSchema.safeParse(useLocalSearchParams()).data;
  const workspaceId = useWorkspaceStore((s) =>
    s.currentWorkspaceSlug === params?.workspace ? s.currentWorkspaceId : null,
  );
  const userId = useAuthStore((s) => s.user?.id);
  const focused = useIsFocused();
  const { t } = useT("chat");

  return (
    <SafeAreaView className="flex-1 bg-background" edges={["bottom"]}>
      <Stack.Screen options={{ title: t("runtime_files.title") }} />
      {params && workspaceId && userId && (
        <ChatFilesContent params={params} focused={focused} scope={{
          workspaceId, workspaceSlug: params.workspace, userId, sessionId: params.sessionId, projectId: params.projectId,
        }} />
      )}
    </SafeAreaView>
  );
}

function ChatFilesContent({ params, focused, scope }: {
  readonly params: Params;
  readonly focused: boolean;
  readonly scope: ChatFilesScope;
}) {
  const { t } = useT("chat");
  const projection = useQuery(chatFilesOptions(scope));
  const runtimes = useQuery({
    ...runtimeListOptions(scope.workspaceId),
    enabled: !!params.resourceId,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const goTo = (target: Target) => router.push({
    pathname: "/[workspace]/chat-files/[sessionId]",
    params: { workspace: scope.workspaceSlug, sessionId: scope.sessionId, projectId: scope.projectId, ...target },
  });
  // Keep the chat projection observed while a child screen is on top.
  if (!focused) return null;
  if (projection.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (projection.isPending || projection.isFetching) return <ProjectDirectoryStatus loading />;
  if (projection.isError || projection.data?.workspace_id !== scope.workspaceId) {
    return <ProjectDirectoryStatus
      message={t("runtime_files.unavailable")}
      onRetry={() => void projection.refetch()}
    />;
  }

  const files = projection.data;
  const project = selectedChatProject(scope, files);
  if (!params.resourceId) {
    return <ChatFileSources
      files={files}
      scope={scope}
      onChooseProject={(projectId) => goTo({ projectId })}
      onOpenDirectory={(resourceId) => project && goTo({ resourceId })}
    />;
  }

  const source = chatDirectorySource(scope, files, params.resourceId);
  if (!source) return <ProjectDirectoryStatus message={t("projects:resources.files.unavailable")} />;
  if (runtimes.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (runtimes.isPending) return <ProjectDirectoryStatus loading />;
  if (runtimes.isError && !runtimes.data) return (
    <ProjectDirectoryStatus message={t("projects:resources.files.load_failed")} onRetry={() => void runtimes.refetch()} />
  );

  const title = params.view === "source-control"
    ? t("projects:resources.git.title")
    : params.relativePath.split("/").pop() ||
      files.directories?.find((directory) => directory.project_resource_id === params.resourceId)?.label ||
      t("runtime_files.title");
  const selection = { resourceId: source.resourceId };
  return (
    <>
      <Stack.Screen options={{
        title,
        headerRight: !params.view && !params.relativePath ? () => (
          <IconButton
            name="git-branch-outline"
            accessibilityLabel={t("projects:resources.git.title")}
            onPress={() => goTo({ ...selection, view: "source-control" })}
          />
        ) : undefined,
      }} />
      {params.view === "source-control" ? (
        <CheckoutSourceControl source={source} key={JSON.stringify(source)} />
      ) : (
        <ProjectDirectoryBrowser
          key={JSON.stringify([source, params.relativePath])}
          source={source}
          relativePath={params.relativePath}
          onOpenDirectory={(relativePath) => goTo({ ...selection, relativePath })}
        />
      )}
    </>
  );
}

function ChatFileSources({
  files, scope, onChooseProject, onOpenDirectory,
}: {
  readonly files: ChatSessionFilesResponse;
  readonly scope: ChatFilesScope;
  readonly onChooseProject: (projectId: string) => void;
  readonly onOpenDirectory: (resourceId: string) => void;
}) {
  const { t } = useT("chat");
  const projects = selectableChatProjects(scope, files);
  const project = selectedChatProject(scope, files);
  const directories = project ? files.directories ?? [] : [];

  return (
    <ScrollView>
      {(projects.length > 1 || (projects.length > 0 && !project)) && (
        <View>
          <Text className="px-4 py-2 text-xs text-muted-foreground" accessibilityRole="header">
            {t("runtime_files.projects")}
          </Text>
          {projects.map(({ id, title }) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityState={{ selected: id === project?.id }}
              onPress={() => { if (id !== project?.id) onChooseProject(id); }}
              className="min-h-12 justify-center border-b border-border px-4 py-3 active:bg-secondary"
            >
              <Text className={id === project?.id ? "font-semibold text-brand" : ""}>{title}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {directories.map((directory) => (
        <Pressable
          key={directory.project_resource_id}
          accessibilityRole="button"
          accessibilityState={{ disabled: !directory.runtime_id }}
          disabled={!directory.runtime_id}
          onPress={() => onOpenDirectory(directory.project_resource_id)}
          className="min-h-12 justify-center gap-1 border-b border-border px-4 py-3 active:bg-secondary"
        >
          <Text numberOfLines={2}>{directory.label || directory.path}</Text>
          {!directory.runtime_id && <Text className="text-xs text-muted-foreground">{t("runtime_files.directory_unavailable")}</Text>}
        </Pressable>
      ))}
      {directories.length === 0 && (!projects.length || project) && (
        <ProjectDirectoryStatus message={t("runtime_files.empty")} />
      )}
    </ScrollView>
  );
}
