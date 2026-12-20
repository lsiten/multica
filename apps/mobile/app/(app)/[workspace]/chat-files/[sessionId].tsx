import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatSessionFilesResponse } from "@multica/core/types";
import { Stack, router, useIsFocused, useLocalSearchParams } from "expo-router";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CheckoutSourceControl } from "@/components/project/checkout-source-control";
import { CommentAttachmentList } from "@/components/issue/comment-attachment-list";
import { Button } from "@/components/ui/button";
import { projectIssuesOptions } from "@/data/queries/projects";
import { ProjectDirectoryBrowser } from "@/components/project/project-directory-browser";
import { ProjectDirectoryStatus } from "@/components/project/project-directory-status";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { useAuthStore } from "@/data/auth-store";
import {
  chatDirectorySource,
  chatTaskSource,
  chatWorktrees,
  chatFilesParamsSchema,
  selectableChatProjects,
  selectedChatProject,
  type ChatFilesScope,
} from "@/data/chat-files";
import { api } from "@/data/api";
import { chatKeys } from "@/data/queries/chat";
import { chatFilesOptions } from "@/data/queries/chat-files";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import type { z } from "zod";

type Params = z.infer<typeof chatFilesParamsSchema>;
type Target = Partial<Pick<Params, "projectId" | "taskId" | "resourceId" | "relativePath" | "view">>;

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
        <ChatFilesContent
          params={params}
          focused={focused}
          scope={{
            workspaceId,
            workspaceSlug: params.workspace,
            userId,
            sessionId: params.sessionId,
            projectId: params.projectId,
          }}
        />
      )}
    </SafeAreaView>
  );
}

function ChatFilesContent({
  params,
  focused,
  scope,
}: {
  readonly params: Params;
  readonly focused: boolean;
  readonly scope: ChatFilesScope;
}) {
  const { t } = useT("chat");
  const projection = useQuery(chatFilesOptions(scope));
  const qc = useQueryClient();
  const choose = useMutation({
    scope: { id: JSON.stringify(["browse", scope.workspaceId, scope.sessionId]) },
    mutationFn: (projectId: string) =>
      api.setBrowsingProject(scope.workspaceId, scope.sessionId, projectId),
    onSuccess: (session) => {
      if (
        useAuthStore.getState().user?.id !== scope.userId ||
        useWorkspaceStore.getState().currentWorkspaceId !== scope.workspaceId
      )
        return;
      if (focused) router.setParams({ projectId: session.selected_project_id ?? undefined });
    },
    onError: () => Alert.alert(t("collaboration:saveFailed")),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: chatKeys.sessions(scope.workspaceId) });
      void qc.invalidateQueries({
        queryKey: ["chat-files", scope.workspaceId, scope.userId, scope.sessionId],
      });
    },
  });
  const runtimes = useQuery({
    ...runtimeListOptions(scope.workspaceId),
    enabled: !!params.resourceId || !!params.taskId,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const goTo = (target: Target) =>
    router.push({
      pathname: "/[workspace]/chat-files/[sessionId]",
      params: {
        workspace: scope.workspaceSlug,
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        ...target,
      },
    });
  // Keep the chat projection observed while a child screen is on top.
  if (!focused) return null;
  if (projection.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (choose.isPending || projection.isPending || projection.isFetching)
    return <ProjectDirectoryStatus loading />;
  if (projection.isError || projection.data?.workspace_id !== scope.workspaceId) {
    return (
      <ProjectDirectoryStatus
        message={t("runtime_files.unavailable")}
        onRetry={() => void projection.refetch()}
      />
    );
  }

  const files = projection.data;
  const project = selectedChatProject(scope, files);
  if (!params.resourceId && !params.taskId) {
    return (
      <ChatFileSources
        files={files}
        scope={scope}
        onChooseProject={(projectId) => {
          if (!choose.isPending) choose.mutate(projectId);
        }}
        onOpenDirectory={(resourceId) => project && goTo({ resourceId, projectId: project.id })}
        onOpenTask={(taskId) => goTo({ taskId, projectId: project?.id })}
      />
    );
  }

  const source = params.taskId
    ? chatTaskSource(scope, files, params.taskId)
    : chatDirectorySource(scope, files, params.resourceId!);
  if (!source) return <ProjectDirectoryStatus message={t("projects:resources.files.unavailable")} />;
  if (runtimes.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (runtimes.isPending) return <ProjectDirectoryStatus loading />;
  if (runtimes.isError && !runtimes.data)
    return (
      <ProjectDirectoryStatus
        message={t("projects:resources.files.load_failed")}
        onRetry={() => void runtimes.refetch()}
      />
    );

  const title =
    params.view === "source-control"
      ? t("projects:resources.git.title")
      : params.relativePath.split("/").pop() ||
        files.directories?.find((directory) => directory.project_resource_id === params.resourceId)
          ?.label ||
        t("runtime_files.title");
  const selection = { resourceId: source.resourceId, taskId: source.taskId };
  return (
    <>
      <Stack.Screen
        options={{
          title,
          headerRight:
            !params.view && !params.relativePath
              ? () => (
                  <IconButton
                    name="git-branch-outline"
                    accessibilityLabel={t("projects:resources.git.title")}
                    onPress={() => goTo({ ...selection, view: "source-control" })}
                  />
                )
              : undefined,
        }}
      />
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
  files,
  scope,
  onChooseProject,
  onOpenDirectory,
  onOpenTask,
}: {
  readonly files: ChatSessionFilesResponse;
  readonly scope: ChatFilesScope;
  readonly onChooseProject: (projectId: string) => void;
  readonly onOpenDirectory: (resourceId: string) => void;
  readonly onOpenTask: (taskId: string) => void;
}) {
  const { t } = useT("chat");
  const projects = selectableChatProjects(scope, files);
  const project = selectedChatProject(scope, files);
  const directories = project ? (files.directories ?? []) : [];
  const worktrees = chatWorktrees(scope, files);
  const issues = useQuery(projectIssuesOptions(scope.workspaceId, project?.id ?? ""));
  const attachments = Array.from(
    new Map(
      [...files.attachments, ...(project ? (files.project_attachments ?? []) : [])]
        .filter((file) => file.workspace_id === scope.workspaceId)
        .map((file) => [file.id, file]),
    ).values(),
  );

  return (
    <ScrollView>
      <View className="gap-1 px-4 py-3">
        <Text className="font-semibold">
          {t("collaboration:chat.using", {
            name: files.project_id
              ? (projects.find((p) => p.id === files.project_id)?.title ?? t("collaboration:unknown"))
              : t("collaboration:chat.workspace"),
          })}
        </Text>
        <Text className="text-sm text-muted-foreground">{t("collaboration:chat.browseHint")}</Text>
      </View>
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
              onPress={() => {
                if (id !== project?.id) onChooseProject(id);
              }}
              className="min-h-12 justify-center border-b border-border px-4 py-3 active:bg-secondary"
            >
              <Text className={id === project?.id ? "font-semibold text-brand" : ""}>{title}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {project && project.id !== files.project_id && (
        <Button
          className="mx-4 my-2"
          variant="outline"
          onPress={() =>
            router.push({
              pathname: "/[workspace]/more/agents",
              params: { workspace: scope.workspaceSlug, projectId: project.id },
            })
          }
        >
          <Text>{t("runtime_files.start_chat")}</Text>
        </Button>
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
          {!directory.runtime_id && (
            <Text className="text-xs text-muted-foreground">
              {t("runtime_files.directory_unavailable")}
            </Text>
          )}
        </Pressable>
      ))}
      {(["current_chat", "project_task"] as const).map((kind) => {
        const rows = worktrees.filter((row) => row.scope === kind);
        return rows.length ? (
          <View key={kind} className="gap-1 px-4 py-2">
            <Text accessibilityRole="header" className="font-semibold">
              {t(kind === "current_chat" ? "runtime_files.chat_dirs" : "runtime_files.other_dirs")}
            </Text>
            {rows.map((row) => (
              <Pressable
                key={row.key}
                accessibilityRole="button"
                disabled={!row.runtimeId}
                className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
                onPress={() => {
                  if (row.taskId) onOpenTask(row.taskId);
                }}
              >
                {row.branchName && <Text>{row.branchName}</Text>}
                <Text numberOfLines={2} className="text-sm text-muted-foreground">
                  {row.path}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null;
      })}
      {!!attachments.length && (
        <View className="gap-2 px-4 py-2">
          <Text accessibilityRole="header" className="font-semibold">
            {t("runtime_files.attachments")}
          </Text>
          <CommentAttachmentList content="" attachments={attachments} />
        </View>
      )}
      {project && (
        <View className="gap-1 px-4 py-2">
          <Text accessibilityRole="header" className="font-semibold">
            {t("runtime_files.issues")}
          </Text>
          {issues.isPending ? (
            <ProjectDirectoryStatus loading />
          ) : issues.isError ? (
            <ProjectDirectoryStatus
              message={t("runtime_files.unavailable")}
              onRetry={() => void issues.refetch()}
            />
          ) : issues.data?.length ? (
            issues.data.map((issue) => (
              <Pressable
                key={issue.id}
                accessibilityRole="button"
                className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
                onPress={() =>
                  router.push({
                    pathname: "/[workspace]/issue/[id]",
                    params: { workspace: scope.workspaceSlug, id: issue.id },
                  })
                }
              >
                <Text numberOfLines={2}>
                  {issue.identifier} · {issue.title}
                </Text>
              </Pressable>
            ))
          ) : (
            <Text>{t("collaboration:empty")}</Text>
          )}
        </View>
      )}
      {directories.length === 0 &&
        !worktrees.length &&
        !attachments.length &&
        (!projects.length || project) && <ProjectDirectoryStatus message={t("runtime_files.empty")} />}
    </ScrollView>
  );
}
