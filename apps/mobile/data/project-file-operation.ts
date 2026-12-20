import { directoryIdentity } from "@/data/project-directory";
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import type { RuntimeDevice } from "@multica/core/types/agent";
import {
  workspaceFileOperationRejectionSchema,
  workspaceFileOperationSchema,
  type WorkspaceFileOperation,
} from "@multica/core/types/workspace-file-operation";
import * as SecureStore from "expo-secure-store";
import { z } from "zod";
import { api, ApiError } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { invalidateProjectDirectories } from "@/data/queries/project-directory";
import { runtimeListOptions } from "@/data/queries/runtimes";

export const mobileProjectFileOperationSchema = workspaceFileOperationSchema.refine((operation) =>
  operation.kind === "move" || operation.kind === "trash"
    ? Boolean(operation.expected_file_id)
    : operation.kind !== "create_file" || operation.content === undefined,
);

const baseSource = z.object({
  workspaceId: z.string().min(1),
  workspaceSlug: z.string().min(1),
  userId: z.string().min(1),
  projectId: z.string(),
  runtimeId: z.string().min(1),
  rootPath: z.string().min(1).max(4096),
  chatSessionId: z.string().optional(),
});
const pendingSchema = z.object({
  commandId: z.string().uuid(),
  source: z.union([
    baseSource.extend({
      resourceId: z.string().min(1),
      projectId: z.string().min(1),
      taskId: z.never().optional(),
    }),
    baseSource.extend({ taskId: z.string().min(1), resourceId: z.never().optional() }),
  ]),
  operation: mobileProjectFileOperationSchema,
});

const pendingKey = (source: ProjectDirectorySource) =>
  ["project-file-operation", source.workspaceId, source.userId, directoryIdentity(source)] as const;

const storageKey = (source: ProjectDirectorySource) =>
  `multica.project-file-operation.${source.workspaceId}.${source.userId}.${directoryIdentity(source)}`;

const pendingKeys = new Set<string>();

export function canRetryProjectFileOperation(
  pending: z.infer<typeof pendingSchema>,
  source: ProjectDirectorySource,
  runtimes?: readonly RuntimeDevice[],
) {
  const original = pending.source;
  if (
    original.workspaceId !== source.workspaceId ||
    original.userId !== source.userId ||
    original.projectId !== source.projectId ||
    directoryIdentity(original) !== directoryIdentity(source) ||
    original.rootPath !== source.rootPath
  )
    return false;
  if (original.runtimeId === source.runtimeId) return true;
  const owned = runtimes?.filter(
    (runtime) =>
      runtime.workspace_id === source.workspaceId &&
      runtime.owner_id === source.userId &&
      runtime.runtime_mode === "local",
  );
  const previousHost = owned?.find((runtime) => runtime.id === original.runtimeId)?.daemon_id;
  return (
    !!previousHost && owned?.find((runtime) => runtime.id === source.runtimeId)?.daemon_id === previousHost
  );
}

export const projectFileCapabilitiesOptions = (source: ProjectDirectorySource) =>
  queryOptions({
    queryKey: ["project-file-capabilities", source.workspaceId, source.userId] as const,
    queryFn: ({ signal }) => api.getProjectFileCapabilities(signal),
    retry: false,
  });

export const pendingProjectFileOperationOptions = (source: ProjectDirectorySource) =>
  queryOptions({
    queryKey: pendingKey(source),
    queryFn: async () => {
      const raw = await SecureStore.getItemAsync(storageKey(source));
      return raw === null ? null : pendingSchema.parse(JSON.parse(raw));
    },
    networkMode: "always",
    retry: false,
  });

export async function executeProjectFileOperation(
  client: QueryClient,
  source: ProjectDirectorySource,
  operation?: WorkspaceFileOperation,
): Promise<
  | "applied"
  | "rejected"
  | "destination_exists"
  | "restore_path_occupied"
  | "unconfirmed"
  | "blocked"
  | "storage_failed"
> {
  const key = storageKey(source);
  if (operation && !mobileProjectFileOperationSchema.safeParse(operation).success) return "blocked";
  if (pendingKeys.has(key) || !api.getToken() || useAuthStore.getState().user?.id !== source.userId)
    return "blocked";
  pendingKeys.add(key);
  try {
    const stored = await client.fetchQuery({ ...pendingProjectFileOperationOptions(source), staleTime: 0 });
    if ((stored && operation) || (!stored && !operation)) return "blocked";
    if (
      stored &&
      !canRetryProjectFileOperation(
        stored,
        source,
        client.getQueryData(runtimeListOptions(source.workspaceId).queryKey),
      )
    )
      return "blocked";
    const pending = stored ?? pendingSchema.parse({ source, operation, commandId: randomUUID() });
    if (!stored) {
      await SecureStore.setItemAsync(key, JSON.stringify(pending));
      client.setQueryData(pendingKey(source), pending);
    }
    if (!api.getToken() || useAuthStore.getState().user?.id !== source.userId) return "blocked";

    let outcome: "applied" | "rejected" | "destination_exists" | "restore_path_occupied";
    try {
      const result = await api.executeProjectDirectory(pending.source, {
        action: "file_operation",
        commandId: pending.commandId,
        operation: pending.operation,
      });
      if (!result || !("kind" in result) || result.kind !== "file_operation") return "unconfirmed";
      outcome = "applied";
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) return "unconfirmed";
      const refusal = workspaceFileOperationRejectionSchema.safeParse(error.body);
      if (!refusal.success) return "unconfirmed";
      outcome =
        refusal.data.code === "workspace_file_operation_rejected" &&
        refusal.data.reason === "destination_exists"
          ? pending.operation.kind === "restore"
            ? "restore_path_occupied"
            : "destination_exists"
          : "rejected";
    }
    if (useAuthStore.getState().user?.id === source.userId) {
      const change = pending.operation;
      const paths = change.kind === "move" ? [change.path, change.destination] : [change.path];
      void invalidateProjectDirectories(client, pending.source, [{ ...pending.source, paths }]);
    }
    await SecureStore.deleteItemAsync(key);
    if (useAuthStore.getState().user?.id === source.userId) {
      client.setQueryData(pendingKey(source), null);
    }
    return outcome;
  } catch (error) {
    if (error instanceof Error) return "storage_failed";
    throw error;
  } finally {
    pendingKeys.delete(key);
  }
}
