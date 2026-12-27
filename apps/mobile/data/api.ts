import { ChatRetryInputSchema } from "@multica/core/api/schemas";
import { ChatMessageSourceSchema, matchesChatMessageSource, type ChatReference } from "@multica/core/chat/document-reference";
import { copyChatAttachmentPath } from "@multica/core/chat/retry-draft";
import {
  confirmsGroup, sameChatParticipant, ChatParticipantSchema, ChatParticipantsResponseSchema, type ChatGroupInput,
} from "@multica/core/chat/group";
import type { ChatParticipant } from "@multica/core/types/chat";
import {
  ProjectExecutionScopeBindingsSchema,
  ProjectSupervisionSchema,
  confirmsSupervisionSave,
  sameScopeBindings,
  type ScopeDraft,
  scopeBindingsUpdate,
  validSupervision,
  type SupervisionDraft,
} from "@multica/core/projects/coordination";
import type { ProjectExecutionScopeBindings, ProjectSupervision } from "@multica/core/types/project";
import {
  ProjectCollaborationGraphResponseSchema,
  ProjectCollaborationEvidenceResponseSchema,
  SquadCollaborationGraphResponseSchema,
  SquadCollaborationGraphSaveResponseSchema,
} from "@multica/core/collaboration/contracts";
import type { ProjectCollaborationFilters } from "@multica/core/collaboration/filters";
import type {
  ProjectCollaborationGraphResponse,
  ProjectCollaborationEvidenceResponse,
  SquadCollaborationGraphResponse,
  UpdateSquadCollaborationGraphRequest,
} from "@multica/core/types/collaboration-graph";
import {
  confirmsDeliverySave,
  confirmsDeliveryMove,
  projectDeliverySchema,
  deliveryHistorySchema,
  deliveryRevisionSchema,
  issueWorkflowHandoffSchema,
  type DeliveryHistory,
  type DeliveryRevision,
  type SaveDelivery,
  type MoveDelivery,
  type IssueWorkflowHandoff,
  type ProjectDelivery,
} from "@multica/core/api/project-delivery";
import { IssueProgressViewSchema, ProgressActionResultSchema } from "@multica/core/api/issue-progress";
import type { ProgressFilters, ProgressScope, IssueProgressView } from "@multica/core/types/issue-progress";
import { todayDateOnly } from "@multica/core/issues/date";
import { parseVscreenSources } from "@multica/core/api/vscreen-state";
import {
  assertEnvironmentOperation,
  environmentCommandSchema,
  environmentPolicyStatusSchema,
  operationStatusSchema,
  type EnvironmentCommand,
  type EnvironmentPolicy,
  type EnvironmentOperationRequest,
} from "@multica/core/types/environment-operations";
import {
  sandboxTestCommandSchema,
  sandboxTestEnvironmentSchema,
  type SandboxTestCommand,
} from "@multica/core/types/sandbox-test-environment";
import { deviceSchema, testDeviceUpdateSchema, type TestDeviceUpdate } from "@multica/core/types/test-device";
import { managedWorktreeSchema, cacheResultSchema } from "@multica/core/types/managed-worktree";
import { cleanupPreviewSchema } from "@multica/core/types/worktree-cleanup";
import { archiveSummarySchema, archiveResultSchema } from "@multica/core/types/worktree-archives";
import {
  AgentIdentitySchema,
  WorkspaceJevConfigResponseSchema,
  MirrorNetworkSettingsSchema,
  MirrorEventsResponseSchema,
} from "@multica/core/api/workspace-settings";
import {
  JevDecisionLogListResponseSchema,
  JevDecisionLogDetailSchema,
} from "@multica/core/api/jev-decision-logs";
import type { AgentIdentity, UpdateAgentIdentityRequest } from "@multica/core/types/agent";
import type { WorkspaceJevConfigResponse, UpdateWorkspaceJevConfigRequest } from "@multica/core/types/jev";
import type {
  JevDecisionLogListResponse,
  JevDecisionLogFilters,
  JevDecisionLogDetail,
} from "@multica/core/types/jev-decision-logs";
import type {
  MirrorNetworkSettings,
  MirrorEventsResponse,
  UpdateMirrorNetworkRequest,
} from "@multica/core/types/mirror";
import {
  applicationBoardSchema,
  applicationSchema,
  applicationOperationSchema,
  applicationServiceAccessSchema,
  applicationLaunchSchema,
  applicationPlanSchema,
  applicationLogSchema,
  type ApplicationOperationRequest,
  type CreateApplicationRequest,
  type UpdateApplicationRequest,
} from "@multica/core/applications/schema";
import { applicationRevisionPageSchema, validRevisionPage } from "@multica/core/applications/revisions";
import { validatedApplicationLaunch } from "@multica/core/applications/launch";
import {
  RuntimeVoiceStatusSchema,
  VoiceTranscriptSchema,
  MAX_REMOTE_AUDIO_BYTES,
  type RuntimeVoiceStatus,
  type VoiceLanguage,
} from "@multica/core/voice/contracts";
import { confirmsMeetingSegment, meetingExportPath, MeetingExportSchema, type MeetingExport, MeetingSchema, MeetingSegmentSchema, MeetingListSchema } from "@multica/core/api/meetings";
import type {
  Meeting,
  MeetingSegment,
  AppendMeetingSegmentRequest,
  CreateMeetingRequest,
  UpdateMeetingRequest,
} from "@multica/core/types/meeting";
import {
  ChatExecutionScopeSchema,
  type ChatExecutionScope,
  type ChatSendContext,
} from "@multica/core/chat/execution-scope";
import type { Requirement } from "@multica/core/types";
import {
  DocumentContentVersionSchema,
  type DocumentContentVersion,
} from "@multica/core/api/document-content-version";
import { HumanRequestSchema, HumanRequestListSchema, HumanTextReplyResultSchema } from "@multica/core/human-requests/schema";
import type { HumanTextReplyResult } from "@multica/core/types/human-request";
import type { HumanTextTarget } from "@/lib/human-text-reply";
import { parseRetryAfter } from "@multica/core/api/retry-after";
import { matchesWorkspaceDownloadResume, workspaceDownloadOfferSchema, type WorkspaceDownloadOffer, type WorkspaceDownloadSignal } from "@multica/core/api/workspace-download";
import { WorkspaceItemContractError, workspaceItemRequestSchema, workspaceItemSchema, type WorkspaceItem, type WorkspaceItemRequest } from "@multica/core/api/workspace-item";
import {
  workspaceReviewPeerAnswerSchema,
  workspaceReviewPeerLeaseSchema,
  workspaceReviewPeerHttpRequest,
  workspaceReviewPeerRequestSchema,
  type WorkspaceReviewPeerAnswer,
  type WorkspaceReviewPeerLease,
  type WorkspaceReviewPeerRequest,
} from "@multica/core/api/workspace-review-peer";
import { z, type ZodType } from "zod";
import { taskOperationPreviewSchema, type TaskOperationPreview } from "@multica/core/types/task-operation-preview";
import { parseE2EReport, parseE2EReportSummaries } from "@multica/core/types/e2e-report";
import { AgentDesktopReadinessSchema, AgentDesktopControlInputResultSchema, AgentDesktopControlStatusSchema, parseMirrorViewerGrant, parseVscreenMirrorPlaybackStatus, parseVscreenMirrorSession, viewerControlBody } from "@multica/core/api/vscreen-mirror";
import { randomUUID } from "expo-crypto";
import type { TaskMirrorPlaybackStatus } from "./task-mirror-liveness";
import type { AgentDesktopReadiness, AgentDesktopControlInput, AgentDesktopControlStatus, DesktopInputOrder, VscreenMirrorRequest, VscreenScope, VscreenViewerSession } from "@multica/core/types/vscreen";
import {
  parsePagedReviewResponse,
  type PagedReviewResponse,
} from "@multica/core/types/local-review-pages";
import {
  projectDirectoryReviewRequest,
  type ProjectDirectoryRequest,
  type ProjectDirectorySource,
} from "@/data/project-directory";
/**
 * Mobile-owned fetch wrapper. Mirrors the surface area of
 * packages/core/api/client.ts that mobile actually uses, but lives in
 * apps/mobile/ so we control retry/timeout/error handling independently.
 *
 * Types are imported via `import type` from @multica/core/types — zero
 * runtime coupling. Zod schemas + fallbacks are imported from
 * @multica/core/api/schemas (pure data, on the mobile sharing whitelist).
 *
 * Design checklist:
 *   1. Zod parseWithFallback for endpoints with schemas (drift defense)
 *   2. onUnauthorized callback on 401 (auto sign-out, avoids retry loops)
 *   3. X-Request-ID per request + structured logger (debug + tracing)
 *   4. Bearer auth + X-Workspace-Slug — NOT cookie auth (no CSRF, no credentials)
 */
import type {
  Agent,
  AgentTask,
  Attachment,
  ChatMessage,
  ChatPendingTask,
  ChatSession,
  ChatSessionFilesResponse,
  Comment,
  CreateIssueRequest,
  CreateLabelRequest,
  CreateProjectRequest,
  CreateProjectResourceRequest,
  InboxItem,
  InboxWorkspaceUnread,
  Issue,
  IssueLabelsResponse,
  Label,
  IssueReaction,
  ListIssuesParams,
  ListIssuesResponse,
  ListLabelsResponse,
  ListProjectResourcesResponse,
  ListProjectsResponse,
  MemberWithUser,
  PinnedItem,
  PinnedItemType,
  Project,
  ProjectResource,
  Reaction,
  ReorderPinsRequest,
  RuntimeDevice,
  SearchIssuesResponse,
  SearchProjectsResponse,
  ListIssueStatusesResponse,
  SendChatMessageResponse,
  ContinueChatTaskResponse,
  HumanRequest,
  HumanRequestAnswer,
  Squad,
  NotificationPreferenceResponse,
  NotificationPreferences,
  TaskMessagePayload,
  TimelineEntry,
  UpdateIssueRequest,
  UpdateMeRequest,
  UpdateProjectRequest,
  User,
  WorkflowHandoffPreview,
  Workspace,
  WorkspaceSubscriptionSummary,
} from "@multica/core/types";
import {
  AppConfigSchema,
  MirrorICEConfigSchema,
  ChatSessionFilesResponseSchema,
  EMPTY_APP_CONFIG,
  EMPTY_REFRESH_SESSION_RESPONSE,
  EMPTY_WORKFLOW_HANDOFF_PREVIEW,
  RefreshSessionResponseSchema,
  EMPTY_LIST_ISSUE_STATUSES_RESPONSE,
  EMPTY_LIST_ISSUES_RESPONSE,
  EMPTY_TIMELINE_ENTRIES,
  IssueSchema, RequirementSchema, ChildIssuesResponseSchema,
  ListIssuesResponseSchema,
  ListIssueStatusesResponseSchema,
  TimelineEntriesSchema,
  WorkflowHandoffPreviewSchema,
  WorkspaceSubscriptionSummarySchema,
} from "@multica/core/api/schemas";
import type {
  AppConfigResponse,
  RefreshSessionResponse,
} from "@multica/core/api/schemas";
import type { ChatFilesScope } from "@/data/chat-files";
import { workspaceFileOperationsCapabilitySchema } from "@multica/core/types/workspace-file-operation";
import {
  workspaceHandoffRequestSchema,
  workspaceHandoffStatusSchema,
  workspaceHandoffMoveStatusSchema,
  type WorkspaceHandoffRequest,
  type WorkspaceHandoffStatus,
} from "@multica/core/types/workspace-handoff";
import {
  workspaceGitHandoffRequestSchema,
  workspaceGitHandoffStatusSchema,
  type WorkspaceGitHandoffRequest,
  type WorkspaceGitHandoffStatus,
} from "@multica/core/types/workspace-git-handoff";
import {
  ActiveTasksResponseSchema,
  AgentListSchema,
  AgentTaskListSchema,
  AttachmentListSchema,
  AttachmentSchema,
  ChatMessageListSchema,
  CommentSchema,
  ChatPendingTaskSchema,
  ChatSessionListSchema,
  ChatSessionSchema,
  EMPTY_ACTIVE_TASKS_RESPONSE,
  EMPTY_AGENT_LIST,
  EMPTY_AGENT_TASK_LIST,
  EMPTY_ATTACHMENT_LIST,
  EMPTY_CHAT_MESSAGE_LIST,
  EMPTY_CHAT_PENDING_TASK,
  EMPTY_COMMENT,
  EMPTY_INBOX_LIST,
  EMPTY_INBOX_UNREAD_SUMMARY,
  EMPTY_ISSUE_FALLBACK,
  EMPTY_LIST_LABELS_RESPONSE,
  EMPTY_LIST_PROJECT_RESOURCES_RESPONSE,
  EMPTY_LIST_PROJECTS_RESPONSE,
  EMPTY_MEMBER_LIST,
  EMPTY_NOTIFICATION_PREFERENCES,
  EMPTY_PIN_LIST,
  EMPTY_PROJECT,
  EMPTY_RUNTIME_LIST,
  EMPTY_SEARCH_ISSUES_RESPONSE,
  EMPTY_SEARCH_PROJECTS_RESPONSE,
  EMPTY_SQUAD_LIST,
  EMPTY_USER,
  EMPTY_WORKSPACE_LIST,
  InboxListSchema,
  InboxItemSchema,
  InboxUnreadSummarySchema,
  NotificationPreferenceResponseSchema,
  ListLabelsResponseSchema,
  ListProjectResourcesResponseSchema,
  ListProjectsResponseSchema,
  MemberListSchema,
  PinListSchema,
  PinnedItemSchema,
  ProjectSchema,
  RuntimeListSchema,
  SearchIssuesResponseSchema,
  SearchProjectsResponseSchema,
  SendChatMessageResponseSchema,
  ContinueChatTaskResponseSchema,
  SquadListSchema,
  TaskMessageListSchema,
  EMPTY_TASK_MESSAGE_LIST,
  UserSchema,
  WorkspaceListSchema,
} from "./schemas";
import { getCurrentSlug, getCurrentWorkspaceId } from "./workspace-store";
import { currentSessionEpoch, sessionEpochChanged } from "./session-epoch";
import { parseWithFallback } from "@/lib/parse-response";
import { createRequestId } from "@/lib/request-id";
import { buildCommentUpdateBody } from "./revision";
import {
  MobilePushConfigurationSchema,
  MobilePushRegistrationSchema,
  EMPTY_MOBILE_PUSH_CONFIGURATION,
  type MobilePushDevice,
} from "./mobile-push-schema";

const API_URL = process.env.EXPO_PUBLIC_API_URL;

if (!API_URL) {
  throw new Error(
    "EXPO_PUBLIC_API_URL is not set. Add it to the apps/mobile env file for " +
      "the variant you are running (see apps/mobile/README.md).",
  );
}

export interface LoginResponse {
  token: string;
  user: User;
}

/** Mobile file payload for `uploadFile`. RN doesn't have a browser `File`
 *  object; the fetch `FormData` polyfill accepts `{ uri, name, type }`
 *  directly and streams from disk. expo-image-picker / expo-document-picker
 *  return assets that map straight onto this shape. */
export interface FileAsset {
  uri: string;
  name: string;
  type: string;
}

/** Mirrors `packages/core/constants/upload.ts` locally for mobile. */
const MAX_FILE_SIZE = 100 * 1024 * 1024;

/** Hard ceiling for every HTTP request. Mobile-specific because iOS may
 *  suspend a backgrounded network task without ever resolving/rejecting
 *  the JS-side fetch promise (facebook/react-native#35384). Without this
 *  timeout, a refetch fired after returning to foreground can leave the
 *  query stuck in `isRefetching` state forever (visible as the
 *  pull-to-refresh spinner never going away). 30s is generous for any
 *  reasonable Multica payload size on cellular. */
const FETCH_TIMEOUT_MS = 30_000;
const workspaceHandoffEndpoint = "/api/local-reviews/workspace-handoffs";
const gitHandoffEndpoint = "/api/local-reviews/git-handoffs";

export type WorkspaceHandoffCommand =
  | { readonly action: "start"; readonly request: WorkspaceHandoffRequest; readonly intent?: "move" }
  | { readonly action: "status" | "cancel" | "complete"; readonly id: string };

export type GitHandoffCommand =
  | { readonly action: "start"; readonly request: WorkspaceGitHandoffRequest }
  | { readonly action: "status" | "cancel"; readonly id: string };
// Avoid logging malformed relay payloads that may contain file content.
const projectDirectoryEnvelopeSchema = z.object({
  page: z.unknown().optional(),
  branches: z.unknown().optional(),
}).nullable().catch(null);

export class ApiError extends Error {
  readonly status: number;
  readonly body?: unknown;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, body?: unknown, retryAfterMs?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ApiClientOptions {
  /** Called once when the server returns 401. The platform layer wires this
   *  to clear the token + navigate to /login so a stale token doesn't keep
   *  every subsequent request looping on 401. */
  onUnauthorized?: () => void;
}

const workspaceHeaders = (wsId: string) => ({ "X-Workspace-ID": wsId, "X-Workspace-Slug": "" });

class ApiClient {
  private async environment<T>(
    ws: string,
    runtime: string,
    input: EnvironmentCommand | SandboxTestCommand,
    schema: ZodType<T>,
    signal?: AbortSignal,
  ) {
    const path = `/api/runtimes/${encodeURIComponent(runtime)}/environments/execute`;
    const command =
      input.action.startsWith("sandbox_") || input.action.startsWith("device_")
        ? sandboxTestCommandSchema.parse(input)
        : environmentCommandSchema.parse(input);
    const value = await this.fetchValidatedWith<T | null>(
      path,
      schema,
      null,
      { method: "POST", body: JSON.stringify(command), signal, headers: workspaceHeaders(ws) },
      { redactPayload: true },
    );
    if (value == null) throw new ApiError("Invalid environment response", 0, null);
    return value;
  }

  async inventory(ws: string, runtime: string, signal: AbortSignal) {
    const rows = await this.environment(
      ws,
      runtime,
      { action: "inventory" },
      z.array(managedWorktreeSchema),
      signal,
    );
    return rows.filter((item) => item.workspaceId === ws && (!item.runtimeId || item.runtimeId === runtime));
  }

  async archives(ws: string, runtime: string, signal: AbortSignal) {
    const rows = await this.environment(
      ws,
      runtime,
      { action: "archives" },
      z.array(archiveSummarySchema),
      signal,
    );
    return rows.filter((item) => item.workspaceId === ws && (!item.runtimeId || item.runtimeId === runtime));
  }

  async previewEnvironment(
    ws: string,
    runtime: string,
    action: "cleanup" | "archive" | "clean_cache",
    signal?: AbortSignal,
  ) {
    const rows =
      action === "archive"
        ? await this.environment(
            ws,
            runtime,
            { action: "archive_preview" },
            z.array(archiveResultSchema),
            signal,
          )
        : action === "clean_cache"
          ? await this.environment(
              ws,
              runtime,
              { action: "cache_preview" },
              z.array(cacheResultSchema),
              signal,
            )
          : await this.environment(
              ws,
              runtime,
              { action: "cleanup_preview" },
              z.array(cleanupPreviewSchema),
              signal,
            );
    return rows.filter((item) => item.workspaceId === ws).map((item) => ({ ...item, runtimeId: runtime }));
  }

  async environmentOperations(ws: string, runtime: string, signal: AbortSignal) {
    const history = await this.environment(
      ws,
      runtime,
      { action: "operations" },
      z.array(operationStatusSchema),
      signal,
    );
    return history.map((entry) => assertEnvironmentOperation(entry, ws, runtime));
  }

  async environmentOperation(
    ws: string,
    runtime: string,
    action: EnvironmentOperationRequest | { status: string } | { cancel: string },
    signal?: AbortSignal,
  ) {
    const result = await this.environment(
      ws,
      runtime,
      "status" in action
        ? { action: "operation_status", operation_id: action.status }
        : "cancel" in action
          ? { action: "operation_cancel", operation_id: action.cancel }
          : { action: "operation_start", operation: action },
      operationStatusSchema,
      signal,
    );
    return assertEnvironmentOperation(
      result,
      ws,
      runtime,
      "status" in action ? action.status : "cancel" in action ? action.cancel : action.id,
      "action" in action ? action.action : undefined,
    );
  }

  async environmentPolicy(ws: string, runtime: string, signal?: AbortSignal, policy?: EnvironmentPolicy) {
    const status = await this.environment(
      ws,
      runtime,
      policy ? { action: "policy_update", policy } : { action: "policy" },
      environmentPolicyStatusSchema,
      signal,
    );
    if (status.runtime_id !== runtime || status.workspace_id !== ws)
      throw new ApiError("Invalid environment scope", 0, null);
    return status;
  }

  sandboxStatus(ws: string, runtime: string, command: SandboxTestCommand, signal?: AbortSignal) {
    return this.environment(ws, runtime, command, sandboxTestEnvironmentSchema, signal);
  }

  async testDevices(
    ws: string,
    signal?: AbortSignal,
    request?: { discover: string } | { id: string; update: TestDeviceUpdate },
  ) {
    const headers = workspaceHeaders(ws);
    const schema = z.array(deviceSchema);
    const root = "/api/test-devices/";
    const rows = request
      ? await this.fetchValidatedWith<z.infer<typeof schema> | null>(
          root +
            ("discover" in request
              ? "discover/" + encodeURIComponent(request.discover)
              : encodeURIComponent(request.id)),
          schema,
          null,
          "discover" in request
            ? { method: "POST", headers, signal }
            : {
                method: "PUT",
                headers,
                signal,
                body: JSON.stringify(testDeviceUpdateSchema.parse(request.update)),
              },
          { redactPayload: true },
        )
      : await this.fetchValidated<z.infer<typeof schema> | null>(root, schema, null, {
          headers,
          signal,
          redactPayload: true,
        });
    if (!rows) throw new ApiError("Invalid test device list", 0, null);
    return rows;
  }

  private async workspaceSetting<T>(
    ws: string,
    path: string,
    schema: ZodType,
    signal?: AbortSignal,
    update?: { method: "PATCH" | "PUT" | "DELETE"; data?: unknown },
  ) {
    const endpoint = "/api/workspaces/" + encodeURIComponent(ws) + "/" + path;
    const opts = { endpoint: endpoint.split("?")[0], signal, redactPayload: true };
    const value = update
      ? await this.fetchValidatedWith<T | null>(
          endpoint,
          schema,
          null,
          {
            method: update.method,
            body: JSON.stringify(update.data),
            headers: workspaceHeaders(ws),
          },
          opts,
        )
      : await this.fetchValidated<T | null>(endpoint, schema, null, {
          ...opts,
          headers: workspaceHeaders(ws),
        });
    if (!value) throw new ApiError("Invalid workspace response", 0, null);
    return value;
  }

  async agentIdentity(ws: string, id: string, signal?: AbortSignal, update?: UpdateAgentIdentityRequest) {
    const endpoint = `/api/agents/${encodeURIComponent(id)}/identity`;
    const headers = workspaceHeaders(ws);
    const result = update
      ? await this.fetchValidatedWith<AgentIdentity | null>(
          endpoint,
          AgentIdentitySchema,
          null,
          {
            method: "PUT",
            body: JSON.stringify(update),
            headers,
            signal,
          },
          { redactPayload: true },
        )
      : await this.fetchValidated<AgentIdentity | null>(endpoint, AgentIdentitySchema, null, {
          headers,
          signal,
          redactPayload: true,
        });
    if (!result || result.agent_id !== id) throw new ApiError("Invalid agent identity", 0, null);
    return result;
  }

  async jevConfig(ws: string, signal?: AbortSignal, update?: UpdateWorkspaceJevConfigRequest) {
    const result = await this.workspaceSetting<WorkspaceJevConfigResponse>(
      ws,
      "jev-config",
      WorkspaceJevConfigResponseSchema,
      signal,
      update && { method: "PUT", data: update },
    );
    if (result.workspace_id !== ws) throw new ApiError("Invalid Jev settings", 0, null);
    return result;
  }

  async jevDecisions(ws: string, filters: JevDecisionLogFilters, signal: AbortSignal) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== "") query.set(key, String(value));
    }
    const result = await this.workspaceSetting<JevDecisionLogListResponse>(
      ws,
      "jev-decision-logs?" + query,
      JevDecisionLogListResponseSchema,
      signal,
    );
    if (result.items.some((item) => item.workspace_id !== ws))
      throw new ApiError("Invalid decision scope", 0, null);
    return result;
  }

  async jevDecision(ws: string, id: string, signal: AbortSignal) {
    const result = await this.workspaceSetting<JevDecisionLogDetail>(
      ws,
      "jev-decision-logs/" + encodeURIComponent(id),
      JevDecisionLogDetailSchema,
      signal,
    );
    if (result.workspace_id !== ws || result.id !== id) throw new ApiError("Invalid decision", 0, null);
    return result;
  }

  mirrorNetwork(ws: string, signal?: AbortSignal, update?: UpdateMirrorNetworkRequest) {
    return this.workspaceSetting<MirrorNetworkSettings>(
      ws,
      "mirror/network",
      MirrorNetworkSettingsSchema,
      signal,
      update && { method: "PATCH", data: update },
    );
  }

  mirrorEvents(ws: string, signal?: AbortSignal, clear = false) {
    return this.workspaceSetting<MirrorEventsResponse>(
      ws,
      clear ? "mirror/events" : "mirror/events?limit=500",
      MirrorEventsResponseSchema,
      signal,
      clear ? { method: "DELETE" } : undefined,
    );
  }

  private async applicationRequest<T>(
    ws: string,
    path: string,
    schema: ZodType<T>,
    options: { method?: "POST" | "PATCH"; data?: unknown; signal?: AbortSignal } = {},
  ) {
    const endpoint = "/api/applications" + path;
    const headers = workspaceHeaders(ws);
    const result = options.method
      ? await this.fetchValidatedWith<T | null>(
          endpoint,
          schema,
          null,
          {
            method: options.method,
            body: JSON.stringify(options.data),
            headers,
            signal: options.signal,
          },
          { redactPayload: true },
        )
      : await this.fetchValidated<T | null>(endpoint, schema, null, {
          signal: options.signal,
          headers,
          redactPayload: true,
        });
    if (result == null) throw new ApiError("Invalid application response", 0, null);
    return result;
  }

  async applicationBoard(ws: string, signal: AbortSignal) {
    const board = await this.applicationRequest(ws, "/board", applicationBoardSchema, { signal });
    if (
      board.applications.some((a) => a.workspace_id !== ws) ||
      board.instances.some((i) => i.workspace_id !== ws) ||
      board.operations.some((o) => o.workspace_id !== ws)
    )
      throw new ApiError("Application scope mismatch", 0, null);
    return board;
  }

  async applicationPlan(ws: string, id: string, signal: AbortSignal) {
    const plan = await this.applicationRequest(ws, `/${encodeURIComponent(id)}/plan`, applicationPlanSchema, {
      signal,
    });
    if (plan.root_id !== id) throw new ApiError("Application plan mismatch", 0, null);
    return plan;
  }

  async getApplicationOperation(ws: string, application: string, id: string, signal?: AbortSignal) {
    const result = await this.applicationRequest(
      ws,
      "/" + encodeURIComponent(application) + "/operations/" + encodeURIComponent(id),
      applicationOperationSchema,
      { signal },
    );
    if (result.workspace_id !== ws || result.application_id !== application || result.id !== id) {
      throw new ApiError("Mismatched operation receipt", 0, null);
    }
    return result;
  }

  async applicationOperation(
    ws: string,
    id: string,
    operation: ApplicationOperationRequest | { cancel: string },
  ) {
    const path =
      `/${encodeURIComponent(id)}/operations` +
      ("cancel" in operation ? `/${encodeURIComponent(operation.cancel)}/cancel` : "");
    const result = await this.applicationRequest(ws, path, applicationOperationSchema, {
      method: "POST",
      data: "cancel" in operation ? undefined : operation,
    });
    if (
      result.workspace_id !== ws ||
      result.application_id !== id ||
      ("cancel" in operation ? result.id !== operation.cancel : result.action !== operation.action ||
        result.snapshot.root_runtime_id !== operation.runtime_id || result.snapshot.root_revision !== operation.revision)
    ) {
      throw new ApiError("Invalid application receipt", 0, null);
    }
    return result;
  }

  async applicationLaunch(ws: string, id: string, endpoint: string) {
    const receipt = await this.applicationRequest(
      ws,
      `/${encodeURIComponent(id)}/endpoints/${encodeURIComponent(endpoint)}/launch`,
      applicationLaunchSchema,
      { method: "POST" },
    );
    return validatedApplicationLaunch(receipt.url, endpoint);
  }

  applicationAccess(ws: string, id: string, endpoint: string) {
    return this.applicationRequest(
      ws,
      `/${encodeURIComponent(id)}/endpoints/${encodeURIComponent(endpoint)}/service-access`,
      applicationServiceAccessSchema,
      { method: "POST" },
    );
  }

  applicationLogs(ws: string, id: string, instance: string, cursor: string, signal: AbortSignal) {
    return this.applicationRequest(
      ws,
      `/${encodeURIComponent(id)}/instances/${encodeURIComponent(instance)}/logs?cursor=${encodeURIComponent(cursor)}&limit=65536`,
      applicationLogSchema,
      { signal },
    );
  }

  async saveApplication(
    ws: string,
    request:
      | { kind: "create"; input: CreateApplicationRequest }
      | { kind: "update"; id: string; input: UpdateApplicationRequest }
      | { kind: "restore"; id: string; input: { revision: number; target_revision: number } },
  ) {
    const path =
      request.kind === "create"
        ? "/"
        : "/" + encodeURIComponent(request.id) + (request.kind === "restore" ? "/restore" : "");
    const result = await this.applicationRequest(ws, path, applicationSchema, {
      method: request.kind === "update" ? "PATCH" : "POST",
      data: request.input,
    });
    if (
      result.workspace_id !== ws ||
      (request.kind === "create"
        ? result.project_id !== request.input.project_id
        : result.id !== request.id || result.revision !== request.input.revision + 1)
    ) {
      throw new ApiError("Invalid application revision", 0, null);
    }
    return result;
  }

  async applicationHistory(ws: string, id: string, before: number | undefined, signal: AbortSignal) {
    const page = await this.applicationRequest(
      ws,
      `/${encodeURIComponent(id)}/revisions` + (before ? "?before_revision=" + before : ""),
      applicationRevisionPageSchema,
      { signal },
    );
    if (!validRevisionPage(page, { workspaceId: ws, applicationId: id }, before))
      throw new ApiError("Invalid application history", 0, null);
    return page;
  }

  deleteApplication(ws: string, id: string, revision: number) {
    return this.fetch<void>(`/api/applications/${encodeURIComponent(id)}?revision=${revision}`, {
      method: "DELETE",
      headers: workspaceHeaders(ws),
    });
  }

  async getRuntimeVoiceStatus(wsId: string, runtimeId: string, signal: AbortSignal) {
    return this.fetchValidated<RuntimeVoiceStatus>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/voice/status`,
      RuntimeVoiceStatusSchema,
      { phase: "unknown" },
      { headers: workspaceHeaders(wsId), signal },
    );
  }

  async transcribeVoice(
    target: {
      workspaceId: string;
      runtimeId: string;
      agentId?: string;
      followAgent: boolean;
      language: VoiceLanguage;
    },
    audio: string,
    signal: AbortSignal,
  ) {
    if (!audio || audio.length > Math.ceil(MAX_REMOTE_AUDIO_BYTES / 3) * 4 || signal.aborted) {
      throw new ApiError("invalid_audio", 0, null);
    }
    const query = new URLSearchParams();
    if (target.agentId) query.set("agent_id", target.agentId);
    if (target.followAgent) query.set("follow_agent", "true");
    const suffix = query.toString();
    const result = await this.fetchValidatedWith<{ text: string } | null>(
      `/api/runtimes/${encodeURIComponent(target.runtimeId)}/voice/transcribe${suffix ? "?" + suffix : ""}`,
      VoiceTranscriptSchema,
      null,
      {
        method: "POST",
        headers: workspaceHeaders(target.workspaceId),
        signal,
        body: JSON.stringify({
          mime_type: "audio/mp4",
          audio_base64: audio,
          ...(target.language === "auto" ? {} : { language: target.language }),
        }),
      },
      { redactPayload: true },
    );
    if (!result) throw new ApiError("invalid_voice_transcript", 0, null);
    return result.text;
  }

  async listMeetings(
    wsId: string,
    filters: { search?: string; archived?: boolean; projectId?: string; agentId?: string },
    signal: AbortSignal,
  ) {
    const query = new URLSearchParams();
    if (filters.search) query.set("q", filters.search);
    if (filters.archived) query.set("include_archived", "true");
    if (filters.projectId) query.set("project_id", filters.projectId);
    if (filters.agentId) query.set("agent_id", filters.agentId);
    const items = await this.fetchValidated<Meeting[] | null>(
      `/api/meetings?${query}`,
      MeetingListSchema,
      null,
      { signal, headers: workspaceHeaders(wsId), redactPayload: true },
    );
    if (!items) throw new ApiError("Invalid meetings", 0, null);
    return items.filter((item) => item.workspace_id === wsId);
  }

  async getMeeting(wsId: string, id: string, signal: AbortSignal) {
    const item = await this.fetchValidated<Meeting | null>(
      `/api/meetings/${encodeURIComponent(id)}`,
      MeetingSchema,
      null,
      { signal, headers: workspaceHeaders(wsId), redactPayload: true },
    );
    if (item?.id !== id || item.workspace_id !== wsId) throw new ApiError("Invalid meeting", 0, null);
    return item;
  }

  async mutateMeeting(
    wsId: string,
    action:
      | { kind: "create"; data: CreateMeetingRequest }
      | { kind: "update"; id: string; data: UpdateMeetingRequest }
      | { kind: "archive"; id: string; data: { archived: boolean } }
      | { kind: "finish" | "cancel"; id: string },
    signal?: AbortSignal,
  ) {
    const id = action.kind === "create" ? undefined : action.id;
    const suffix = action.kind === "create" || action.kind === "update" ? "" : "/" + action.kind;
    const meeting = await this.fetchValidatedWith<Meeting | null>(
      `/api/meetings${id ? "/" + encodeURIComponent(id) : ""}${suffix}`,
      MeetingSchema,
      null,
      {
        method: action.kind === "update" ? "PATCH" : "POST",
        headers: workspaceHeaders(wsId),
        body: "data" in action ? JSON.stringify(action.data) : undefined,
        signal,
      },
      { redactPayload: true },
    );
    if (
      !meeting ||
      (id && meeting.id !== id) ||
      meeting.workspace_id !== wsId ||
      (action.kind === "create" &&
        (meeting.status !== "recording" ||
          (action.data.project_id && meeting.project_id !== action.data.project_id) ||
          (action.data.runtime_id && meeting.runtime_id !== action.data.runtime_id) ||
          (action.data.source_chat_session_id &&
            meeting.source_chat_session_id !== action.data.source_chat_session_id))) ||
      (action.kind === "finish" && meeting.status !== "ready") ||
      (action.kind === "cancel" && !["cancelled", "ready"].includes(meeting.status)) ||
      (action.kind === "archive" && !!meeting.archived_at !== action.data.archived)
    )
      throw new ApiError("Invalid meeting", 0, null);
    return meeting;
  }

  async appendMeetingSegment(
    wsId: string,
    id: string,
    data: AppendMeetingSegmentRequest,
    signal: AbortSignal,
  ) {
    const segment = await this.fetchValidatedWith<MeetingSegment | null>(
      `/api/meetings/${encodeURIComponent(id)}/segments`,
      MeetingSegmentSchema,
      null,
      { method: "POST", headers: workspaceHeaders(wsId), signal, body: JSON.stringify(data) },
      { redactPayload: true },
    );
    if (!confirmsMeetingSegment(segment, data)) throw new ApiError("Invalid segment", 0, null);
    return segment;
  }

  async deleteMeeting(wsId: string, id: string) {
    await this.fetch<void>(`/api/meetings/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: workspaceHeaders(wsId),
    });
  }

  async exportMeetingForDelivery(meeting: Meeting) {
    const result = await this.fetchValidated<MeetingExport | null>(
      meetingExportPath(meeting),
      MeetingExportSchema,
      null,
      { headers: workspaceHeaders(meeting.workspace_id), endpoint: "meeting export", redactPayload: true },
    );
    if (!result) throw new ApiError("meeting_export_unavailable", 0, null);
    return result;
  }

  async meetingFile(wsId: string, id: string, signal?: AbortSignal) {
    const raw = await this.fetch<unknown>(`/api/meetings/${encodeURIComponent(id)}/file`, {
      signal,
      headers: workspaceHeaders(wsId),
      responseType: "text",
    });
    if (typeof raw !== "string" || !raw.trim()) throw new ApiError("Invalid meeting file", 0, null);
    return raw;
  }

  async chatExecutionScope(wsId: string, agentId: string, signal: AbortSignal) {
    const scope = await this.fetchValidated<ChatExecutionScope | null>(
      `/api/agents/${encodeURIComponent(agentId)}/chat-execution-scope`,
      ChatExecutionScopeSchema,
      null,
      { signal, headers: workspaceHeaders(wsId) },
    );
    if (!scope) throw new ApiError("Invalid chat scope", 0, null);
    return scope;
  }

  async setBrowsingProject(wsId: string, sessionId: string, projectId: string | null) {
    const session = await this.fetchValidatedWith<ChatSession | null>(
      `/api/chat/sessions/${encodeURIComponent(sessionId)}`,
      ChatSessionSchema,
      null,
      {
        method: "PATCH",
        headers: workspaceHeaders(wsId),
        body: JSON.stringify({ selected_project_id: projectId }),
      },
    );
    if (session?.id !== sessionId || session.workspace_id !== wsId)
      throw new ApiError("Invalid session", 0, null);
    return session;
  }

  async requirement(ws: string, id: string, signal: AbortSignal) {
    const result = await this.fetchValidated<Requirement | null>(
      `/api/issues/${encodeURIComponent(id)}/requirement`,
      RequirementSchema,
      null,
      { headers: workspaceHeaders(ws), signal, endpoint: "requirement", redactPayload: true },
    );
    if (!result || result.issue_id !== id) throw new ApiError("Invalid requirement", 0, null);
    return result;
  }

  async requirementChildren(ws: string, id: string, signal: AbortSignal) {
    const result = await this.fetchValidated<{ issues: Issue[] } | null>(
      `/api/issues/${encodeURIComponent(id)}/children`,
      ChildIssuesResponseSchema,
      null,
      { headers: workspaceHeaders(ws), signal, endpoint: "requirementChildren", redactPayload: true },
    );
    if (!result || result.issues.some((row) => row.workspace_id !== ws || row.parent_issue_id !== id)) {
      throw new ApiError("Invalid child issues", 0, null);
    }
    return result.issues;
  }

  async issueContentVersion(ws: string, issue: string, revision: number, signal: AbortSignal) {
    const result = await this.fetchValidated<DocumentContentVersion | null>(
      `/api/issues/${encodeURIComponent(issue)}/content-versions/${revision}`,
      DocumentContentVersionSchema,
      null,
      { headers: workspaceHeaders(ws), signal, endpoint: "issueContentVersion", redactPayload: true },
    );
    if (
      !result ||
      result.owner_type !== "issue" ||
      result.owner_id !== issue ||
      result.revision !== revision ||
      result.content == null
    ) {
      throw new ApiError("Invalid review version", 0, null);
    }
    return result;
  }

  async listHumanRequests(target: HumanTextTarget, signal?: AbortSignal): Promise<HumanRequest[]> {
    const { workspaceId, channel, scopeId } = target;
    const field = channel === "chat" ? "chat_session_id" : "issue_id";
    const requests = await this.fetchValidated<HumanRequest[] | null>(
      "/api/human-requests/?" + field + "=" + encodeURIComponent(scopeId),
      HumanRequestListSchema,
      null,
      { headers: workspaceHeaders(workspaceId), signal, redactPayload: true },
    );
    if (!requests || requests.some((row) => row.workspace_id !== workspaceId || row[field] !== scopeId)) {
      throw new ApiError("Unconfirmed request list", 0, null);
    }
    return requests;
  }

  async replyHumanRequest(target: HumanTextTarget, id: string, revision: number, text: string) {
    const { workspaceId, channel, scopeId } = target;
    const result = await this.fetchValidatedWith<HumanTextReplyResult | null>(
      "/api/human-requests/" + encodeURIComponent(id) + "/reply",
      HumanTextReplyResultSchema,
      null,
      {
        method: "POST",
        headers: workspaceHeaders(workspaceId),
        body: JSON.stringify({ revision, text, channel, scope_id: scopeId }),
      },
      { redactPayload: true },
    );
    const request = result?.request;
    if (
      !request ||
      request.id !== id ||
      request.workspace_id !== workspaceId ||
      request[channel === "chat" ? "chat_session_id" : "issue_id"] !== scopeId ||
      request.status !== "answered" ||
      request.revision !== revision ||
      request.response?.revision !== revision ||
      !result.task_id ||
      request.response_task_id !== result.task_id ||
      result.reply?.channel !== channel ||
      result.reply.text !== text ||
      !result.reply.reply_id
    ) {
      throw new ApiError("Unconfirmed text reply", 0, null);
    }
    return request;
  }

  async getHumanRequest(
    id: string,
    opts?: { signal?: AbortSignal; workspaceId?: string },
  ): Promise<HumanRequest> {
    const request = await this.fetchValidated<HumanRequest | null>(
      `/api/human-requests/${encodeURIComponent(id)}`,
      HumanRequestSchema,
      null,
      {
        signal: opts?.signal,
        headers: opts?.workspaceId ? workspaceHeaders(opts.workspaceId) : undefined,
        redactPayload: true,
      },
    );
    if (!request || request.id !== id || (opts?.workspaceId && request.workspace_id !== opts.workspaceId))
      throw new Error("Could not read the request");
    return request;
  }

  async respondHumanRequest(
    id: string,
    answer: HumanRequestAnswer,
    workspaceId?: string,
  ): Promise<HumanRequest> {
    const request = await this.fetchValidatedWith<HumanRequest | null>(
      `/api/human-requests/${encodeURIComponent(id)}/respond`,
      HumanRequestSchema,
      null,
      {
        method: "POST",
        headers: workspaceId ? workspaceHeaders(workspaceId) : undefined,
        body: JSON.stringify(answer),
      },
      { redactPayload: true },
    );
    if (
      !request ||
      request.id !== id ||
      (workspaceId && request.workspace_id !== workspaceId) ||
      request.status !== (answer.decision === "reject" ? "declined" : "answered")
    ) {
      throw new Error("Human request response was not confirmed");
    }
    return request;
  }

  private token: string | null = null;
  private options: ApiClientOptions = {};

  setToken(token: string | null) {
    this.token = token;
  }

  /** The bearer token in use, or null when signed out. Session renewal reads
   *  it to confirm the session it started from is still the live one, and the
   *  WS client reads it so a reconnect uses the current credential. */
  getToken(): string | null {
    return this.token;
  }

  private handleUnauthorized(credentialUsed: string | null, sessionEpoch: number): void {
    if (this.token !== credentialUsed || sessionEpochChanged(sessionEpoch)) return;
    this.options.onUnauthorized?.();
  }

  setOptions(options: ApiClientOptions) {
    this.options = { ...this.options, ...options };
  }

  private async fetch<T>(
    path: string,
    { passiveAuth, responseType, ...init }: RequestInit & { signal?: AbortSignal; passiveAuth?: boolean; responseType?: "text" | "bytes" } = {},
  ): Promise<T> {
    const safePath = path.split("?")[0] ?? path;
    const privateCall = /\/(?:voice|meetings|applications|environments|identity|mirror|jev-config|jev-decision-logs|test-devices|supervision|execution-scope-bindings|collaboration-graph|collaboration-evidence|attachments|progress|attention|delivery|workflow-handoff|human-requests|requirement|content-versions)(?:\/|$)/.test(safePath);
    const loggedPath = privateCall ? safePath : path;
    const timeoutMs = safePath.endsWith("/environments/execute") ? 55_000 : FETCH_TIMEOUT_MS;
    const rid = createRequestId();
    const start = Date.now();
    const method = init.method ?? "GET";
    const credentialUsed = this.token;
    const sessionEpoch = currentSessionEpoch();

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Client-Platform": "mobile",
      "X-Client-OS": "ios",
      "X-Client-Version": "0.1.0",
      "X-Request-ID": rid,
      ...((init.headers as Record<string, string>) ?? {}),
    };
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    // Backend middleware (server/internal/middleware/workspace.go) resolves
    // slug → ws UUID and gates membership. Mirrors packages/core/api/client.ts.
    const slug = getCurrentSlug();
    if (slug && headers["X-Workspace-Slug"] === undefined) {
      headers["X-Workspace-Slug"] = slug;
      // The server counts a request against a workspace's rate limit by its
      // id; the slug still decides which workspace the request acts on.
      const wsId = getCurrentWorkspaceId();
      if (wsId) headers["X-Workspace-ID"] = wsId;
    }

    // Timeout + caller-signal forwarding.
    //
    // Hermes does NOT support AbortSignal.timeout() or AbortSignal.any() —
    // see facebook/react-native#42042 and livekit#4014. So we manually
    // compose a single controller that aborts on:
    //   (a) caller-side signal (TQ cancelling a stale/inactive query, etc),
    //   (b) 30s timeout (defends against iOS suspending the network task
    //       silently during background — fetch() then never resolves;
    //       facebook/react-native#35384). Without this, a refetch
    //       triggered by WS reconnect can leave the FlatList pull-to-refresh
    //       spinner stuck on the screen indefinitely.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const callerSignal = init.signal;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener("abort", onCallerAbort);
    }

    console.log(`[api] → ${method} ${loggedPath}`, { rid });

    try {
      const res = await fetch(`${API_URL}${path}`, {
        ...init,
        signal: controller.signal,
        headers,
      });

      const duration = Date.now() - start;
      if (!res.ok) {
        // 401 sign-out hook: invoke once, let the platform layer (auth-store)
        // clear the token + navigate. Subsequent requests in flight will also
        // 401 and re-enter here, so the callback must be idempotent.
        if (res.status === 401 && !passiveAuth) this.handleUnauthorized(credentialUsed, sessionEpoch);

        let body: unknown;
        try {
          body = await res.json();
        } catch (err) {
          if (controller.signal.aborted) throw err;
          body = undefined;
        }
        const message =
          (body && typeof body === "object" && "message" in body
            ? String((body as { message: unknown }).message)
            : null) ?? `${res.status} ${res.statusText}`;

        const level = res.status === 404 ? "warn" : "error";
        console[level](`[api] ← ${res.status} ${loggedPath}`, {
          rid,
          duration: `${duration}ms`,
          error: privateCall ? "Request failed" : message,
        });

        throw new ApiError(message, res.status, body, parseRetryAfter(res.headers.get("Retry-After")));
      }

      console.log(`[api] ← ${res.status} ${loggedPath}`, {
        rid,
        duration: `${duration}ms`,
      });

      if (res.status === 204) return undefined as T;
      // Expo fetch resolves on headers. Keep cancellation wired through the body.
      if (responseType === "bytes") {
        const length = Number(res.headers.get("Content-Length"));
        if (length > MAX_FILE_SIZE) throw new ApiError("Attachment too large", 0, null);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > MAX_FILE_SIZE) throw new ApiError("Attachment too large", 0, null);
        return bytes as T;
      }
      if (responseType === "text") return (await res.text()) as T;
      return (await res.json()) as T;
    } catch (err) {
      // Re-throw with a clearer message if this was our own timeout abort.
      if (controller.signal.aborted && !callerSignal?.aborted) {
        const duration = Date.now() - start;
        console.warn(`[api] ← TIMEOUT ${loggedPath}`, {
          rid,
          duration: `${duration}ms`,
        });
        throw new ApiError(
          `Request timed out after ${timeoutMs}ms`,
          0,
          undefined,
        );
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * Read-side helper: GET + zod parse + fallback in one call. Collapses
   * the boilerplate that every list/detail endpoint repeats:
   *
   *   const raw = await this.fetch<unknown>(path, { signal: opts?.signal });
   *   return parseWithFallback(raw, Schema, FALLBACK, { endpoint: "name" });
   *
   * Always uses GET (no method arg) — write endpoints that need parsing
   * still go through `this.fetch` + `parseWithFallback` directly because
   * they carry a body and care about method semantics. Use
   * `fetchValidatedWith` for those (PATCH / PUT / POST).
   *
   * The `endpoint` label defaults to the request path — override only when
   * the path has dynamic segments and you want stable telemetry labels.
   */
  private async fetchValidated<T>(
    path: string,
    schema: ZodType,
    fallback: T,
    opts?: { signal?: AbortSignal; endpoint?: string; headers?: Record<string, string>; redactPayload?: boolean; passiveAuth?: boolean },
  ): Promise<T> {
    const raw = await this.fetch<unknown>(path, { signal: opts?.signal, headers: opts?.headers, passiveAuth: opts?.passiveAuth });
    return parseWithFallback(raw, schema, fallback, {
      endpoint: opts?.endpoint ?? path,
      redactPayload: opts?.redactPayload,
    });
  }

  /** Same as fetchValidated but supports any HTTP method + body. Used by
   *  PATCH/PUT/POST endpoints whose response we still want to validate
   *  (e.g. updateMe returns User, updateNotificationPreferences returns
   *  NotificationPreferenceResponse). */
  private async fetchValidatedWith<T>(
    path: string,
    schema: ZodType,
    fallback: T,
    init: RequestInit,
    opts?: { signal?: AbortSignal; endpoint?: string; redactPayload?: boolean; passiveAuth?: boolean },
  ): Promise<T> {
    // `opts.signal` wins if both are passed, but absent opts.signal does
    // NOT clear init.signal — important because forgetting `?? init.signal`
    // would silently strip a caller's abort signal when they used the
    // RequestInit shape but no opts.
    const raw = await this.fetch<unknown>(path, {
      ...init,
      signal: opts?.signal ?? init.signal ?? undefined,
      passiveAuth: opts?.passiveAuth,
    });
    return parseWithFallback(raw, schema, fallback, {
      endpoint: opts?.endpoint ?? `${init.method ?? "GET"} ${path}`,
      redactPayload: opts?.redactPayload,
    });
  }

  // --- Auth ---
  getMobilePushConfiguration(opts?: { signal?: AbortSignal }) {
    return this.fetchValidated(
      "/api/mobile-push/config", MobilePushConfigurationSchema,
      EMPTY_MOBILE_PUSH_CONFIGURATION, opts,
    );
  }

  async registerMobilePushDevice(device: MobilePushDevice, signal?: AbortSignal) {
    const result = await this.fetchValidatedWith(
      "/api/mobile-push/devices", MobilePushRegistrationSchema,
      { registered: false },
      { method: "PUT", body: JSON.stringify(device), signal },
    );
    if (!result.registered) throw new ApiError("Push registration failed", 0);
  }

  async deleteMobilePushDevice(device: MobilePushDevice) {
    await this.fetch<void>("/api/mobile-push/devices", {
      method: "DELETE", body: JSON.stringify(device),
    });
  }

  async sendCode(email: string): Promise<void> {
    await this.fetch<void>("/auth/send-code", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
  }

  async verifyCode(email: string, code: string): Promise<LoginResponse> {
    return this.fetch<LoginResponse>("/auth/verify-code", {
      method: "POST",
      body: JSON.stringify({ email, code }),
    });
  }

  /**
   * Ask the server to extend this session if it has entered its renewal
   * window (MUL-7436). The server owns that decision — the app never reads
   * `exp`, so a device with a skewed clock behaves exactly like one without.
   */
  async refreshSession(): Promise<RefreshSessionResponse> {
    return this.fetchValidatedWith(
      "/api/auth/refresh",
      RefreshSessionResponseSchema,
      EMPTY_REFRESH_SESSION_RESPONSE,
      { method: "POST" },
      { endpoint: "refreshSession" },
    );
  }

  async getMe(opts?: { signal?: AbortSignal }): Promise<User> {
    return this.fetchValidated(
      "/api/me",
      UserSchema,
      EMPTY_USER,
      { ...opts, endpoint: "getMe" },
    );
  }

  async getConfig(opts?: { signal?: AbortSignal }): Promise<AppConfigResponse> {
    return this.fetchValidated<AppConfigResponse>(
      "/api/config",
      AppConfigSchema,
      EMPTY_APP_CONFIG,
      { ...opts, endpoint: "getConfig" },
    );
  }

  getProjectFileCapabilities(signal: AbortSignal) {
    return this.fetchValidated<z.infer<typeof workspaceFileOperationsCapabilitySchema>>(
      "/api/config", workspaceFileOperationsCapabilitySchema, {}, { signal },
    );
  }

  async getWorkspaceSubscriptionSummary(opts?: {
    signal?: AbortSignal;
  }): Promise<WorkspaceSubscriptionSummary | null> {
    return this.fetchValidated<WorkspaceSubscriptionSummary | null>(
      "/api/cloud-subscriptions/summary",
      WorkspaceSubscriptionSummarySchema,
      null,
      { ...opts, endpoint: "getWorkspaceSubscriptionSummary" },
    );
  }

  // PATCH /api/me — name, avatar_url, language. Server returns the updated
  // user; we parse so a partial drift doesn't bleed into the auth store.
  async updateMe(data: UpdateMeRequest): Promise<User> {
    return this.fetchValidatedWith(
      "/api/me",
      UserSchema,
      EMPTY_USER,
      { method: "PATCH", body: JSON.stringify(data) },
      { endpoint: "updateMe" },
    );
  }

  // --- Notification preferences ---
  async getNotificationPreferences(
    opts?: { signal?: AbortSignal },
  ): Promise<NotificationPreferenceResponse> {
    return this.fetchValidated(
      "/api/notification-preferences",
      NotificationPreferenceResponseSchema,
      EMPTY_NOTIFICATION_PREFERENCES,
      { ...opts, endpoint: "getNotificationPreferences" },
    );
  }

  async updateNotificationPreferences(
    preferences: NotificationPreferences,
    workspaceSlug?: string,
  ): Promise<NotificationPreferenceResponse> {
    return this.fetchValidatedWith(
      "/api/notification-preferences",
      NotificationPreferenceResponseSchema,
      EMPTY_NOTIFICATION_PREFERENCES,
      {
        method: "PATCH",
        headers: workspaceSlug
          ? { "X-Workspace-Slug": workspaceSlug }
          : undefined,
        body: JSON.stringify({ preferences }),
      },
      { endpoint: "updateNotificationPreferences" },
    );
  }

  // --- Workspaces ---
  async listWorkspaces(opts?: {
    signal?: AbortSignal;
  }): Promise<Workspace[]> {
    const raw = await this.fetch<unknown>("/api/workspaces", {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, WorkspaceListSchema, EMPTY_WORKSPACE_LIST, {
      endpoint: "listWorkspaces",
    });
  }

  // --- Inbox ---
  async listInbox(opts?: { signal?: AbortSignal }): Promise<InboxItem[]> {
    const raw = await this.fetch<unknown>("/api/inbox", {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, InboxListSchema, EMPTY_INBOX_LIST, {
      endpoint: "listInbox",
    });
  }

  /**
   * Cross-workspace unread inbox counts, one entry per workspace with unread
   * items. Backs the inbox tab badge — see lib/unread-counts.ts for why the
   * badge reads this instead of counting `listInbox()` locally.
   */
  async getInboxUnreadSummary(opts?: {
    signal?: AbortSignal;
  }): Promise<InboxWorkspaceUnread[]> {
    const raw = await this.fetch<unknown>("/api/inbox/unread-summary", {
      signal: opts?.signal,
    });
    return parseWithFallback(
      raw,
      InboxUnreadSummarySchema,
      EMPTY_INBOX_UNREAD_SUMMARY,
      { endpoint: "getInboxUnreadSummary" },
    );
  }

  async markInboxRead(id: string, workspaceSlug?: string): Promise<InboxItem> {
    const item = await this.fetchValidatedWith<InboxItem | null>(
      `/api/inbox/${id}/read`, InboxItemSchema, null,
      { method: "POST", ...(workspaceSlug ? { headers: { "X-Workspace-Slug": workspaceSlug } } : {}) },
    );
    if (!item) throw new ApiError("Inbox read response invalid", 0);
    return item;
  }

  // Archive endpoints — write surface. Match web's surface in
  // packages/core/api/client.ts:981-1003. No parseWithFallback (mirrors
  // markInboxRead above and the project write endpoints): a malformed
  // archive response should surface naturally so the optimistic patch
  // rolls back.
  async archiveInbox(id: string): Promise<InboxItem> {
    return this.fetch<InboxItem>(`/api/inbox/${id}/archive`, { method: "POST" });
  }

  async markAllInboxRead(): Promise<{ count: number }> {
    return this.fetch<{ count: number }>("/api/inbox/mark-all-read", {
      method: "POST",
    });
  }

  async archiveAllInbox(): Promise<{ count: number }> {
    return this.fetch<{ count: number }>("/api/inbox/archive-all", {
      method: "POST",
    });
  }

  async archiveAllReadInbox(): Promise<{ count: number }> {
    return this.fetch<{ count: number }>("/api/inbox/archive-all-read", {
      method: "POST",
    });
  }

  async archiveCompletedInbox(): Promise<{ count: number }> {
    return this.fetch<{ count: number }>("/api/inbox/archive-completed", {
      method: "POST",
    });
  }

  // --- Members & Agents (for actor name/avatar lookup) ---
  async listMembers(
    workspaceId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<MemberWithUser[]> {
    const raw = await this.fetch<unknown>(
      `/api/workspaces/${workspaceId}/members`,
      {
        signal: opts?.signal,
        // Without it the server leaves guests out of the list, and useIsGuest
        // could not recognize a guest. Mirrors protocol.AppCapabilityWorkspaceGuestsV1.
        headers: { "X-Client-Capabilities": "workspace-guests-v1" },
      },
    );
    return parseWithFallback(raw, MemberListSchema, EMPTY_MEMBER_LIST, {
      endpoint: "listMembers",
    });
  }

  async listAgents(opts?: { signal?: AbortSignal; includeArchived?: boolean }): Promise<Agent[]> {
    const path = opts?.includeArchived ? "/api/agents?include_archived=true" : "/api/agents";
    const raw = await this.fetch<unknown>(path, {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, AgentListSchema, EMPTY_AGENT_LIST, {
      endpoint: "listAgents",
    });
  }

  // Workspace runtimes — feeds the presence dot's availability dimension
  // (runtime.status + last_seen_at). Backend route registered in
  // server/cmd/server/router.go:514 (GET /api/runtimes).
  async listRuntimes(opts?: { signal?: AbortSignal }): Promise<RuntimeDevice[]> {
    const raw = await this.fetch<unknown>("/api/runtimes", {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, RuntimeListSchema, EMPTY_RUNTIME_LIST, {
      endpoint: "listRuntimes",
    });
  }

  // Workspace-wide active agent tasks + each agent's most recent terminal —
  // feeds the workload dimension of presence (currently unused in the mobile
  // dot; reserved for the P1 long-press peek sheet). Listed here now so the
  // realtime invalidation path can be wired in one PR. Backend route at
  // server/cmd/server/router.go:539 (GET /api/agent-task-snapshot).
  async listAgentTaskSnapshot(
    opts?: { signal?: AbortSignal },
  ): Promise<AgentTask[]> {
    const raw = await this.fetch<unknown>("/api/agent-task-snapshot", {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, AgentTaskListSchema, EMPTY_AGENT_TASK_LIST, {
      endpoint: "listAgentTaskSnapshot",
    });
  }

  async listSquads(opts?: { signal?: AbortSignal }): Promise<Squad[]> {
    const raw = await this.fetch<unknown>("/api/squads", {
      signal: opts?.signal,
    });
    return parseWithFallback(raw, SquadListSchema, EMPTY_SQUAD_LIST, {
      endpoint: "listSquads",
    });
  }

  // --- Issues ---
  async listIssues(
    params: ListIssuesParams = {},
    opts?: { signal?: AbortSignal },
  ): Promise<ListIssuesResponse> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v == null) continue;
      if (Array.isArray(v)) {
        // Backend parses comma-separated lists (server/internal/handler/issue.go
        // uses strings.Split on a single query value). Match web's serialization
        // in packages/core/api/client.ts:407 — repeated keys would silently
        // collapse to the first value only.
        if (v.length > 0) search.set(k, v.map(String).join(","));
      } else {
        search.set(k, String(v));
      }
    }
    const qs = search.toString();
    const raw = await this.fetch<unknown>(
      `/api/issues${qs ? `?${qs}` : ""}`,
      { signal: opts?.signal },
    );
    if (params?.created_by_user_id && (!raw || typeof raw !== "object" || !("created_by_user_id" in raw) || raw.created_by_user_id !== params.created_by_user_id)) {
      return this.listIssues({ ...params, created_by_user_id: undefined, creator_id: params.creator_id ?? params.created_by_user_id }, opts);
    }
    return parseWithFallback(raw, ListIssuesResponseSchema, EMPTY_LIST_ISSUES_RESPONSE, {
      endpoint: "GET /api/issues",
    });
  }

  /** Workspace-wide issue search. Backend `GET /api/issues/search` with
   *  workspace resolved by the `X-Workspace-Slug` middleware (same as
   *  `listIssues`). Caller passes its own `AbortController.signal` so the
   *  search modal can cancel an in-flight request when the user types
   *  again — see app/(app)/[workspace]/search.tsx.
   *  `allow_partial` accepts title and description matches when the comments
   *  cannot be searched in time; without it that search fails with a 503.
   *  Only set it where `comments_incomplete` is shown, or where comment
   *  matches do not matter. */
  async searchIssues(
    params: {
      q: string;
      limit?: number;
      include_closed?: boolean;
      offset?: number;
      allow_partial?: boolean;
    },
    opts?: { signal?: AbortSignal },
  ): Promise<SearchIssuesResponse> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v == null) continue;
      search.set(k, String(v));
    }
    const raw = await this.fetch<unknown>(
      `/api/issues/search?${search.toString()}`,
      { signal: opts?.signal },
    );
    return parseWithFallback(raw, SearchIssuesResponseSchema, EMPTY_SEARCH_ISSUES_RESPONSE, {
      endpoint: "GET /api/issues/search",
    });
  }

  async getIssue(
    id: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Issue> {
    return this.fetchValidated(
      `/api/issues/${id}`,
      IssueSchema,
      EMPTY_ISSUE_FALLBACK,
      { ...opts, endpoint: "getIssue" },
    );
  }

  // Write endpoint — mirrors POST /api/issues
  // (server/cmd/server/router.go:320, server/internal/handler/issue.go
  // CreateIssue). Mobile sends only the fields the form fills in; backend
  // applies its own defaults for anything omitted.
  async createIssue(body: CreateIssueRequest): Promise<Issue> {
    const issue = await this.fetchValidatedWith<Issue | null>("/api/issues", IssueSchema, null, {
      method: "POST",
      body: JSON.stringify(body),
    }, { endpoint: "createIssue", redactPayload: true });
    if (!issue?.id || (body.kind === "requirement" && issue.kind !== "requirement")) {
      throw new ApiError("Issue creation not confirmed", 0, null);
    }
    return issue;
  }

  // Timeline returns the full ASC entry list in one shot — server-side
  // pagination was dropped in #2322 (p99 ~30 entries per issue, cursors
  // were pure overhead and split reply threads at page boundaries).
  // Call WITHOUT pagination params: the legacy `limit/before/after/around`
  // path returns the old wrapped shape for back-compat, which mobile must
  // NOT trigger. See server/internal/handler/activity.go:60-69.
  async listTimeline(
    issueId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<TimelineEntry[]> {
    return this.fetchValidated(
      `/api/issues/${issueId}/timeline`,
      TimelineEntriesSchema,
      EMPTY_TIMELINE_ENTRIES,
      { ...opts, endpoint: "GET /api/issues/:id/timeline" },
    );
  }

  // GET /api/issues/:id/attachments — list of file attachments hooked to
  // the issue (or its comments). Mobile uses this to resolve `mc://file/<id>`
  // markdown image URIs to their `download_url` HTTPS endpoint; without it,
  // iOS image loader doesn't understand the mc: scheme and renders broken.
  async listAttachments(
    issueId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Attachment[]> {
    return this.fetchValidated(
      `/api/issues/${issueId}/attachments`,
      AttachmentListSchema,
      EMPTY_ATTACHMENT_LIST,
      { ...opts, endpoint: "GET /api/issues/:id/attachments" },
    );
  }

  // Active tasks for an issue (status in queued/dispatched/running). Returns
  // the inner `tasks` array directly — handler wraps it in `{ tasks: [] }`
  // (server/internal/handler/daemon.go:1866) so the response object survives
  // future field additions without breaking the cache shape.
  async listActiveTasksForIssue(
    issueId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<AgentTask[]> {
    const parsed = await this.fetchValidated(
      `/api/issues/${issueId}/active-task`,
      ActiveTasksResponseSchema,
      EMPTY_ACTIVE_TASKS_RESPONSE,
      { ...opts, endpoint: "GET /api/issues/:id/active-task" },
    );
    return parsed.tasks;
  }

  // All tasks (any status) for an issue — drives the "Runs" history section.
  // Path is `/task-runs` (server/cmd/server/router.go:353), NOT `/tasks` —
  // the latter doesn't exist on this scope.
  async listTasksByIssue(
    issueId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<AgentTask[]> {
    return this.fetchValidated(
      `/api/issues/${issueId}/task-runs`,
      AgentTaskListSchema,
      EMPTY_AGENT_TASK_LIST,
      { ...opts, endpoint: "GET /api/issues/:id/task-runs" },
    );
  }

  async createComment(
    issueId: string,
    content: string,
    opts?: { parentId?: string; type?: string; attachmentIds?: string[]; workspaceId?: string },
  ): Promise<Comment> {
    // Body shape mirrors backend `CreateCommentRequest`
    // (server/internal/handler/comment.go:165). `parent_id` is sent only
    // when present so top-level comments don't carry an explicit null.
    // `type` defaults to "comment" matching web client.ts:686.
    return this.fetchValidatedWith(
      `/api/issues/${issueId}/comments`,
      CommentSchema,
      EMPTY_COMMENT,
      {
        headers: opts?.workspaceId ? workspaceHeaders(opts.workspaceId) : undefined,
        method: "POST",
        body: JSON.stringify({
          content,
          type: opts?.type ?? "comment",
          ...(opts?.parentId ? { parent_id: opts.parentId } : {}),
          ...(opts?.attachmentIds ? { attachment_ids: opts.attachmentIds } : {}),
        }),
      },
      { endpoint: "createComment" },
    );
  }

  // PUT /api/comments/:id — content edit (+ optional attachment swap).
  async updateComment(
    commentId: string,
    content: string,
    attachmentIds?: string[],
    contentBase?: string,
  ): Promise<Comment> {
    return this.fetchValidatedWith(
      `/api/comments/${commentId}`,
      CommentSchema,
      EMPTY_COMMENT,
      {
        method: "PUT",
        body: JSON.stringify(
          buildCommentUpdateBody(content, attachmentIds, contentBase),
        ),
      },
      { endpoint: "updateComment" },
    );
  }

  // DELETE /api/comments/:id — 204 No Content on success; this.fetch
  // already short-circuits 204 → undefined. `keepReplies` calls the route
  // only servers that keep a deleted comment's replies expose (#8296): if the
  // request reaches an older server it fails instead of deleting the replies
  // too. Pass it only when the server declared
  // `comment_delete_keep_replies_supported`. Mirrors packages/core/api/client.ts.
  async deleteComment(
    commentId: string,
    opts: { keepReplies?: boolean } = {},
  ): Promise<void> {
    const path = opts.keepReplies === true
      ? `/api/comments/${commentId}/keep-replies`
      : `/api/comments/${commentId}`;
    await this.fetch<void>(path, { method: "DELETE" });
  }

  // POST /api/comments/:id/resolve — marks the thread root resolved; only
  // meaningful for root comments. Backend mirrors web semantics.
  async resolveComment(commentId: string): Promise<Comment> {
    return this.fetchValidatedWith(
      `/api/comments/${commentId}/resolve`,
      CommentSchema,
      EMPTY_COMMENT,
      { method: "POST" },
      { endpoint: "resolveComment" },
    );
  }

  // DELETE /api/comments/:id/resolve — un-resolves the thread.
  async unresolveComment(commentId: string): Promise<Comment> {
    return this.fetchValidatedWith(
      `/api/comments/${commentId}/resolve`,
      CommentSchema,
      EMPTY_COMMENT,
      { method: "DELETE" },
      { endpoint: "unresolveComment" },
    );
  }

  // --- Reactions ---
  // Comment reactions: POST/DELETE /api/comments/{id}/reactions
  // Issue reactions:   POST/DELETE /api/issues/{id}/reactions
  // Mirror surface from packages/core/api/client.ts:541-573.
  async addReaction(commentId: string, emoji: string): Promise<Reaction> {
    return this.fetch<Reaction>(`/api/comments/${commentId}/reactions`, {
      method: "POST",
      body: JSON.stringify({ emoji }),
    });
  }

  async removeReaction(commentId: string, emoji: string): Promise<void> {
    await this.fetch<void>(`/api/comments/${commentId}/reactions`, {
      method: "DELETE",
      body: JSON.stringify({ emoji }),
    });
  }

  async addIssueReaction(
    issueId: string,
    emoji: string,
  ): Promise<IssueReaction> {
    return this.fetch<IssueReaction>(`/api/issues/${issueId}/reactions`, {
      method: "POST",
      body: JSON.stringify({ emoji }),
    });
  }

  async removeIssueReaction(issueId: string, emoji: string): Promise<void> {
    await this.fetch<void>(`/api/issues/${issueId}/reactions`, {
      method: "DELETE",
      body: JSON.stringify({ emoji }),
    });
  }

  // --- Issue update ---
  // Require a matching receipt before the mutation commits its optimistic patch.
  async updateIssue(id: string, body: UpdateIssueRequest, ws?: string): Promise<Issue> {
    const issue = await this.fetchValidatedWith<Issue | null>("/api/issues/" + encodeURIComponent(id), IssueSchema, null, {
      method: "PUT", headers:ws ? workspaceHeaders(ws) : undefined, body: JSON.stringify(body),
    }, { endpoint:"updateIssue", redactPayload:true });
    if (!issue || (ws && issue.workspace_id !== ws) || (issue.id !== id && issue.identifier !== id)) {
      throw new ApiError("Unconfirmed issue update", 0, null);
    }
    return issue;
  }

  // Backend returns 204 No Content on success
  // (server/internal/handler/issue.go DeleteIssue). this.fetch already
  // short-circuits 204 → undefined (api.ts:270), so no body parsing needed.
  async deleteIssue(id: string): Promise<void> {
    await this.fetch<void>(`/api/issues/${id}`, { method: "DELETE" });
  }

  // --- Labels ---
  async listLabels(opts?: {
    signal?: AbortSignal;
  }): Promise<ListLabelsResponse> {
    const raw = await this.fetch<unknown>("/api/labels", {
      signal: opts?.signal,
    });
    return parseWithFallback(
      raw,
      ListLabelsResponseSchema,
      EMPTY_LIST_LABELS_RESPONSE,
      { endpoint: "GET /api/labels" },
    );
  }

  // Create a new label and return it. Response is consumed by the
  // create-and-attach flow in label picker, so raw `this.fetch<Label>` is
  // used — same convention as createProject (cache rollback on failure is
  // preferable to a parseWithFallback fallback that would mask server errors).
  async createLabel(body: CreateLabelRequest): Promise<Label> {
    return this.fetch<Label>("/api/labels", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async attachLabel(
    issueId: string,
    labelId: string,
  ): Promise<IssueLabelsResponse> {
    return this.fetch<IssueLabelsResponse>(
      `/api/issues/${issueId}/labels`,
      {
        method: "POST",
        body: JSON.stringify({ label_id: labelId }),
      },
    );
  }

  async detachLabel(
    issueId: string,
    labelId: string,
  ): Promise<IssueLabelsResponse> {
    return this.fetch<IssueLabelsResponse>(
      `/api/issues/${issueId}/labels/${labelId}`,
      { method: "DELETE" },
    );
  }

  // --- Issue status catalog (MUL-6243) ---
  /**
   * The workspace's issue statuses — the 7 built-ins plus any custom ones an
   * admin defined. Reads are open to every workspace member; the catalog
   * mutations are owner/admin only and live on web's settings screen, which is
   * why mobile ships the read alone.
   *
   * `include_archived` is on by design. Archiving retires a status from FUTURE
   * assignment but leaves the issues already on it, and those issues must keep
   * their real name, colour and category — dropping archived rows here would
   * degrade them to a raw key with a guessed category. Pickers filter them out
   * via `IssueStatusCatalog.activeStatuses` instead.
   */
  async listIssueStatuses(
    includeArchived = false,
    opts?: { signal?: AbortSignal },
  ): Promise<ListIssueStatusesResponse> {
    const query = includeArchived ? "?include_archived=true" : "";
    return this.fetchValidated(
      `/api/issue-statuses${query}`,
      ListIssueStatusesResponseSchema,
      EMPTY_LIST_ISSUE_STATUSES_RESPONSE,
      { ...opts, endpoint: "GET /api/issue-statuses" },
    );
  }

  async previewWorkflowHandoff(
    issueId: string,
    status: string,
    projectId?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<WorkflowHandoffPreview> {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (projectId) params.set("project_id", projectId);
    return this.fetchValidated(
      `/api/issues/${issueId}/workflow-handoff?${params.toString()}`,
      WorkflowHandoffPreviewSchema,
      EMPTY_WORKFLOW_HANDOFF_PREVIEW,
      { ...opts, endpoint: "GET /api/issues/{id}/workflow-handoff" },
    );
  }

  // --- Projects ---
  async listProjects(opts?: {
    signal?: AbortSignal;
    includeArchived?: boolean;
  }): Promise<ListProjectsResponse> {
    const path = opts?.includeArchived
      ? "/api/projects?include_archived=true"
      : "/api/projects";
    const raw = await this.fetch<unknown>(path, {
      signal: opts?.signal,
    });
    return parseWithFallback(
      raw,
      ListProjectsResponseSchema,
      EMPTY_LIST_PROJECTS_RESPONSE,
      { endpoint: "GET /api/projects" },
    );
  }

  /** Workspace-wide project search. See `searchIssues` for the signal
   *  contract. */
  async searchProjects(
    params: { q: string; limit?: number; include_closed?: boolean; offset?: number },
    opts?: { signal?: AbortSignal },
  ): Promise<SearchProjectsResponse> {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v == null) continue;
      search.set(k, String(v));
    }
    const raw = await this.fetch<unknown>(
      `/api/projects/search?${search.toString()}`,
      { signal: opts?.signal },
    );
    return parseWithFallback(
      raw,
      SearchProjectsResponseSchema,
      EMPTY_SEARCH_PROJECTS_RESPONSE,
      { endpoint: "GET /api/projects/search" },
    );
  }

  async projectDelivery(ws: string, project: string, signal: AbortSignal) {
    const result = await this.fetchValidated<ProjectDelivery | null>(
      `/api/projects/${encodeURIComponent(project)}/delivery`,
      projectDeliverySchema,
      null,
      { headers: workspaceHeaders(ws), signal, redactPayload: true },
    );
    if (!result || (result.workspace_id && result.workspace_id !== ws) || (result.project_id && result.project_id !== project)) {
      throw new ApiError("Invalid delivery", 0, null);
    }
    return result;
  }

  async deliveryHistory(
    ws: string,
    project: string,
    batch: string,
    before: number | undefined,
    signal: AbortSignal,
  ) {
    const prefix = `/api/projects/${encodeURIComponent(project)}/delivery/${encodeURIComponent(batch)}/history`;
    const result = await this.fetchValidated<DeliveryHistory | null>(
      before ? prefix + "?before=" + before : prefix,
      deliveryHistorySchema,
      null,
      { headers: workspaceHeaders(ws), signal, redactPayload: true },
    );
    if (
      !result ||
      (result.has_more && !result.revisions.length) ||
      result.revisions.some(
        (item, index, all) =>
          item.id !== batch || item.revision >= (all[index - 1]?.revision ?? before ?? Infinity),
      )
    ) {
      throw new ApiError("Invalid delivery history", 0, null);
    }
    return result;
  }

  async changeDelivery(
    ws: string,
    project: string,
    input: SaveDelivery | MoveDelivery,
  ): Promise<DeliveryRevision> {
    const path = `/api/projects/${encodeURIComponent(project)}/delivery`;
    const headers = workspaceHeaders(ws);
    const body = JSON.stringify(input);
    if ("from_id" in input) {
      const saved = await this.fetchValidatedWith<DeliveryRevision[] | null>(
        path + "/move",
        deliveryRevisionSchema.array(),
        null,
        { headers, body, method: "POST" },
        { redactPayload: true },
      );
      if (!saved || !confirmsDeliveryMove(saved, input)) throw new ApiError("Move not confirmed", 0, null);
      return saved.find((entry) => entry.id === input.to_id)!;
    }
    const saved = await this.fetchValidatedWith<DeliveryRevision | null>(
      path,
      deliveryRevisionSchema,
      null,
      { headers, body, method: "PUT" },
      { redactPayload: true },
    );
    if (!saved || !confirmsDeliverySave(saved, input)) throw new ApiError("Delivery not confirmed", 0, null);
    return saved;
  }

  async workflowHandoff(ws: string, issue: string, signal?: AbortSignal, acceptId?: string) {
    const path = `/api/issues/${encodeURIComponent(issue)}/workflow-handoff/receipt`;
    const headers = workspaceHeaders(ws);
    const options = { signal, headers, redactPayload: true };
    const result = acceptId
      ? await this.fetchValidatedWith<IssueWorkflowHandoff | undefined>(
          path,
          issueWorkflowHandoffSchema,
          undefined,
          { method: "POST", headers, body: JSON.stringify({ id: acceptId }) },
          options,
        )
      : await this.fetchValidated<IssueWorkflowHandoff | null | undefined>(
          path,
          issueWorkflowHandoffSchema.nullable(),
          undefined,
          options,
        );
    if (
      result === undefined ||
      (result && result.issue_id !== issue) ||
      (acceptId && (!result || result.id !== acceptId || result.state !== "accepted"))
    ) {
      throw new ApiError("Invalid workflow handoff", 0, null);
    }
    return result;
  }

  async workProgress(
    ws: string,
    scope: ProgressScope,
    filters: ProgressFilters,
    cursor: string | undefined,
    signal: AbortSignal,
  ) {
    const id = encodeURIComponent(scope.id);
    const path = scope.type === "issue" ? `/api/issues/${id}/progress` : `/api/projects/${id}/attention`;
    const search = new URLSearchParams({ today: todayDateOnly() });
    for (const [key, value] of Object.entries(filters)) if (value) search.set(key, String(value));
    if (cursor) search.set("cursor", cursor);
    const view = await this.fetchValidated<IssueProgressView | null>(
      path + "?" + search,
      IssueProgressViewSchema,
      null,
      { signal, headers: workspaceHeaders(ws), redactPayload: true },
    );
    if (
      !view ||
      view.workspace_id !== ws ||
      view.scope.id !== scope.id ||
      view.scope.type !== scope.type ||
      (view.has_more && view.next_cursor === cursor)
    )
      throw new ApiError("Invalid progress", 0, null);
    return view;
  }

  async progressAction(
    ws: string,
    issue: string,
    input: {
      kind: string;
      issue_revision: number;
      run_id: string;
      key: string;
      text?: string;
      verdict?: string;
    },
  ) {
    const result = await this.fetchValidatedWith<{
      task_id: string | null;
      status: string;
      issue_id: string;
    } | null>(
      `/api/issues/${encodeURIComponent(issue)}/progress/actions`,
      ProgressActionResultSchema,
      null,
      { method: "POST", headers: workspaceHeaders(ws), body: JSON.stringify(input) },
      { redactPayload: true },
    );
    if (result?.issue_id !== issue) throw new ApiError("Unconfirmed progress action", 0, null);
    return result;
  }

  async projectBindings(wsId: string, id: string, signal?: AbortSignal, draft?: ScopeDraft) {
    const path = `/api/projects/${encodeURIComponent(id)}/execution-scope-bindings`;
    const headers = workspaceHeaders(wsId);
    const opts = { signal, headers, redactPayload: true };
    const result = draft
      ? await this.fetchValidatedWith<ProjectExecutionScopeBindings | null>(
          path,
          ProjectExecutionScopeBindingsSchema,
          null,
          {
            headers,
            method: "PUT",
            body: JSON.stringify(scopeBindingsUpdate(draft)),
          },
          opts,
        )
      : await this.fetchValidated<ProjectExecutionScopeBindings | null>(
          path,
          ProjectExecutionScopeBindingsSchema,
          null,
          opts,
        );
    if (!result || (draft && !sameScopeBindings(result, draft.value))) {
      throw new ApiError("Project execution scope not confirmed", 0, null);
    }
    return result;
  }

  async projectSupervision(
    wsId: string,
    id: string,
    signal?: AbortSignal,
    action?: SupervisionDraft | "check",
  ) {
    const path = `/api/projects/${encodeURIComponent(id)}/supervision`;
    const headers = workspaceHeaders(wsId);
    const opts = { signal, headers, redactPayload: true };
    const saving = action && action !== "check";
    if (saving && !validSupervision(action.config)) throw new ApiError("Invalid supervision policy", 0, null);
    const view = action
      ? await this.fetchValidatedWith<ProjectSupervision | null>(
          saving ? path : path + "/check",
          ProjectSupervisionSchema,
          null,
          { headers, method: saving ? "PUT" : "POST", body: saving ? JSON.stringify(action) : "{}" },
          opts,
        )
      : await this.fetchValidated<ProjectSupervision | null>(path, ProjectSupervisionSchema, null, opts);
    if (
      !view ||
      view.project_id !== id ||
      view.workspace_id !== wsId ||
      (saving && !confirmsSupervisionSave(view, action))
    ) {
      throw new ApiError("Project supervision not confirmed", 0, null);
    }
    return view;
  }

  async downloadArtifact(wsId: string, id: string, signal: AbortSignal) {
    const bytes = await this.fetch<Uint8Array>(`/api/attachments/${encodeURIComponent(id)}/download`, {
      headers: workspaceHeaders(wsId),
      responseType: "bytes",
      signal,
    });
    if (!(bytes instanceof Uint8Array)) throw new ApiError("Missing attachment", 0, null);
    return bytes;
  }

  async projectGraph(wsId: string, id: string, filters: ProjectCollaborationFilters, signal: AbortSignal) {
    const params = new URLSearchParams({ complete: "true" });
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, String(value));
    const graph = await this.fetchValidated<ProjectCollaborationGraphResponse | null>(
      `/api/projects/${encodeURIComponent(id)}/collaboration-graph?${params}`,
      ProjectCollaborationGraphResponseSchema,
      null,
      { signal, headers: workspaceHeaders(wsId), endpoint: "projectGraph", redactPayload: true },
    );
    if (!graph || graph.project_id !== id) throw new ApiError("Invalid collaboration graph", 0, null);
    return graph;
  }

  async projectEvidence(
    wsId: string,
    id: string,
    filters: ProjectCollaborationFilters & { edge_id?: string; cursor?: string; snapshot_at?: string },
    signal: AbortSignal,
  ) {
    const params = new URLSearchParams({ cursor_mode: "true" });
    for (const [key, value] of Object.entries(filters)) if (value) params.set(key, String(value));
    const result = await this.fetchValidated<ProjectCollaborationEvidenceResponse | null>(
      `/api/projects/${encodeURIComponent(id)}/collaboration-evidence?${params}`,
      ProjectCollaborationEvidenceResponseSchema,
      null,
      { signal, headers: workspaceHeaders(wsId), endpoint: "projectEvidence", redactPayload: true },
    );
    if (!result || result.project_id !== id) throw new ApiError("Invalid collaboration evidence", 0, null);
    return result;
  }

  async squadGraph(
    wsId: string,
    id: string,
    signal?: AbortSignal,
    action?: number | UpdateSquadCollaborationGraphRequest,
  ) {
    const path = `/api/squads/${encodeURIComponent(id)}/collaboration-graph`;
    const headers = workspaceHeaders(wsId);
    const opts = { headers, signal, redactPayload: true };
    const graph =
      typeof action === "object"
        ? await this.fetchValidatedWith<SquadCollaborationGraphResponse | null>(
            path,
            SquadCollaborationGraphSaveResponseSchema,
            null,
            { headers, method: "PUT", body: JSON.stringify(action) },
            opts,
          )
        : await this.fetchValidated<SquadCollaborationGraphResponse | null>(
            action === undefined ? path : path + "?revision=" + action,
            SquadCollaborationGraphResponseSchema,
            null,
            opts,
          );
    if (
      !graph ||
      graph.squad_id !== id ||
      (action !== undefined &&
        graph.revision !== (typeof action === "number" ? action : action.expected_revision + 1))
    ) {
      throw new ApiError("Squad collaboration graph not confirmed", 0, null);
    }
    return graph;
  }

  async getProject(
    id: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Project> {
    const raw = await this.fetch<unknown>(`/api/projects/${id}`, {
      signal: opts?.signal,
    });
    // Drift-safe parse — UI checks `data.id === ""` to render the
    // "project not found / shape drifted" error state instead of a
    // half-populated detail page.
    return parseWithFallback(raw, ProjectSchema, EMPTY_PROJECT, {
      endpoint: "GET /api/projects/:id",
    });
  }

  // Write endpoints — no parseWithFallback (mirrors updateIssue:430). A
  // malformed write response surfaces as an error so the optimistic
  // patch rolls back; pretending the write succeeded with empty data
  // would silently desync caches.
  async createProject(body: CreateProjectRequest): Promise<Project> {
    return this.fetch<Project>("/api/projects", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async updateProject(
    id: string,
    body: UpdateProjectRequest,
  ): Promise<Project> {
    return this.fetch<Project>(`/api/projects/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  async deleteProject(id: string): Promise<void> {
    await this.fetch<void>(`/api/projects/${id}`, { method: "DELETE" });
  }

  // --- Task previews and reports ---
  getTaskOperationPreview(workspaceId: string, taskId: string, frame: boolean, signal?: AbortSignal) {
    const suffix = frame ? "?frame=1" : "";
    return this.fetchValidated<TaskOperationPreview | null>(
      `/api/tasks/${encodeURIComponent(taskId)}/operation-preview${suffix}`,
      taskOperationPreviewSchema.nullish(), null,
      { signal, passiveAuth: true, redactPayload: true, headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" } },
    );
  }

  taskDesktopControl(scope: VscreenScope, sessionId: string) {
    const manage = "/api/runtimes/" + encodeURIComponent(scope.runtimeId) + "/agent-desktop/control";
    const path =
      "/api/runtimes/" +
      encodeURIComponent(scope.runtimeId) +
      "/mirror/sessions/" +
      encodeURIComponent(sessionId) +
      "/control";
    const headers = { "X-Workspace-ID": scope.workspaceId, "X-Workspace-Slug": "" };
    const options = { passiveAuth: true, redactPayload: true };
    return {
      readiness: (signal: AbortSignal) =>
        this.fetchValidated<AgentDesktopReadiness | null>(
          "/api/runtimes/" + encodeURIComponent(scope.runtimeId) + "/agent-desktop/readiness",
          AgentDesktopReadinessSchema,
          null,
          { ...options, headers, signal },
        ),
      status: (signal: AbortSignal) =>
        this.fetchValidated<AgentDesktopControlStatus | null>(path, AgentDesktopControlStatusSchema, null, {
          ...options,
          headers,
          signal,
        }),
      request: () =>
        this.fetchValidatedWith<AgentDesktopControlStatus | null>(
          path + "/request",
          AgentDesktopControlStatusSchema,
          null,
          { method: "POST", headers },
          options,
        ),
      approve: async (id: string, member: string) => {
        const result = await this.fetchValidatedWith<AgentDesktopControlStatus | null>(
          manage + "/requests/" + encodeURIComponent(id) + "/approve",
          AgentDesktopControlStatusSchema,
          null,
          { method: "POST", headers },
          options,
        );
        if (result?.state !== "controlling" || result.controllerId !== member || !result.controlId) {
          throw new ApiError("Control approval not confirmed", 0, null);
        }
      },
      deny: async (id: string) =>
        this.fetch<void>(manage + "/requests/" + encodeURIComponent(id) + "/deny", {
          method: "POST",
          headers,
          passiveAuth: true,
        }),
      takeBack: async (id: string) =>
        this.fetch<void>(manage + "?expected_control_id=" + encodeURIComponent(id), {
          method: "DELETE",
          headers,
          passiveAuth: true,
        }),
      stop: (target: import("@multica/core/runtimes/desktop-control").ControlStopTarget) => {
        const expected = "controlId" in target
          ? "expected_control_id=" + encodeURIComponent(target.controlId)
          : "expected_request_id=" + encodeURIComponent(target.requestId);
        return this.fetch<void>(path + "?" + expected, { method: "DELETE", headers, passiveAuth: true });
      },
      newStream: randomUUID,
      send: (controlId: string, input: AgentDesktopControlInput, signal: AbortSignal, order?: DesktopInputOrder) =>
        this.fetchValidatedWith<{ clipboard: string | null; textTarget?: boolean } | null>(
          path + "/input",
          AgentDesktopControlInputResultSchema,
          null,
          {
            method: "POST",
            headers: { ...headers, "X-Mirror-Control-ID": controlId },
            body: viewerControlBody(controlId, input, order),
          },
          { ...options, signal },
        ),
    };
  }

  async runtimeMirrorSources(accountId: string, workspaceId: string, runtimeId: string, signal: AbortSignal) {
    const scope = { accountId, workspaceId, runtimeId, backendIdentity: API_URL!.replace(/\/$/, "") };
    const schema = z.unknown().transform((raw) => parseVscreenSources(raw, scope));
    const result = await this.fetchValidated<z.infer<typeof schema>>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/mirror/sources`, schema, null,
      { signal, headers: workspaceHeaders(workspaceId), redactPayload: true },
    );
    if (!result) throw new ApiError("Invalid mirror source catalog", 0, null);
    return result;
  }

  taskPreviewMirror(scope: VscreenScope) {
    const root = `/api/runtimes/${encodeURIComponent(scope.runtimeId)}/mirror/sessions`;
    const headers = { "X-Workspace-ID": scope.workspaceId, "X-Workspace-Slug": "" };
    const request = (path: string, method: "GET" | "POST" | "DELETE", signal?: AbortSignal, body?: string) =>
      this.fetch<unknown>(`${root}${path}`, { method, headers, signal, body, passiveAuth: true });
    return {
      open: async (input: VscreenMirrorRequest & ({ readonly taskId: string } | { readonly runtimeView: true; taskId?: never }), signal: AbortSignal) => {
        const resource = input.binding.resource;
        if (scope.workspaceId !== resource.workspaceId || scope.runtimeId !== resource.runtimeId ||
            scope.backendIdentity !== resource.backendIdentity || (!("runtimeView" in input) && !input.taskId)) return null;
        const raw = await request("", "POST", signal, JSON.stringify({
          task_id: input.taskId, viewer_id: input.viewerId, offer: input.offer,
          protocol_version: 2, transport: "video", source_generation: input.binding.generation, video_profile: input.videoProfile ?? "saver",
          source: { kind: input.binding.source.kind, source_id: input.binding.source.sourceId },
        }));
        const task = input.taskId ? z.literal(input.taskId) : z.undefined();
        if (!z.object({ task_id: task }).safeParse(raw).success) return null;
        return parseVscreenMirrorSession(raw, scope, input);
      },
      read: async (viewer: VscreenViewerSession, signal: AbortSignal) => parseVscreenMirrorSession(
        await request(`/${encodeURIComponent(viewer.sessionId)}?wait_for_answer=1`, "GET", signal), scope, viewer,
      ),
      playbackStatus: async (viewer: VscreenViewerSession, signal: AbortSignal): Promise<TaskMirrorPlaybackStatus> => {
        try {
          const value = await request(`/${encodeURIComponent(viewer.sessionId)}?wait_for_answer=1&status_only=1`, "GET", signal);
          const status = parseVscreenMirrorPlaybackStatus(value, scope, viewer);
          if (status?.state === "closed" || status?.state === "expired") return "terminal";
          if (status?.state === "failed") return status.failureReason && status.failureReason !== "transport" ? "terminal" : "transport_failed";
          return "unknown";
        } catch (error) {
          if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) return "terminal";
          if (error instanceof ApiError && error.status === 409 && z.object({
            reason: z.enum(["viewer_revoked", "source_gone", "source_invalidated"]),
          }).safeParse(error.body).success) return "terminal";
          throw error;
        }
      },
      renew: async (viewer: VscreenViewerSession, signal: AbortSignal) => parseMirrorViewerGrant(
        await request(`/${encodeURIComponent(viewer.sessionId)}/renew`, "POST", signal), scope, viewer,
      ),
      close: async (viewer: VscreenViewerSession) => {
        await request(`/${encodeURIComponent(viewer.sessionId)}?viewer_id=${encodeURIComponent(viewer.viewerId)}`, "DELETE");
      },
    };
  }

  async listE2EReports(workspaceId: string, taskId: string, signal?: AbortSignal) {
    return parseE2EReportSummaries(await this.fetch<unknown>(`/api/e2e/tasks/${encodeURIComponent(taskId)}/reports`, {
      signal, passiveAuth: true, headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" },
    }));
  }

  async getE2EReport(workspaceId: string, taskId: string, reportId: string, signal?: AbortSignal) {
    return parseE2EReport(await this.fetch<unknown>(`/api/e2e/tasks/${encodeURIComponent(taskId)}/reports/${encodeURIComponent(reportId)}`, {
      signal, passiveAuth: true, headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" },
    }));
  }

  // --- Project resources ---
  getWorkspacePeerICE(scope: { readonly workspaceId: string; readonly runtimeId: string }, signal: AbortSignal) {
    return this.fetchValidated<z.infer<typeof MirrorICEConfigSchema> | null>(
      `/api/runtimes/${encodeURIComponent(scope.runtimeId)}/mirror/config`,
      MirrorICEConfigSchema,
      null,
      { signal, passiveAuth: true, redactPayload: true, headers: { "X-Workspace-ID": scope.workspaceId, "X-Workspace-Slug": "" } },
    );
  }

  async signalWorkspaceReviewPeer(
    workspaceId: string,
    input: WorkspaceReviewPeerRequest,
    signal?: AbortSignal,
  ): Promise<WorkspaceReviewPeerAnswer | WorkspaceReviewPeerLease | null> {
    const parsed = workspaceReviewPeerRequestSchema.safeParse(input);
    if (!parsed.success) return null;
    const request = parsed.data;
    const { endpoint, body } = workspaceReviewPeerHttpRequest(request);
    const init = {
      method: "POST", body: JSON.stringify(body), signal,
      headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" },
    };
    if (request.action === "close") {
      await this.fetch<void>(endpoint, { ...init, passiveAuth: true });
      return null;
    }
    const schema = request.action === "offer" ? workspaceReviewPeerAnswerSchema : workspaceReviewPeerLeaseSchema;
    const lease = await this.fetchValidatedWith<WorkspaceReviewPeerAnswer | WorkspaceReviewPeerLease | null>(
      endpoint, schema, null, init, { passiveAuth: true, redactPayload: true },
    );
    if (!lease || Date.parse(lease.expires_at) <= Date.now() ||
      (request.action === "refresh" && (lease.session_id !== request.session_id || lease.relay_instance !== request.relay_instance))) return null;
    return lease;
  }

  async resolveWorkspaceItem(workspaceId: string, input: WorkspaceItemRequest, signal?: AbortSignal): Promise<WorkspaceItem> {
    const parsed = workspaceItemRequestSchema.safeParse(input);
    if (!parsed.success) throw new WorkspaceItemContractError();
    const epoch = currentSessionEpoch();
    const item = await this.fetchValidatedWith<WorkspaceItem | null>(
      "/api/local-reviews/workspace-item", workspaceItemSchema, null, {
        method: "POST",
        headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" },
        body: JSON.stringify(parsed.data),
        signal,
      }, { redactPayload: true },
    );
    if (signal?.aborted || sessionEpochChanged(epoch)) throw new Error("Workspace file selection expired");
    if (!item || item.path !== parsed.data.relative_path) throw new WorkspaceItemContractError();
    return item;
  }

  async signalWorkspaceDownload(workspaceId: string, input: WorkspaceDownloadSignal & { action: "offer" }, signal?: AbortSignal): Promise<WorkspaceDownloadOffer>;
  async signalWorkspaceDownload(workspaceId: string, input: WorkspaceDownloadSignal & { action: "answer" | "cancel" | "renew" }, signal?: AbortSignal): Promise<void>;
  async signalWorkspaceDownload(workspaceId: string, input: WorkspaceDownloadSignal, signal?: AbortSignal): Promise<WorkspaceDownloadOffer | void> {
    const path = "/api/local-reviews/workspace-downloads";
    const request = {
      method: "POST",
      headers: { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" },
      body: JSON.stringify(input),
      signal,
    };
    if (input.action === "offer") {
      const offer = await this.fetchValidatedWith<WorkspaceDownloadOffer | null>(
        `${path}?lease=1&windowed=1`, workspaceDownloadOfferSchema, null, request, { redactPayload: true },
      );
      if (!offer || !matchesWorkspaceDownloadResume(offer, input.resume)) throw new Error("Invalid workspace download offer");
      return offer;
    }
    const receipt = await this.fetch<unknown>(path, request);
    if (receipt !== undefined) throw new Error("Invalid workspace download signal response");
  }

  async workspaceGitHandoff(
    workspaceId: string,
    command: GitHandoffCommand,
    signal?: AbortSignal,
  ): Promise<WorkspaceGitHandoffStatus | null> {
    const id = command.action === "start" ? command.request.id : command.id;
    const itemPath = `${gitHandoffEndpoint}/${encodeURIComponent(id)}`;
    const headers = { "X-Workspace-Slug": "", "X-Workspace-ID": workspaceId };
    const schema = workspaceGitHandoffStatusSchema.nullable().catch(null);
    const receipt = command.action === "status"
      ? await this.fetchValidated<WorkspaceGitHandoffStatus | null>(itemPath, schema, null, { headers, signal })
      : await this.fetchValidatedWith<WorkspaceGitHandoffStatus | null>(
        command.action === "start" ? gitHandoffEndpoint : itemPath,
        schema, null, {
          headers, signal,
          method: command.action === "start" ? "POST" : "DELETE",
          body: command.action === "start" ? JSON.stringify(workspaceGitHandoffRequestSchema.parse(command.request)) : undefined,
        },
      );
    return receipt?.id === id ? receipt : null;
  }

  async workspaceHandoff(
    workspaceId: string,
    command: WorkspaceHandoffCommand,
    signal?: AbortSignal,
  ): Promise<WorkspaceHandoffStatus | null> {
    const id = command.action === "start" ? command.request.id : command.id;
    const complete = command.action === "complete";
    const schema = (complete ? workspaceHandoffMoveStatusSchema : workspaceHandoffStatusSchema).nullable().catch(null);
    const itemPath = `${workspaceHandoffEndpoint}/${encodeURIComponent(id)}`;
    const headers = { "X-Workspace-ID": workspaceId, "X-Workspace-Slug": "" };
    const startPath = command.action === "start" && command.intent === "move" ? `${workspaceHandoffEndpoint}?intent=move` : workspaceHandoffEndpoint;
    try {
      const receipt = command.action === "status"
        ? await this.fetchValidated<WorkspaceHandoffStatus | null>(itemPath, schema, null, { signal, headers })
        : await this.fetchValidatedWith<WorkspaceHandoffStatus | null>(
          command.action === "start" ? startPath : complete ? `${itemPath}/complete-move` : itemPath,
          schema,
          null,
          {
            method: command.action === "cancel" ? "DELETE" : "POST",
            body: command.action === "start" ? JSON.stringify(workspaceHandoffRequestSchema.parse(command.request)) : undefined,
            headers,
            signal,
          },
        );
      return receipt?.id === id && (!complete || receipt.state !== "copied") ? receipt : null;
    } catch (error) {
      if (!complete || !(error instanceof ApiError) || error.status !== 409) throw error;
      const receipt = schema.parse(error.body);
      if (receipt?.id === id && receipt.state === "copied") return receipt;
      throw error;
    }
  }

  async executeProjectDirectory(
    source: ProjectDirectorySource,
    read: ProjectDirectoryRequest,
    signal?: AbortSignal,
  ): Promise<PagedReviewResponse | null> {
    const request = projectDirectoryReviewRequest(source, read);
    const workspaceIdHeader = read.action === "file_operation" || read.action === "workspace_trash";
    const response = await this.fetchValidatedWith<z.infer<typeof projectDirectoryEnvelopeSchema>>(
      "/api/local-reviews/execute",
      projectDirectoryEnvelopeSchema,
      null,
      {
        method: "POST",
        headers: workspaceIdHeader
          ? { "X-Workspace-Slug": "", "X-Workspace-ID": source.workspaceId }
          : { "X-Workspace-Slug": source.workspaceSlug },
        body: JSON.stringify(request),
        signal,
      },
    );
    if (!response) return null;
    try {
      return parsePagedReviewResponse(request, response.page ?? response);
    } catch (error) {
      if (error instanceof Error) return null;
      throw error;
    }
  }

  async listProjectResources(
    projectId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ListProjectResourcesResponse> {
    const raw = await this.fetch<unknown>(
      `/api/projects/${projectId}/resources`,
      { signal: opts?.signal },
    );
    return parseWithFallback(
      raw,
      ListProjectResourcesResponseSchema,
      EMPTY_LIST_PROJECT_RESOURCES_RESPONSE,
      { endpoint: "GET /api/projects/:id/resources" },
    );
  }

  async createProjectResource(
    projectId: string,
    body: CreateProjectResourceRequest,
  ): Promise<ProjectResource> {
    return this.fetch<ProjectResource>(
      `/api/projects/${projectId}/resources`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  }

  async deleteProjectResource(
    projectId: string,
    resourceId: string,
  ): Promise<void> {
    await this.fetch<void>(
      `/api/projects/${projectId}/resources/${resourceId}`,
      { method: "DELETE" },
    );
  }

  // --- Chat ---
  listChatFiles(
    scope: ChatFilesScope,
    signal: AbortSignal,
  ): Promise<ChatSessionFilesResponse | null> {
    const query = new URLSearchParams({ include_attachments: "true" });
    if (scope.projectId) query.set("selected_project_id", scope.projectId);
    return this.fetchValidated<ChatSessionFilesResponse | null>(
      `/api/chat/sessions/${encodeURIComponent(scope.sessionId)}/files?${query}`,
      ChatSessionFilesResponseSchema.nullable().catch(null),
      null,
      { signal, headers: { "X-Workspace-Slug": scope.workspaceSlug,"X-Workspace-ID":scope.workspaceId }, endpoint: "GET /api/chat/sessions/:id/files" },
    );
  }

  async listChatSessions(opts?: { signal?: AbortSignal; workspaceId?: string }): Promise<ChatSession[]> {
    const ws = opts?.workspaceId;
    const sessions = await this.fetchValidated<ChatSession[] | null>(
      "/api/chat/sessions?status=all",
      ChatSessionListSchema,
      null,
      {
        signal: opts?.signal,
        headers: ws ? workspaceHeaders(ws) : undefined,
        redactPayload: true,
      },
    );
    if (!sessions) throw new ApiError("Invalid chat list", 0, null);
    return ws ? sessions.filter((session) => session.workspace_id === ws) : sessions;
  }

  async createChatSession(
    data: { agent_id: string; title?: string; squad_id?: string | null; project_id?: string | null },
    workspaceId?: string,
  ): Promise<ChatSession> {
    const session = await this.fetchValidatedWith<ChatSession | null>(
      "/api/chat/sessions",
      ChatSessionSchema,
      null,
      {
        method: "POST",
        headers: workspaceId ? workspaceHeaders(workspaceId) : undefined,
        body: JSON.stringify(data),
      },
      { redactPayload: true },
    );
    if (
      !session?.id ||
      (workspaceId && session.workspace_id !== workspaceId) ||
      session.agent_id !== data.agent_id ||
      (session.project_id ?? null) !== (data.project_id ?? null) ||
      (session.squad_id ?? null) !== (data.squad_id ?? null) ||
      session.kind === "group"
    ) {
      throw new ApiError("Unconfirmed chat creation", 0, null);
    }
    return session;
  }

  async createGroupChat(ws: string, data: ChatGroupInput) {
    const session = await this.fetchValidatedWith<ChatSession | null>(
      "/api/chat/sessions/groups",
      ChatSessionSchema,
      null,
      {
        method: "POST",
        headers: workspaceHeaders(ws),
        body: JSON.stringify(data),
      },
      { redactPayload: true },
    );
    if (!confirmsGroup(session, data, ws)) throw new ApiError("Unconfirmed group creation", 0, null);
    return session;
  }

  async updateChatSession(
    ws: string,
    id: string,
    data: { title: string } | { pinned: boolean } | { archived: boolean },
  ) {
    const command = "archived" in data ? "/archive" : "pinned" in data ? "/pin" : "";
    const result = await this.fetchValidatedWith<ChatSession | null>(
      "/api/chat/sessions/" + encodeURIComponent(id) + command,
      ChatSessionSchema,
      null,
      { method: "PATCH", headers: workspaceHeaders(ws), body: JSON.stringify(data) },
      { redactPayload: true },
    );
    if (
      !result ||
      result.workspace_id !== ws ||
      result.id !== id ||
      ("title" in data && result.title !== data.title.trim()) ||
      ("pinned" in data && !!result.pinned !== data.pinned) ||
      ("archived" in data && result.status !== (data.archived ? "archived" : "active"))
    ) {
      throw new ApiError("Unconfirmed chat update", 0, null);
    }
    return result;
  }

  async listChatGroupParticipants(ws: string, id: string, signal: AbortSignal) {
    const response = await this.fetchValidated<{ participants: ChatParticipant[] } | null>(
      "/api/chat/sessions/" + encodeURIComponent(id) + "/participants",
      ChatParticipantsResponseSchema,
      null,
      { headers: workspaceHeaders(ws), signal, redactPayload: true },
    );
    if (!response) throw new ApiError("Invalid group participants", 0, null);
    return response.participants;
  }

  async updateChatGroupAgent(ws: string, id: string, agentId: string, action: "add" | "remove") {
    const path = "/api/chat/sessions/" + encodeURIComponent(id) + "/participants";
    const headers = workspaceHeaders(ws);
    if (action === "remove") {
      await this.fetch<void>(path + "/agent/" + encodeURIComponent(agentId), { method: "DELETE", headers });
      return;
    }
    const input = { member_type: "agent", member_id: agentId };
    const result = await this.fetchValidatedWith<ChatParticipant | null>(
      path,
      ChatParticipantSchema,
      null,
      { method: "POST", headers, body: JSON.stringify(input) },
      { redactPayload: true },
    );
    if (!result || !sameChatParticipant(result, input))
      throw new ApiError("Unconfirmed group agent", 0, null);
  }

  async deleteChatSession(id: string, ws?: string): Promise<void> {
    await this.fetch<void>("/api/chat/sessions/" + encodeURIComponent(id), {
      method: "DELETE",
      headers: ws ? workspaceHeaders(ws) : undefined,
    });
  }

  async getChatRetryInput(ws: string, session: string, task: string): Promise<ChatMessage[]> {
    const endpoint = `/api/chat/sessions/${encodeURIComponent(session)}/tasks/${encodeURIComponent(task)}/input`;
    const raw = await this.fetch<unknown>(endpoint, { headers: workspaceHeaders(ws) });
    const rows = parseWithFallback<ChatMessage[] | null>(raw, ChatRetryInputSchema, null, {
      endpoint: "GET /api/chat/sessions/:session/tasks/:task/input", redactPayload: true,
    });
    if (!rows?.length) throw new Error("Invalid chat retry input");
    return rows;
  }

  async validateMessageSource(ws: string, source: NonNullable<ChatReference["messageSource"]>, signal: AbortSignal) {
    if (source.workspaceId !== ws || !source.sessionId || !source.messageId) return false;
    const endpoint = `/api/chat/sessions/${encodeURIComponent(source.sessionId)}/messages/${encodeURIComponent(source.messageId)}/source`;
    const raw = await this.fetch<unknown>(endpoint, { headers: workspaceHeaders(ws), signal });
    const result = parseWithFallback(raw, ChatMessageSourceSchema.nullable(), null, {
      endpoint: "GET /api/chat/sessions/:session/messages/:message/source", redactPayload: true,
    });
    return matchesChatMessageSource(source, result);
  }

  async listChatMessages(
    sessionId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ChatMessage[]> {
    const raw = await this.fetch<unknown>(
      `/api/chat/sessions/${sessionId}/messages`,
      { signal: opts?.signal },
    );
    return parseWithFallback(
      raw,
      ChatMessageListSchema,
      EMPTY_CHAT_MESSAGE_LIST,
      { endpoint: "GET /api/chat/sessions/:id/messages" },
    );
  }

  async validateRecoveredQuote(ws: string, reference: ChatReference, signal: AbortSignal) {
    const source = reference.source;
    if (reference.messageSource) {
      return !source && this.validateMessageSource(ws, reference.messageSource, signal);
    }
    if (!source) return false;
    if (source.workspaceId !== ws) return false;
    const resource = source.resource;
    if (resource.kind === "workspace_file") {
      if (
        !resource.runtimeId ||
        !resource.workDir ||
        !resource.relativePath ||
        (!resource.fileId && !source.contentRevision)
      )
        return false;
      const row = await this.resolveWorkspaceItem(
        ws,
        {
          runtime_id: resource.runtimeId,
          task_id: resource.taskId,
          project_resource_id: resource.projectResourceId,
          path: resource.workDir,
          relative_path: resource.relativePath,
        },
        signal,
      );
      return (
        !row.directory &&
        row.path === resource.relativePath &&
        (!resource.fileId || row.file_id === resource.fileId) &&
        (!resource.directoryId || row.directory_id === resource.directoryId) &&
        (!source.contentRevision || row.content_revision === source.contentRevision)
      );
    }
    const path =
      "/api/" +
      (resource.kind === "issue" ? "issues" : "attachments") +
      "/" +
      encodeURIComponent(resource.id);
    const opts = { headers: workspaceHeaders(ws), signal, redactPayload: true };
    if (source.revision) {
      const version = await this.fetchValidated<DocumentContentVersion | null>(
        path + "/content-versions/" + source.revision,
        DocumentContentVersionSchema,
        null,
        opts,
      );
      return (
        !!version &&
        version.owner_type === resource.kind &&
        version.owner_id === resource.id &&
        version.revision === source.revision
      );
    }
    const row = await this.fetchValidated<{ id: string; workspace_id: string } | null>(
      path,
      z.object({ id: z.string(), workspace_id: z.string() }),
      null,
      opts,
    );
    return row?.id === resource.id && row.workspace_id === ws;
  }

  async copyChatDraftAttachment(
    ws: string,
    session: string,
    message: string,
    attachment: string,
  ): Promise<Attachment> {
    const path = copyChatAttachmentPath(session, message, attachment);
    const draft = await this.fetchValidatedWith<Attachment | null>(
      path,
      AttachmentSchema,
      null,
      { method: "POST", headers: workspaceHeaders(ws) },
      { redactPayload: true },
    );
    if (
      !draft?.id ||
      draft.id === attachment ||
      draft.workspace_id !== ws ||
      draft.chat_session_id !== session ||
      draft.chat_message_id
    ) {
      throw new Error("Invalid chat attachment draft");
    }
    return draft;
  }

  async sendChatMessage(
    sessionId: string,
    content: string,
    opts?: {
      attachmentIds?: string[];
      autonomyPolicy?: import("@multica/core/types").ChatAutonomyPolicyOverride | null;
      queue?: boolean;
      workspaceId?: string;
      expectedContext?: ChatSendContext;
      desktop?: {
        binding: import("@multica/core/types/vscreen").MirrorSourceBinding;
        submissionId: string;
        signal: AbortSignal;
      };
    },
  ): Promise<SendChatMessageResponse> {
    // Strict parse — we need task_id + created_at to anchor the optimistic
    // StatusPill. Fallback would silently break the elapsed-time timer.
    //
    // `attachment_ids` mirrors the comment / issue create payloads —
    // server-side `chat.go` back-fills `chat_message_id` on the listed
    // attachments after the message row is inserted (see
    // server/internal/handler/chat.go:410-456).
    //
    // `steer` asks the server to add this message to the running reply. The
    // server decides eligibility (plain text, direct chat, a started reply on
    // a capable daemon) and queues otherwise; older servers ignore the field
    // and queue. `queue: true` is the explicit next-turn send. Same contract
    // as web's `packages/core/api/client.ts`.
    const body: {
      content: string;
      steer: boolean;
      attachment_ids?: string[];
      autonomy_policy?: import("@multica/core/types").ChatAutonomyPolicyOverride | null;
    } = {
      content,
      steer: opts?.queue !== true && !opts?.autonomyPolicy && !opts?.desktop,
      autonomy_policy: opts?.autonomyPolicy,
    };
    if (opts?.attachmentIds && opts.attachmentIds.length > 0) {
      body.attachment_ids = opts.attachmentIds;
    }
    const source = opts?.desktop?.binding;
    const mirror = source && {
      resource: {
        backend_identity: source.resource.backendIdentity,
        workspace_id: source.resource.workspaceId,
        runtime_id: source.resource.runtimeId,
        uid: source.resource.uid,
        display_id: source.resource.displayId ?? 0,
      },
      source: { kind: source.source.kind, source_id: source.source.sourceId },
      generation: source.generation,
      native_epoch: source.nativeEpoch,
      primary: source.primary,
    };
    const raw = await this.fetch<unknown>(`/api/chat/sessions/${sessionId}/messages`, {
      method: "POST",
      signal: opts?.desktop?.signal,
      headers: source
        ? workspaceHeaders(source.resource.workspaceId)
        : opts?.workspaceId
          ? workspaceHeaders(opts.workspaceId)
          : undefined,
      body: JSON.stringify({
        ...body,
        expected_context: opts?.expectedContext,
        mirror_source: mirror,
        submission_id: opts?.desktop?.submissionId,
      }),
    });
    const parsed = SendChatMessageResponseSchema.safeParse(raw);
    if (!parsed.success) {
      console.error("[api] ← shape mismatch POST /api/chat/sessions/:id/messages", {
        issues: parsed.error.issues,
      });
      throw new ApiError("Send message response invalid", 0, raw);
    }
    return parsed.data;
  }

  async continueChatTask(
    sessionId: string,
    taskId: string,
  ): Promise<ContinueChatTaskResponse> {
    const raw = await this.fetch<unknown>(
      `/api/chat/sessions/${sessionId}/tasks/${taskId}/continue`,
      { method: "POST" },
    );
    const parsed = ContinueChatTaskResponseSchema.safeParse(raw);
    if (!parsed.success) {
      console.error("[api] ← shape mismatch POST /api/chat/sessions/:id/tasks/:taskId/continue", {
        issues: parsed.error.issues,
      });
      throw new ApiError("Continue chat task response invalid", 0, raw);
    }
    return parsed.data;
  }

  async getPendingChatTask(
    sessionId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<ChatPendingTask> {
    const raw = await this.fetch<unknown>(
      `/api/chat/sessions/${sessionId}/pending-task`,
      { signal: opts?.signal },
    );
    return parseWithFallback(
      raw,
      ChatPendingTaskSchema,
      EMPTY_CHAT_PENDING_TASK,
      { endpoint: "GET /api/chat/sessions/:id/pending-task" },
    );
  }

  async markChatSessionRead(sessionId: string): Promise<void> {
    await this.fetch<void>(
      `/api/chat/sessions/${sessionId}/read`,
      { method: "POST" },
    );
  }

  async prioritizeChatMessage(ws: string, session: string, task: string) {
    const schema = z.object({ task_id: z.string().min(1), active_task_id: z.string().min(1).optional() });
    const result = await this.fetchValidatedWith<z.infer<typeof schema> | null>(
      "/api/chat/sessions/" +
        encodeURIComponent(session) +
        "/queued-tasks/" +
        encodeURIComponent(task) +
        "/prioritize",
      schema,
      null,
      { method: "POST", headers: workspaceHeaders(ws) },
      { redactPayload: true },
    );
    if (!result || result.task_id !== task || result.active_task_id === task)
      throw new ApiError("Unconfirmed queue change", 0, null);
    return result;
  }

  async clearChatQueue(ws: string, session: string) {
    await this.fetch<void>("/api/chat/sessions/" + encodeURIComponent(session) + "/queued-tasks", {
      method: "DELETE",
      headers: workspaceHeaders(ws),
    });
  }

  async cancelChatTask(ws: string, session: string, task: string, action?: "edit" | "remove") {
    const query = action
      ? "?" +
        new URLSearchParams({
          expected_status: "queued",
          chat_session_id: session,
          queue_action: action,
        }).toString()
      : "";
    const schema = z.object({
      id: z.string(),
      chat_session_id: z.string().optional(),
      status: z.string(),
      cancelled_chat_message: z
        .object({
          chat_session_id: z.string(),
          message_id: z.string(),
          content: z.string(),
          restore_to_input: z.boolean().default(false),
          attachments: z.array(AttachmentSchema).optional(),
        })
        .nullish(),
    });
    const result = await this.fetchValidatedWith<z.infer<typeof schema> | null>(
      "/api/tasks/" + encodeURIComponent(task) + "/cancel" + query,
      schema,
      null,
      {
        method: "POST",
        headers: { ...workspaceHeaders(ws), "X-Client-Capabilities": "chat-draft-restore-v1" },
      },
      { redactPayload: true },
    );
    if (
      !result ||
      result.id !== task ||
      result.status !== "cancelled" ||
      (result.chat_session_id && result.chat_session_id !== session) ||
      (result.cancelled_chat_message && result.cancelled_chat_message.chat_session_id !== session)
    ) {
      throw new ApiError("Unconfirmed cancellation", 0, null);
    }
    return result.cancelled_chat_message;
  }

  async listChatDraftRestores(ws: string, session: string, signal?: AbortSignal) {
    const schema = z.object({
      restores: z.array(
        z.object({
          id: z.string().min(1),
          chat_session_id: z.string(),
          content: z.string(),
          task_id: z.string().optional(),
          attachments: z.array(AttachmentSchema).optional(),
        }),
      ),
    });
    try {
      const result = await this.fetchValidated<z.infer<typeof schema> | null>(
        "/api/chat/sessions/" + encodeURIComponent(session) + "/draft-restores",
        schema,
        null,
        { headers: workspaceHeaders(ws), signal, redactPayload: true },
      );
      if (
        !result ||
        result.restores.some(
          (row) =>
            row.chat_session_id !== session ||
            row.attachments?.some(
              (file) =>
                file.workspace_id !== ws ||
                file.chat_message_id ||
                (file.chat_session_id && file.chat_session_id !== session),
            ),
        )
      ) {
        throw new ApiError("Invalid draft restore", 0, null);
      }
      return result.restores;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return [];
      throw err;
    }
  }

  async consumeChatDraftRestore(ws: string, session: string, id: string) {
    await this.fetch<void>(
      "/api/chat/sessions/" + encodeURIComponent(session) + "/draft-restores/" + encodeURIComponent(id),
      { method: "DELETE", headers: workspaceHeaders(ws) },
    );
  }

  async cancelTaskById(taskId: string): Promise<void> {
    await this.fetch<void>(`/api/tasks/${taskId}/cancel`, { method: "POST" });
  }

  /** Live execution timeline for a task — used by the chat screen to
   *  render the "thinking → tool_use → tool_result → final text" trace
   *  beneath an in-flight assistant bubble. `task:message` WS events
   *  append to the same cache key in real time (see
   *  use-chat-session-realtime.ts). */
  async listTaskMessages(
    taskId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<TaskMessagePayload[]> {
    return this.fetchValidated(
      `/api/tasks/${taskId}/messages`,
      TaskMessageListSchema,
      EMPTY_TASK_MESSAGE_LIST,
      { ...opts, endpoint: "GET /api/tasks/:id/messages" },
    );
  }

  // --- Pins ---
  //
  // Pin metadata only — title / status / icon for each row come from
  // `issueDetailOptions` / `projectDetailOptions` on the consumer side.
  // Endpoints mirror packages/core/api/client.ts:1551-1572.

  async listPins(opts?: { signal?: AbortSignal }): Promise<PinnedItem[]> {
    return this.fetchValidated(
      "/api/pins",
      PinListSchema,
      EMPTY_PIN_LIST,
      { ...opts, endpoint: "listPins" },
    );
  }

  async createPin(data: {
    item_type: PinnedItemType;
    item_id: string;
  }): Promise<PinnedItem> {
    return this.fetchValidatedWith(
      "/api/pins",
      PinnedItemSchema,
      // Mirror EMPTY_PIN_LIST element shape — onSuccess uses the returned
      // pin's id/position so a stub with empty id is detectable downstream.
      {
        id: "",
        workspace_id: "",
        user_id: "",
        item_type: data.item_type,
        item_id: data.item_id,
        position: 0,
        created_at: "",
      },
      { method: "POST", body: JSON.stringify(data) },
      { endpoint: "createPin" },
    );
  }

  async deletePin(itemType: PinnedItemType, itemId: string): Promise<void> {
    await this.fetch<void>(`/api/pins/${itemType}/${itemId}`, {
      method: "DELETE",
    });
  }

  async reorderPins(data: ReorderPinsRequest): Promise<void> {
    await this.fetch<void>("/api/pins/reorder", {
      method: "PUT",
      body: JSON.stringify(data),
    });
  }

  // --- File Upload ---

  /**
   * Multipart-stream a file to `/api/upload-file`. Mirrors the web
   * implementation in `packages/core/api/client.ts:uploadFile` but with the
   * RN-shaped `FileAsset` instead of a browser `File`. The fetch FormData
   * polyfill recognises `{ uri, name, type }` and reads the file off disk.
   *
   * `opts.issueId` / `opts.commentId` link the attachment record. Pass
   * `issueId` when uploading from a comment composer / reply input; leave
   * both empty when uploading from a not-yet-created issue (the attachment
   * is hooked to the issue once it's created — same flow as web).
   *
   * Does NOT use `this.fetch` because:
   *   - FormData must not have a `Content-Type` header preset (the browser /
   *     RN fetch needs to set the multipart boundary itself).
   *   - `this.fetch` hard-codes `application/json`.
   *
   * So we re-implement the auth + slug + logging shell inline.
   */
  async uploadFile(
    asset: FileAsset,
    opts?: { issueId?: string; commentId?: string; chatSessionId?: string; signal?: AbortSignal; workspaceId?: string },
  ): Promise<Attachment> {
    const rid = createRequestId();
    const start = Date.now();
    const path = "/api/upload-file";

    const headers: Record<string, string> = {
      // No Content-Type — let fetch set the multipart boundary.
      "X-Client-Platform": "mobile",
      "X-Client-OS": "ios",
      "X-Client-Version": "0.1.0",
      "X-Request-ID": rid,
    };
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
    const slug = getCurrentSlug();
    if (slug) {
      headers["X-Workspace-Slug"] = slug;
      const wsId = getCurrentWorkspaceId();
      if (wsId) headers["X-Workspace-ID"] = wsId;
    }

    const credentialUsed = this.token;
    const sessionEpoch = currentSessionEpoch();
    const formData = new FormData();
    // RN's FormData accepts `{ uri, name, type }` as the file value.
    // `as never` quiets TS (the global FormData type expects `Blob | string`).
    formData.append(
      "file",
      { uri: asset.uri, name: asset.name, type: asset.type } as never,
    );
    if (opts?.issueId) formData.append("issue_id", opts.issueId);
    if (opts?.commentId) formData.append("comment_id", opts.commentId);
    if (opts?.chatSessionId) formData.append("chat_session_id", opts.chatSessionId);

    if (opts?.workspaceId) {
      headers["X-Workspace-ID"] = opts.workspaceId;
      delete headers["X-Workspace-Slug"];
    }
    console.log(`[api] → POST ${path}`, { rid });

    const res = await fetch(`${API_URL}${path}`, {
      method: "POST",
      headers,
      body: formData,
      signal: opts?.signal,
    });
    const duration = Date.now() - start;

    if (!res.ok) {
      if (res.status === 401) this.handleUnauthorized(credentialUsed, sessionEpoch);
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      const message =
        (body && typeof body === "object" && "message" in body
          ? String((body as { message: unknown }).message)
          : null) ?? `Upload failed: ${res.status}`;
      console.error(`[api] ← ${res.status} ${path}`, {
        rid,
        duration: `${duration}ms`,
        error: message,
      });
      throw new ApiError(message, res.status, body);
    }

    console.log(`[api] ← ${res.status} ${path}`, {
      rid,
      duration: `${duration}ms`,
    });

    // Strict validation: parseWithFallback's silent-fallback pattern doesn't
    // fit here — an attachment without a `url` would be inserted into the
    // user's text as `![](undefined)`. Throw on shape mismatch so the
    // caller's Alert path fires instead of letting a broken link land in
    // the editor.
    const json: unknown = await res.json();
    const parsed = AttachmentSchema.safeParse(json);
    if (!parsed.success) {
      console.error(`[api] ← shape mismatch ${path}`, {
        rid,
        error: parsed.error.message,
      });
      throw new ApiError("Upload response invalid", res.status, json);
    }
    return parsed.data;
  }
}

export { MAX_FILE_SIZE };

export const api = new ApiClient();
