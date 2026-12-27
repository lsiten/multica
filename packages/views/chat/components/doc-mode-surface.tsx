"use client";

import { chatViewId, useChatTabId } from "./chat-view-scope";
import { AlertTriangle, Check, X, GitCompare, Loader2, Pencil, MessageSquareQuote, MessageSquarePlus, Code2, Eye, Users } from "@multica/ui/icons";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@multica/ui/components/ui/button";
import {
  useDocModeStore,
  selectActiveDocument,
  selectWorking,
  selectDiffView,
  documentDraftKey,
  useDocumentCurrentContent,
  type DocumentReferenceInput,
  type DocumentCommentAnchor,
  useDocumentCommentDraftStore,
  documentCommentScopeKey,
  legacyDocumentDraftKey,
} from "@multica/core/chat";
import { chatSessionFilesOptions } from "@multica/core/chat/queries";
import {
  useDocumentContentVersions,
  useDeleteDocumentContentVersion,
  useRecordDocumentContentVersion,
  useRollbackDocumentContentVersion,
} from "@multica/core/chat/document-content-version-queries";
import { DocVersionHistory } from "./doc-version-history";
import { DocumentDockTitle } from "./document-dock-title";
import { useChatIssueCollaboration } from "./use-chat-issue-collaboration";
import { DocumentOutline } from "./document-outline";
import { useDocumentReadingPosition } from "./use-document-reading-position";
import { useWorkspaceFileDocumentIdentity } from "./use-workspace-file-document-identity";
import { useWorkspaceFileFullContent } from "./use-workspace-file-full-content";
import { WorkspaceDownloadButton } from "./workspace-download-button";
import { WorkspaceSearchSource } from "./workspace-search-source";
import type { DocumentRef, DocumentTextLocation } from "@multica/core/chat";
import { useDocSelectionBubble } from "./document-selection-bubble";
import { DocumentCommentsPanel } from "./document-comments-panel";
import {
  useDocumentAutosave,
  type DocumentSaveStatus,
} from "./use-document-autosave";
import { RichContent } from "../../rich-content";
import { Attachment } from "../../editor/attachment";
import { useLocale, useT } from "../../i18n";
import { useNavigationGuard } from "../../navigation";
import { confirmNavigation } from "../../platform/navigation-confirmation";
import { requestReviewPage } from "../../platform/local-review-pages";
import { readWarmWorkspaceFilePreview } from "../../platform/workspace-review-metadata";
import { WORKSPACE_REVIEW_PREVIEW_LIMIT } from "../../platform/workspace-review-peer-channel";
import { saveWorkspaceFileDocument } from "./save-workspace-file-document";
import { WorkspaceDownloadError } from "../../platform/workspace-download";
import { api } from "@multica/core/api";
import { WORKSPACE_ITEM_CAPABILITY, WORKSPACE_REVIEW_PEER_CAPABILITY, WORKSPACE_REVIEW_PREVIEW_CAPABILITY, WORKSPACE_REVIEW_PREVIEW_RANGES_CAPABILITY } from "@multica/core/api/workspace-item";
import { useWorkspaceRuntimeCatalog } from "../../platform/use-workspace-runtime-catalog";
import { useLocalDaemonStatus } from "../../platform/use-local-daemon-status";
import { selectRegisteredDownloadRuntime, type WorkspaceDownloadSource } from "@multica/core/api/workspace-download";
import { useAuthStore } from "@multica/core/auth";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import { Alert, AlertDescription } from "@multica/ui/components/ui/alert";
import { Input } from "@multica/ui/components/ui/input";
import { CodeBlockStatic } from "../../editor/code-block-static";
import { CodeMirrorEditor, ContentEditor } from "../../editor";
import { languageForPath } from "../../common/task-transcript/diff-highlight";
import type { Attachment as AttachmentRecord } from "@multica/core/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import {
  mergeDocumentVersions,
  renderMergedDocument,
} from "./document-merge";

// A ref with an empty id keeps the content-versions hooks disabled (see their
// `enabled: !!ref.id` guard) so they can be called unconditionally even when no
// document is open — that is what lets the early return below obey the rules
// of hooks.
const EMPTY_DOC = { kind: "issue" as const, id: "" };

function documentCounts(content: string): {
  readonly words: number;
  readonly characters: number;
} {
  const normalized = content.trim();
  const words = normalized
    ? normalized.match(/[\p{L}\p{N}_]+|[\u3400-\u9fff]/gu)?.length ?? 0
    : 0;
  return { words, characters: [...content].length };
}

export function DocModeSurface({ wsId, sessionId, onAddToChat }: { wsId: string; sessionId: string; onAddToChat?: (input: DocumentReferenceInput) => void }) {
  const { t } = useT("chat");
  const queryClient = useQueryClient();
  const viewId = chatViewId(sessionId, useChatTabId());
  const doc = useDocModeStore(selectActiveDocument(viewId));
  const requestedLocation = useDocModeStore((state) => state.locationBySession[viewId]);
  const clearLocation = useDocModeStore((state) => state.clearLocation);
  const working = useDocModeStore(selectWorking(viewId));
  const diffView = useDocModeStore(selectDiffView(viewId));
  const closeDoc = useDocModeStore((s) => s.closeDoc);
  const setDiffView = useDocModeStore((s) => s.setDiffView);
  const setDocumentDraft = useDocModeStore((s) => s.setDocumentDraft);
  const clearDocumentDraft = useDocModeStore((s) => s.clearDocumentDraft);
  const record = useRecordDocumentContentVersion(wsId);
  const deleteVersion = useDeleteDocumentContentVersion(wsId);
  const user = useAuthStore((s) => s.user);
  const { data: members = [] } = useQuery(memberListOptions(wsId));
  const { data: agents = [] } = useQuery(agentListOptions(wsId));
  const actorLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    for (const member of members) labels[member.user_id] = member.name;
    for (const agent of agents) labels[agent.id] = agent.name;
    return labels;
  }, [agents, members]);
  const [editing, setEditing] = useState(false);
  const [outlineVisible, setOutlineVisible] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const sourceContainer = useRef<HTMLDivElement>(null);
  const [edited, setEdited] = useState("");
  const [editBase, setEditBase] = useState<{ readonly content: string; readonly revision: number; readonly contentType: string } | null>(null);
  const [workspaceEditing, setWorkspaceEditing] = useState(false);
  const [workspaceEdited, setWorkspaceEdited] = useState("");
  const [workspaceEditBase, setWorkspaceEditBase] = useState("");
  const [workspaceSaveError, setWorkspaceSaveError] = useState<string | null>(null);
  const [workspaceSaving, setWorkspaceSaving] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [mergeChoices, setMergeChoices] = useState<Readonly<Record<string, "local" | "remote">>>({});
  const [mergeSaving, setMergeSaving] = useState(false);
  const [mergeError, setMergeError] = useState(false);
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [checkpointNote, setCheckpointNote] = useState("");
  const [cursor, setCursor] = useState({ line: 1, column: 1 });

  const documentDraftId = doc ? documentDraftKey(doc) : null;
  const documentIdentity = `${doc?.sessionId ?? sessionId}:${documentDraftId ?? "none"}`;
  const activeDocumentIdentity = useRef(documentIdentity);
  activeDocumentIdentity.current = documentIdentity;
  const restoredDocument = useRef<{ readonly document: DocumentRef | null; readonly sessionId: string } | null>(null);
  useEffect(() => {
    const previous = restoredDocument.current;
    restoredDocument.current = { document: doc, sessionId };
    if (previous?.sessionId === sessionId && previous.document && doc) {
      if (documentDraftKey(previous.document) === documentDraftKey(doc)) return;
      if (previous.document.kind === "workspace_file" && !previous.document.fileId && doc.fileId
        && legacyDocumentDraftKey(previous.document) === legacyDocumentDraftKey(doc)
        && previous.document.runtimeId === doc.runtimeId && previous.document.workDir === doc.workDir) return;
    }
    // Restore a durable draft before the next document's queries settle.
    const draft = documentDraftId
      ? useDocModeStore.getState().draftsByDocument[documentDraftId]
      : undefined;
    setEditing(draft?.kind === "version");
    setEdited(draft?.kind === "version" ? draft.content : "");
    setEditBase(draft?.kind === "version" ? {
      content: draft.baseContent,
      revision: draft.baseRevision,
      contentType: draft.contentType,
    } : null);
    setWorkspaceEditing(draft?.kind === "workspace_file");
    setWorkspaceEdited(draft?.kind === "workspace_file" ? draft.content : "");
    setWorkspaceEditBase(draft?.kind === "workspace_file" ? draft.baseContent : "");
    setWorkspaceSaveError(null);
    setConflictOpen(false);
    setMergeChoices({});
    setMergeError(false);
    setCursor({ line: 1, column: 1 });
  }, [documentDraftId, documentIdentity, doc, sessionId]);

  const workspaceDirty = workspaceEditing && workspaceEdited !== workspaceEditBase;
  const versionDirty = editing && edited !== editBase?.content;
  const documentPending = workspaceSaving || mergeSaving;
  useNavigationGuard(
    useCallback(() => {
      if (documentPending) return false;
      if (!workspaceDirty && !versionDirty) return true;
      return confirmNavigation({
        message: t(($) => $.doc_mode.leave_confirm),
        cancelLabel: t(($) => $.doc_mode.keep_editing),
        confirmLabel: t(($) => $.doc_mode.close_keep_draft),
      });
    }, [documentPending, t, versionDirty, workspaceDirty]),
    workspaceDirty || versionDirty || documentPending,
  );

  // Hooks must run unconditionally; the empty id disables the queries below.
  const activeRef = doc ?? EMPTY_DOC;
  const isTextAttachment = doc?.kind === "attachment" && (
    doc.contentType?.startsWith("text/") ||
    /\.(md|mdx|txt|json|ya?ml|csv|log|py|ts|tsx|js|jsx|go|rs|java|css|html)$/i.test(doc.label ?? "")
  );
  const current = useDocumentCurrentContent(wsId, activeRef, { loadAttachments: !isTextAttachment || diffView });
  const collaboration = useChatIssueCollaboration(
    wsId, viewId, user?.id, doc?.kind === "issue" && (!doc.sessionId || doc.sessionId === sessionId) && !current.isError,
  );
  const versions = useDocumentContentVersions(wsId, activeRef, { loadAttachments: diffView, enabled: diffView });
  const attachmentTextContent = useQuery({
    queryKey: ["attachment-text-content", wsId, doc?.id],
    queryFn: ({ signal }) => api.getAttachmentTextContent(doc!.id, undefined, signal),
    enabled: isTextAttachment && !diffView,
    staleTime: 60_000,
    retry: false,
  });
  const readingScope = JSON.stringify([wsId, viewId, documentDraftId]);
  const legacyReadingScope = doc?.fileId ? JSON.stringify([wsId, sessionId, legacyDocumentDraftKey(doc)]) : undefined;
  const readingContainer = useDocumentReadingPosition(readingScope, !editing && (isTextAttachment ? !!attachmentTextContent.data : !!current.data), legacyReadingScope);
  const openComments = () => {
    setCommentsOpen(true);
    setOutlineVisible(false);
    setDiffView(viewId, false);
  };
  const addComment = (anchor: DocumentCommentAnchor) => {
    if (!doc) return;
    const scope = documentCommentScopeKey(wsId, doc);
    const content = useDocumentCommentDraftStore.getState().drafts[scope]?.content ?? "";
    useDocumentCommentDraftStore.getState().setDraft(scope, { content, anchor: { ...anchor, revision: doc.kind === "workspace_file" ? undefined : current.data?.revision } });
    openComments();
  };
  const rollback = useRollbackDocumentContentVersion(wsId);
  const { data: sessionFiles, isPending: sessionFilesPending } = useQuery({
    ...chatSessionFilesOptions(wsId, doc?.sessionId ?? "", doc?.projectId, doc?.kind === "attachment"),
  });
  const attachmentRecord = doc?.kind === "attachment"
    ? [...(sessionFiles?.attachments ?? []), ...(sessionFiles?.project_attachments ?? [])].find(
        (attachment) => attachment.id === doc.id,
      )
    : undefined;
  const workspaceTask = doc?.kind === "workspace_file"
    ? [...(sessionFiles?.project_tasks ?? []), ...(sessionFiles?.tasks ?? [])].find((task) => task.id === doc.taskId && task.work_dir)
    : undefined;
  const projectDirectory = doc?.kind === "workspace_file" && doc.projectResourceId
    ? sessionFiles?.directories?.find((directory) => directory.project_resource_id === doc.projectResourceId)
    : undefined;
  const workspacePath = projectDirectory?.path ?? workspaceTask?.work_dir ?? doc?.workDir;
  const workspaceRuntimeId = projectDirectory?.runtime_id ?? workspaceTask?.runtime_id ?? doc?.runtimeId;
  const workspaceRequest = useMemo(() =>
    doc?.kind === "workspace_file" &&
    workspacePath &&
    workspaceRuntimeId &&
    (doc.taskId || doc.projectResourceId) &&
    doc.relativePath
      ? {
          task_id: doc.taskId ?? "",
          project_resource_id: doc.projectResourceId,
          workspace_id: wsId,
          runtime_id: workspaceRuntimeId,
          path: workspacePath,
          action: "file_content" as const,
          file_id: doc.fileId,
          relative_path: doc.relativePath,
          offset: 0,
          // Keep the client request within the API relay's bounded page size.
          // The daemon can read larger pages locally, but a disconnected or
          // older desktop falls back to /api/local-reviews/execute, whose
          // contract caps file_content pages at 64 KiB.
          limit: 64 * 1024,
        }
      : null,
    [doc?.kind, doc?.fileId, doc?.taskId, doc?.projectResourceId, doc?.relativePath, workspacePath, workspaceRuntimeId, wsId],
  );
  const workspaceFileKey = useMemo(
    () => [wsId, { accountId: user?.id, sessionId, documentSessionId: doc?.sessionId, documentId: doc?.id }, workspaceRequest] as const,
    [wsId, user?.id, sessionId, doc?.sessionId, doc?.id, workspaceRequest],
  );
  const previewKeyFor = useCallback((request: typeof workspaceRequest) => {
    const [workspace, documentContext] = workspaceFileKey;
    const context = documentContext.accountId && request?.project_resource_id && request.file_id
      ? { accountId: documentContext.accountId }
      : documentContext;
    return ["chat-workspace-file-content", workspace, context, request] as const;
  }, [workspaceFileKey]);
  const workspacePreviewPrefix = useMemo(() => previewKeyFor(workspaceRequest), [previewKeyFor, workspaceRequest]);
  const searchLocation = requestedLocation?.documentKey === documentDraftId ? requestedLocation : undefined;
  const searchWindow = searchLocation?.window;
  const previewEnd = searchLocation ? searchLocation.offset + searchLocation.text.length : undefined;
  const workspacePreviewKey = [...workspacePreviewPrefix, searchWindow ?? previewEnd] as const;
  const activeWorkspaceFileKey = useRef<typeof workspaceFileKey | null>(null);
  useLayoutEffect(() => {
    activeWorkspaceFileKey.current = workspaceFileKey;
    return () => { activeWorkspaceFileKey.current = null; };
  }, [workspaceFileKey]);
  const { runtimes, pending: runtimeMetadataPending } = useWorkspaceRuntimeCatalog(wsId, !!workspaceRequest && !!user && !searchWindow);
  const runtime = runtimes?.find(({ id }) => id === workspaceRuntimeId);
  const daemon = useLocalDaemonStatus();
  const taskDirectory = !!workspaceRequest?.task_id && !workspaceRequest.project_resource_id;
  const preferLocal = taskDirectory && daemon.running && !!daemon.daemonId && runtime?.daemon_id === daemon.daemonId;
  const runtimeCapabilities = runtime?.metadata.capabilities;
  const canUseWarmPreview = runtime?.status === "online" && Array.isArray(runtimeCapabilities) &&
    runtimeCapabilities.includes(WORKSPACE_REVIEW_PREVIEW_CAPABILITY) && runtimeCapabilities.includes(WORKSPACE_ITEM_CAPABILITY);
  const registeredDownload = doc?.projectResourceId && user?.id && workspaceRuntimeId
    ? { userId: user.id, workspaceId: wsId, runtimeId: workspaceRuntimeId, daemonId: projectDirectory?.daemon_id }
    : undefined;
  const peerDownloadRuntimeId = (registeredDownload && selectRegisteredDownloadRuntime(
    registeredDownload, runtimes, { revision: true },
  )) ?? (Array.isArray(runtimeCapabilities) && runtimeCapabilities.includes("workspace-transfer-download-v1") ? workspaceRuntimeId : undefined);
  const workspaceContent = useQuery({
    queryKey: workspacePreviewKey,
    meta: { workspaceDirectory: workspaceRequest },
    queryFn: async ({ signal }) => {
      // Let a same-commit observer remount cancel the first read before it reaches the runtime.
      await Promise.resolve();
      signal.throwIfAborted();
      if (!workspaceRequest) throw new Error("workspace file reference is incomplete");
      const selection = {
        workspaceId: wsId, runtimeId: workspaceRequest.runtime_id, taskId: workspaceRequest.task_id || undefined,
        projectResourceId: workspaceRequest.project_resource_id, root: workspaceRequest.path,
        path: workspaceRequest.relative_path, fileId: workspaceRequest.file_id, directoryId: doc?.directoryId, preferLocal,
      };
      if (searchWindow) {
        const preview = await readWarmWorkspaceFilePreview({ ...selection, previewWindow: searchWindow, waitForPeer: true }, signal);
        if (preview?.kind !== "preview") throw new Error("Workspace search preview is unavailable");
        return preview.page;
      }
      const previewRange = previewEnd !== undefined && previewEnd <= workspaceRequest.limit && !preferLocal &&
        Array.isArray(runtimeCapabilities) && runtimeCapabilities.includes(WORKSPACE_REVIEW_PREVIEW_RANGES_CAPABILITY)
        ? { through: previewEnd, byteBudget: workspaceRequest.limit }
        : undefined;
      if (canUseWarmPreview && (previewRange || previewEnd === undefined || previewEnd <= WORKSPACE_REVIEW_PREVIEW_LIMIT)) {
        const preview = await readWarmWorkspaceFilePreview({
          ...selection, previewRange,
          waitForPeer: runtimeCapabilities.includes(WORKSPACE_REVIEW_PEER_CAPABILITY),
        }, signal, ({ file_id }) => {
          if (!workspaceRequest.project_resource_id || workspaceRequest.file_id) return undefined;
          const key = [...previewKeyFor({ ...workspaceRequest, file_id }), previewEnd];
          if (queryClient.getQueryState(key)?.isInvalidated) return undefined;
          const page = queryClient.getQueryData<Awaited<ReturnType<typeof requestReviewPage>>>(key);
          return page && "content" in page && !("version_id" in page) &&
            (previewEnd === undefined || !page.content.has_more || page.content.text.length >= previewEnd) ? page : undefined;
        });
        signal.throwIfAborted();
        if (preview?.kind === "preview") {
          const { page } = preview;
          if (previewEnd === undefined || !page.content.has_more || page.content.text.length >= previewEnd) return page;
          return requestReviewPage({ ...workspaceRequest, file_id: page.file_id, snapshot_id: page.content_revision }, signal);
        }
        if (preview?.kind === "identity") {
          return requestReviewPage({ ...workspaceRequest, file_id: preview.fileId, snapshot_id: preview.revision }, signal);
        }
      }
      return requestReviewPage(workspaceRequest, signal);
    },
    enabled: !!workspaceRequest && !runtimeMetadataPending && !(taskDirectory && canUseWarmPreview && daemon.checking),
    staleTime: 60_000,
    retry: false,
  });
  const workspaceContentPage =
    workspaceRequest &&
    workspaceContent.data &&
    "content" in workspaceContent.data &&
    !("version_id" in workspaceContent.data) &&
    (workspaceRequest.file_id ? workspaceContent.data.file_id === workspaceRequest.file_id : workspaceContent.data.path === workspaceRequest.relative_path)
      ? workspaceContent.data
      : null;
  const rememberWorkspacePreview = useCallback((fileId: string | undefined, end: number | undefined) => {
    if (!workspaceRequest || !workspaceContentPage) return;
    if (queryClient.getQueryState([...workspacePreviewPrefix, searchWindow ?? previewEnd])?.isInvalidated) return;
    const key = [...previewKeyFor({ ...workspaceRequest, file_id: fileId }), searchWindow ?? end];
    const updatedAt = workspaceContent.dataUpdatedAt;
    if ((queryClient.getQueryState(key)?.dataUpdatedAt ?? 0) < updatedAt) {
      queryClient.setQueryData(key, workspaceContentPage, { updatedAt });
    }
  }, [previewEnd, previewKeyFor, queryClient, searchWindow, workspaceContent.dataUpdatedAt, workspaceContentPage, workspacePreviewPrefix, workspaceRequest]);
  const seedIdentifiedPreview = useCallback((fileId: string) => {
    rememberWorkspacePreview(fileId, previewEnd);
  }, [rememberWorkspacePreview, previewEnd]);
  useWorkspaceFileDocumentIdentity({ workspaceId: wsId, document: doc, page: workspaceContent.isFetching || workspaceContent.isError ? null : workspaceContentPage, editing: workspaceEditing || workspaceSaving, onWillAdopt: seedIdentifiedPreview });
  const workspaceIdentityAmbiguous = !doc?.fileId && workspaceContentPage && "file_identity_ambiguous" in workspaceContentPage && workspaceContentPage.file_identity_ambiguous === true;
  const workspacePreview = workspaceIdentityAmbiguous ? null : workspaceContentPage;
  const workspaceFullContent = useWorkspaceFileFullContent(workspaceFileKey, workspaceRequest, searchWindow ? null : workspacePreview, peerDownloadRuntimeId);
  const workspaceContentText =
    !searchWindow && workspacePreview && !workspacePreview.content.has_more
      ? workspacePreview.content.text
      : null;
  const workspaceReadableContent = workspaceContent.isFetching || workspaceContent.isError
    ? null
    : workspaceFullContent.data ?? workspaceContentText;

  const loadFullWorkspaceContent = useCallback(async () => {
    if (workspaceFullContent.isError && !peerDownloadRuntimeId) {
      const refreshed = await workspaceContent.refetch();
      const next = refreshed.data;
      if (activeWorkspaceFileKey.current !== workspaceFileKey || refreshed.isError || !next ||
        !("content_revision" in next) || next.content_revision !== workspacePreview?.content_revision) return;
    }
    await workspaceFullContent.refetch({ cancelRefetch: false });
  }, [peerDownloadRuntimeId, workspaceContent, workspaceFileKey, workspaceFullContent, workspacePreview?.content_revision]);

  const openWorkspaceEdit = useCallback(() => {
    if (workspaceReadableContent === null) return;
    const draft = doc ? useDocModeStore.getState().draftsByDocument[documentDraftKey(doc)] : undefined;
    setWorkspaceEdited(draft?.kind === "workspace_file" ? draft.content : workspaceReadableContent);
    setWorkspaceEditBase(draft?.kind === "workspace_file" ? draft.baseContent : workspaceReadableContent);
    setWorkspaceSaveError(null);
    setWorkspaceEditing(true);
  }, [workspaceReadableContent, doc]);

  const updateWorkspaceDraft = useCallback((content: string) => {
    setWorkspaceEdited(content);
    if (!doc || doc.kind !== "workspace_file") return;
    setDocumentDraft(doc, {
      kind: "workspace_file",
      content,
      baseContent: workspaceEditBase,
    });
  }, [doc, setDocumentDraft, workspaceEditBase]);

  const saveWorkspaceEdit = useCallback(async () => {
    if (workspaceSaving || !doc || doc.kind !== "workspace_file" || !workspacePath || !workspaceRuntimeId || !workspaceRequest) return;
    if (workspaceIdentityAmbiguous) { setWorkspaceSaveError("changed_reload"); return; }
    setWorkspaceSaving(true);
    setWorkspaceSaveError(null);
    try {
      const result = await saveWorkspaceFileDocument({ document: doc, request: {
        task_id: workspaceRequest.task_id,
        workspace_id: workspaceRequest.workspace_id,
        runtime_id: workspaceRequest.runtime_id,
        path: workspaceRequest.path,
        target: "HEAD",
        relative_path: workspaceRequest.relative_path,
        file_id: workspaceRequest.file_id,
        action: "merge_edit",
        edit_base: workspaceEditBase,
        edit_new: workspaceEdited,
      } });
      if (activeDocumentIdentity.current !== documentIdentity) return;
      void queryClient.invalidateQueries({ queryKey: workspacePreviewPrefix, refetchType: "none" });
      if (result.kind === "conflict") {
        setWorkspaceSaveError("changed_reload");
        await workspaceContent.refetch();
        return;
      }
      if (result.kind === "continued") {
        setWorkspaceEdited(result.content);
        setWorkspaceEditBase(result.baseContent);
      } else {
        setWorkspaceEditing(false);
        setWorkspaceEdited("");
        setWorkspaceEditBase("");
      }
      await workspaceContent.refetch();
    } catch {
      if (activeDocumentIdentity.current === documentIdentity) setWorkspaceSaveError("save_failed");
    } finally {
      setWorkspaceSaving(false);
    }
  }, [doc, documentIdentity, queryClient, workspacePreviewPrefix, workspacePath, workspaceRequest, workspaceRuntimeId, workspaceContent, workspaceEditBase, workspaceEdited, workspaceIdentityAmbiguous, workspaceSaving]);

  const openEdit = useCallback(() => {
    const revision = current.data?.owner_revision;
    if (current.data?.content == null || !revision) return;
    const editSnapshot = {
      content: current.data.content,
      revision,
      contentType: current.data.content_type ?? "text/markdown",
    };
    setEditBase(editSnapshot);
    setEdited(editSnapshot.content);
    setEditing(true);
    setDiffView(viewId, false);
  }, [current.data, setDiffView, viewId]);

  const updateVersionDraft = useCallback((content: string) => {
    setEdited(content);
    if (!doc || !editBase) return;
    setDocumentDraft(doc, {
      kind: "version",
      content,
      baseContent: editBase.content,
      baseRevision: editBase.revision,
      contentType: editBase.contentType,
    });
  }, [doc, editBase, setDocumentDraft]);

  const persistVersion = useCallback(
    async ({
      content,
      revision,
      contentType,
      merge,
      note,
    }: {
      readonly content: string;
      readonly revision: number;
      readonly contentType: string;
      readonly merge: boolean;
      readonly note?: string;
    }) => {
      if (!doc) throw new Error("document unavailable");
      return record.mutateAsync({
        ref: doc,
        input: {
          content_type: contentType,
          content,
          expected_revision: revision,
          merge,
          session_id: sessionId,
          ...(note ? { note } : {}),
        },
      });
    },
    [doc, record, sessionId],
  );
  const openConflict = useCallback(() => {
    setConflictOpen(true);
    void current.refetch();
  }, [current]);
  const autosave = useDocumentAutosave({
    enabled: editing && doc?.kind === "issue" && !!editBase,
    content: edited,
    base: editBase,
    save: persistVersion,
    onBaseChange: setEditBase,
    onSaved: (next) => {
      if (!doc) return;
      clearDocumentDraft(doc);
      setEditBase(next);
    },
    onConflict: openConflict,
  });
  useEffect(() => {
    if (!editing) {
      autosave.resetStatus("saved");
      return;
    }
    const draft = doc ? useDocModeStore.getState().draftsByDocument[documentDraftKey(doc)] : undefined;
    autosave.resetStatus(draft?.kind === "version" ? "dirty" : "saved");
    // The document identity owns this status, not the previous document.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentIdentity, editing]);
  const save = useCallback(() => {
    void autosave.saveNow(true);
  }, [autosave]);
  const createCheckpoint = useCallback(() => {
    setCheckpointNote("");
    setCheckpointOpen(true);
  }, []);
  const finishEditing = useCallback(async () => {
    if (!editing) return;
    const saved = await autosave.saveNow(true);
    if (saved || !versionDirty) {
      setEditing(false);
      setDiffView(viewId, false);
    }
  }, [autosave, editing, viewId, setDiffView, versionDirty]);
  const leaveEditor = useCallback(() => {
    if (versionDirty) void autosave.saveNow(true);
    setEditing(false);
    setDiffView(viewId, false);
  }, [autosave, viewId, setDiffView, versionDirty]);

  useEffect(() => {
    if (!editing) return;
    const onShortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.shiftKey && event.key.toLowerCase() === "h") {
        event.preventDefault();
        setDiffView(viewId, !diffView);
      } else if (event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        createCheckpoint();
      } else if (event.key === "Enter") {
        event.preventDefault();
        void finishEditing();
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [
    createCheckpoint,
    diffView,
    editing,
    finishEditing,
    viewId,
    setDiffView,
  ]);
  const closeDocument = () => {
    setEditing(false);
    setEdited("");
    setEditBase(null);
    setWorkspaceEditing(false);
    setWorkspaceEdited("");
    setWorkspaceEditBase("");
    closeDoc(viewId);
  };
  const latestContent = current.data?.content ?? null;
  const latestRevision = current.data?.owner_revision;
  const latestBase = latestContent !== null && current.data && latestRevision
    ? {
        content: latestContent,
        revision: latestRevision,
        contentType: current.data.content_type ?? editBase?.contentType ?? "text/markdown",
      }
    : null;
  const conflictMerge = editBase && latestBase && conflictOpen
    ? mergeDocumentVersions({
        base: editBase.content,
        local: edited,
        remote: latestBase.content,
      })
    : null;
  const mergedConflictContent = conflictMerge
    ? renderMergedDocument(conflictMerge, mergeChoices)
    : null;
  const unresolvedConflicts = conflictMerge
    ? conflictMerge.segments.filter(
        (segment) => segment.kind === "conflict" && !mergeChoices[segment.id],
      ).length
    : 0;
  useEffect(() => {
    setMergeChoices({});
    setMergeError(false);
    setMergeSaving(false);
  }, [latestBase?.revision]);
  const keepLocalDraft = () => {
    if (!latestBase) return;
    setEditBase(latestBase);
    autosave.rebase(latestBase);
    setConflictOpen(false);
    void autosave.saveNow(true);
  };
  const loadLatestVersion = () => {
    if (!latestBase || !doc) return;
    clearDocumentDraft(doc);
    setEdited(latestBase.content);
    setEditBase(latestBase);
    setConflictOpen(false);
    autosave.resetStatus("saved");
  };
  const saveMergedDraft = async () => {
    if (!latestBase || !mergedConflictContent || !doc) return;
    setMergeSaving(true);
    setMergeError(false);
    try {
      const saved = await persistVersion({
        content: mergedConflictContent,
        revision: latestBase.revision,
        contentType: latestBase.contentType,
        merge: false,
        note: t(($) => $.doc_mode.merge_resolution_note),
      });
      const nextBase = {
        content: mergedConflictContent,
        revision: saved.owner_revision ?? saved.revision,
        contentType: latestBase.contentType,
      };
      setEdited(mergedConflictContent);
      setEditBase(nextBase);
      clearDocumentDraft(doc);
      setConflictOpen(false);
      autosave.resetStatus("saved");
    } catch (error) {
      if (error instanceof Error) setMergeError(true);
      else throw error;
    } finally {
      setMergeSaving(false);
    }
  };
  const conflictDialog = (
    <AlertDialog open={conflictOpen} onOpenChange={setConflictOpen}>
      <AlertDialogContent className="w-[calc(100%-2rem)] !max-w-6xl">
        <AlertDialogHeader>
          <AlertDialogTitle>{t(($) => $.doc_mode.conflict_title)}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(($) => $.doc_mode.merge_conflict_description)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid max-h-[58dvh] gap-3 overflow-y-auto md:grid-cols-3">
          <section className="min-w-0 rounded-md border bg-muted/30 p-3">
            <h3 className="mb-2 text-caption font-medium">{t(($) => $.doc_mode.your_draft)}</h3>
            <pre className="whitespace-pre-wrap break-words font-mono text-caption">{edited}</pre>
          </section>
          <section className="min-w-0 rounded-md border bg-muted/30 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-caption font-medium">{t(($) => $.doc_mode.merge_result)}</h3>
              <span className={`text-caption ${unresolvedConflicts ? "text-warning" : "text-success"}`}>
                {unresolvedConflicts
                  ? t(($) => $.doc_mode.merge_conflicts_remaining, {
                      count: unresolvedConflicts,
                    })
                  : t(($) => $.doc_mode.merge_ready)}
              </span>
            </div>
            {conflictMerge ? (
              <div className="space-y-1 font-mono text-caption">
                {conflictMerge.segments.map((segment) =>
                  segment.kind === "lines" ? (
                    <pre key={segment.id} className="whitespace-pre-wrap break-words">{segment.lines.join("\n")}</pre>
                  ) : (
                    <section
                      key={segment.id}
                      aria-label={t(($) => $.doc_mode.merge_conflict_block)}
                      className="rounded-md border border-warning/40 bg-warning/5 p-2"
                    >
                      <div className="flex items-start gap-1.5 text-warning">
                        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        <span>{t(($) => $.doc_mode.merge_conflict_block)}</span>
                      </div>
                      {mergeChoices[segment.id] ? (
                        <pre className="mt-2 whitespace-pre-wrap break-words">
                          {(mergeChoices[segment.id] === "local" ? segment.local : segment.remote).join("\n")}
                        </pre>
                      ) : (
                        <p className="mt-2 text-muted-foreground">{t(($) => $.doc_mode.merge_choose_side)}</p>
                      )}
                      <div className="mt-2 flex flex-wrap gap-1">
                        <Button
                          size="xs"
                          variant={mergeChoices[segment.id] === "local" ? "secondary" : "outline"}
                          aria-pressed={mergeChoices[segment.id] === "local"}
                          onClick={() => setMergeChoices((current) => ({ ...current, [segment.id]: "local" }))}
                        >
                          {mergeChoices[segment.id] === "local" && <Check aria-hidden="true" />}
                          {t(($) => $.doc_mode.use_local_block)}
                        </Button>
                        <Button
                          size="xs"
                          variant={mergeChoices[segment.id] === "remote" ? "secondary" : "outline"}
                          aria-pressed={mergeChoices[segment.id] === "remote"}
                          onClick={() => setMergeChoices((current) => ({ ...current, [segment.id]: "remote" }))}
                        >
                          {mergeChoices[segment.id] === "remote" && <Check aria-hidden="true" />}
                          {t(($) => $.doc_mode.use_server_block)}
                        </Button>
                      </div>
                    </section>
                  ),
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">{t(($) => $.doc_mode.loading_latest)}</p>
            )}
          </section>
          <section className="min-w-0 rounded-md border bg-muted/30 p-3">
            <h3 className="mb-2 text-caption font-medium">{t(($) => $.doc_mode.latest_version)}</h3>
            <pre className="whitespace-pre-wrap break-words font-mono text-caption">{latestContent ?? t(($) => $.doc_mode.loading_latest)}</pre>
          </section>
        </div>
        {mergeError && (
          <p role="alert" className="text-caption text-destructive">
            {t(($) => $.doc_mode.merge_save_failed)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t(($) => $.doc_mode.keep_editing)}</AlertDialogCancel>
          <Button variant="outline" disabled={!latestBase} onClick={loadLatestVersion}>
            {t(($) => $.doc_mode.load_latest)}
          </Button>
          <Button
            variant="secondary"
            disabled={!mergedConflictContent || unresolvedConflicts > 0 || mergeSaving}
            onClick={() => void saveMergedDraft()}
          >
            {mergeSaving ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <GitCompare aria-hidden="true" />}
            {t(($) => $.doc_mode.save_merged)}
          </Button>
          <AlertDialogAction disabled={!latestBase} onClick={keepLocalDraft}>
            {t(($) => $.doc_mode.keep_my_draft)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  const checkpointDialog = (
    <AlertDialog open={checkpointOpen} onOpenChange={setCheckpointOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(($) => $.doc_mode.checkpoint_title)}</AlertDialogTitle>
          <AlertDialogDescription>{t(($) => $.doc_mode.checkpoint_description)}</AlertDialogDescription>
        </AlertDialogHeader>
        <Input
          autoFocus
          aria-label={t(($) => $.doc_mode.checkpoint_note)}
          value={checkpointNote}
          maxLength={200}
          onChange={(event) => setCheckpointNote(event.target.value)}
          placeholder={t(($) => $.doc_mode.checkpoint_note)}
        />
        <AlertDialogFooter>
          <AlertDialogCancel>{t(($) => $.doc_mode.cancel)}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setCheckpointOpen(false);
              void autosave.saveNow(false, checkpointNote.trim() || undefined);
            }}
          >
            {t(($) => $.doc_mode.save_checkpoint)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  const saveError = autosave.status === "conflict"
    ? "changed_reload"
    : autosave.status === "error"
      ? "save_failed"
      : null;

  if (!doc) return null;

  if (doc.kind === "workspace_file") {
    // The content query only fetches the first page; a truncated file reports
    // has_more, so surface the full size instead of silently cutting the text.
    const fileContent = workspacePreview?.content;
    const fileReference = {
      resource: {
        ...doc, workDir: workspacePath, runtimeId: workspaceRuntimeId,
        fileId: workspacePreview?.file_id ?? doc.fileId,
        directoryId: workspacePreview?.directory_id ?? doc.directoryId,
      },
      contentRevision: workspacePreview?.content_revision,
    };
    const downloadRevision = workspacePreview?.file_id && workspacePreview.file_id === doc.fileId &&
      !("file_identity_ambiguous" in workspacePreview && workspacePreview.file_identity_ambiguous)
      ? workspacePreview.content_revision : undefined;
    const downloadRuntimeId = (registeredDownload && selectRegisteredDownloadRuntime(registeredDownload, runtimes, {
      item: !doc.fileId, revision: !doc.fileId || !!downloadRevision,
    })) ?? workspaceRuntimeId;
    const downloadScope = downloadRuntimeId ? (
      doc.projectResourceId
        ? workspacePath ? { runtime_id: downloadRuntimeId, project_resource_id: doc.projectResourceId, path: workspacePath } : null
        : doc.taskId ? { runtime_id: downloadRuntimeId, task_id: doc.taskId, path: workspacePath } : null
    ) : null;
    const downloadSource: WorkspaceDownloadSource | null = doc.fileId && downloadScope ? { ...downloadScope, file_id: doc.fileId } : null;
    const resolveDownloadSource = !downloadSource && downloadScope && workspaceRequest && !workspaceIdentityAmbiguous
      ? async (signal: AbortSignal): Promise<WorkspaceDownloadSource> => {
        const path = workspaceRequest.relative_path;
        const item = await api.resolveWorkspaceItem(wsId, { ...downloadScope, relative_path: path }, signal);
        if (item.directory || item.path !== path || (doc.directoryId && item.directory_id !== doc.directoryId)) {
          throw new WorkspaceDownloadError("revision_changed");
        }
        if (!item.content_revision) throw new WorkspaceDownloadError("unavailable");
        return { ...downloadScope, file_id: item.file_id, snapshot_id: item.content_revision };
      }
      : undefined;
    const downloadName = (doc.relativePath ?? doc.label)?.split(/[\\/]/).pop() || "File";
    // A restored tab can know the file ID before its directory is available.
    // The first session read would otherwise replace the keyed button and
    // cancel a transfer started against the incomplete scope.
    const resolvingDownloadScope = !!doc.sessionId && sessionFilesPending && (!workspacePath || !downloadRuntimeId);
    return (
      <div ref={sourceContainer} className="@container/document flex h-full flex-col min-h-0">
        <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <DocumentDockTitle document={doc} wsId={wsId} sessionId={sessionId} />
            <DocumentSaveIndicator
              status={workspaceSaving ? "saving" : workspaceDirty ? "dirty" : "saved"}
            />
          </div>
        <div className="flex flex-wrap items-center gap-1">
          {user && !resolvingDownloadScope && <WorkspaceDownloadButton
            key={JSON.stringify([wsId, user.id, documentIdentity, downloadScope, doc.fileId, doc.directoryId, doc.relativePath, downloadName])}
            workspaceId={wsId}
            source={downloadSource && downloadRevision ? { ...downloadSource, snapshot_id: downloadRevision } : downloadSource}
            resolveSource={resolveDownloadSource}
            filename={downloadName}
            size={fileContent?.size}
            onRevisionChanged={() => {
              void queryClient.invalidateQueries({
                queryKey: workspacePreviewPrefix, refetchType: "none",
              });
            }}
          />}
          {workspaceReadableContent !== null && !doc.projectResourceId && (
            <Button variant={workspaceEditing ? "secondary" : "ghost"} size="sm" className="gap-1.5" onClick={openWorkspaceEdit} disabled={workspaceEditing}>
              <Pencil className="h-4 w-4" />
              {t(($) => $.doc_mode.edit)}
            </Button>
          )}
          {onAddToChat && workspaceReadableContent !== null && (
            <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => onAddToChat({ ...fileReference, content: workspaceEditing ? workspaceEdited : workspaceReadableContent, state: workspaceDirty ? "draft" : "saved", extent: "document" })}>
              <MessageSquareQuote className="h-4 w-4" />
              {t(($) => $.doc_mode.add_to_chat)}
            </Button>
          )}
          {user && <Button variant={commentsOpen ? "secondary" : "ghost"} size="sm" onClick={() => commentsOpen ? setCommentsOpen(false) : openComments()}><MessageSquarePlus className="size-4" />{t(($) => $.document_comments.title)}</Button>}
          <Button variant="ghost" size="sm" className="gap-1.5" onClick={closeDocument}>
            <X className="h-4 w-4" />
            {t(($) => $.doc_mode.close)}
          </Button>
        </div>
        </div>
      <div className="relative flex min-h-0 flex-1 overflow-hidden"><div className="min-w-0 flex-1">
      {workspaceEditing ? (
        <DocEdit
          label={doc.relativePath ?? doc.label ?? "File"}
          content={workspaceEdited}
          saving={workspaceSaving}
          error={workspaceSaveError}
          onChange={updateWorkspaceDraft}
          onSave={() => void saveWorkspaceEdit()}
          onCancel={() => {
            setWorkspaceEditing(false);
            setWorkspaceEdited("");
            setWorkspaceEditBase("");
            setWorkspaceSaveError(null);
          }}
          markdown={/\.mdx?$/i.test(doc.relativePath ?? doc.label ?? "")}
          saveLabel={t(($) => $.doc_mode.apply_to_workspace)}
          savingLabel={t(($) => $.doc_mode.saving)}
          doneLabel={t(($) => $.doc_mode.done)}
          changeLabel={t(($) => $.doc_mode.changed_reload)}
          failLabel={t(($) => $.doc_mode.save_failed)}
          saveShortcutLabel={t(($) => $.doc_mode.save_shortcut)}
          onCursorChange={setCursor}
          preserveDraftOnCancel
        />
      ) : (
        <WorkspaceFileBody
          location={searchLocation}
          onClearLocation={() => {
            if (!workspaceContent.isFetching && !workspaceContent.isError) rememberWorkspacePreview(workspaceRequest?.file_id, undefined);
            clearLocation(viewId);
          }}
          readingScope={readingScope}
          legacyReadingScope={legacyReadingScope}
          loading={!workspacePreview && (runtimeMetadataPending || workspaceContent.isFetching || (!!doc.taskId && !sessionFiles && !workspacePath))}
          error={!!workspaceIdentityAmbiguous || workspaceContent.isError || !workspacePath || !workspaceRuntimeId}
          onRetry={() => { void workspaceContent.refetch(); }}
          content={workspaceFullContent.data ?? fileContent?.text ?? null}
          truncated={!searchWindow && workspaceFullContent.data === undefined && (fileContent?.has_more ?? false)}
          total={fileContent?.size ?? 0}
          fullLoading={workspaceFullContent.isFetching}
          previewRefreshing={workspaceContent.isFetching}
          fullError={workspaceFullContent.isError}
          onLoadFull={workspacePreview?.content_revision ? () => void loadFullWorkspaceContent() : undefined}
          label={doc.relativePath ?? doc.label ?? "File"}
          path={doc.relativePath ?? doc.label ?? "File"}
          onAddToChat={onAddToChat ? (selection) => onAddToChat({ ...fileReference, content: selection, state: "saved", extent: "selection" }) : undefined}
          onAddComment={user ? addComment : undefined}
        />
      )}
      </div>
      {commentsOpen && <aside data-chat-inspector className="absolute inset-0 z-10 w-full shrink-0 overflow-hidden border-l bg-card @3xl/document:static @3xl/document:w-80">
        <DocumentCommentsPanel wsId={wsId} resource={doc} actorLabels={actorLabels} sourceContainer={sourceContainer} sourceReady={!workspaceEditing && workspaceReadableContent !== null} sourceVersion={workspaceReadableContent ?? undefined} onClose={() => setCommentsOpen(false)} />
      </aside>}
      </div>
      {conflictDialog}
      </div>
    );
  }

  const isText = isTextAttachment || doc.contentType?.startsWith("text/") || current.data?.content != null;
  const bodyContent = isTextAttachment && attachmentTextContent.data
    ? attachmentTextContent.data.text
    : current.data?.content ?? null;
  const binaryAttachment = doc.kind === "attachment" && !isTextAttachment;
  // Editing is available for an issue's text document (the requirement doc) to
  // any workspace member — mirrors the backend, whose record handler gates on
  // requireUserID only. Workspace-file edits use the separate merge flow above.
  const canEdit = !!user && doc.kind === "issue" && isText && current.data?.content != null && !!current.data.owner_revision;
  const collaborationBlocked = editing || documentPending || record.isPending || conflictOpen || checkpointOpen || collaboration?.hasDraft(doc.id);

  return (
    <div ref={sourceContainer} className="@container/document flex h-full flex-col min-h-0">
      <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <DocumentDockTitle document={doc} wsId={wsId} sessionId={sessionId} />
          <DocumentSaveIndicator
            status={autosave.status}
            lastSavedAt={autosave.lastSavedAt}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {canEdit && (
            <Button
              variant={editing ? "secondary" : "ghost"}
              size="sm"
              className="gap-1.5"
              onClick={openEdit}
              disabled={editing}
            >
              <Pencil className="h-4 w-4" />
              {t(($) => $.doc_mode.edit)}
            </Button>
          )}
          {canEdit && collaboration && (
            <Button
              variant="ghost"
              size="sm"
              disabled={collaborationBlocked}
              title={collaborationBlocked ? t(($) => $.collaboration.finish_edit) : undefined}
              onClick={(event) => collaboration.open(doc.id, event.currentTarget)}
            >
              <Users aria-hidden="true" />
              {t(($) => $.collaboration.edit_issue)}
            </Button>
          )}
          {onAddToChat && bodyContent !== null && (
            <Button variant="ghost" size="sm" className="gap-1.5" onClick={() => onAddToChat({ resource: doc, content: editing ? edited : bodyContent, revision: current.data?.revision, state: versionDirty ? "draft" : "saved", extent: "document" })}>
              <MessageSquareQuote className="h-4 w-4" />
              {t(($) => $.doc_mode.add_to_chat)}
            </Button>
          )}
          {user && <Button variant={commentsOpen ? "secondary" : "ghost"} size="sm" onClick={() => commentsOpen ? setCommentsOpen(false) : openComments()}><MessageSquarePlus className="size-4" />{t(($) => $.document_comments.title)}</Button>}
          {doc.kind === "issue" && <Button variant={outlineVisible ? "secondary" : "ghost"} size="sm" aria-expanded={outlineVisible} onClick={() => { setCommentsOpen(false); setDiffView(viewId, false); setOutlineVisible((visible) => !visible); }}>{t(($) => $.doc_mode.outline)}</Button>}
          <Button
            variant={diffView ? "secondary" : "ghost"}
            size="sm"
            className="gap-1.5"
            onClick={() => { setCommentsOpen(false); setOutlineVisible(false); setDiffView(viewId, !diffView); }}
          >
            <GitCompare className="h-4 w-4" />
            {t(($) => $.doc_mode.history)}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="gap-1.5"
            onClick={closeDocument}
          >
            <X className="h-4 w-4" />
            {t(($) => $.doc_mode.close)}
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1">
          {doc.kind === "issue" && outlineVisible && (
            <aside className="absolute inset-y-0 left-0 z-10 w-52 overflow-y-auto border-r bg-card p-3 md:static md:shrink-0">
              <DocumentOutline content={editing ? edited : bodyContent ?? ""} readingContainer={readingContainer} />
            </aside>
          )}
          <div ref={readingContainer} className="min-w-0 flex-1 overflow-y-auto">
            {editing ? (
              <DocEdit
                label={doc.label ?? "Document"}
                content={edited}
                saving={autosave.status === "saving"}
                error={saveError}
                onChange={updateVersionDraft}
                onAutosave={save}
                onSave={createCheckpoint}
                onSaveAndRead={() => void finishEditing()}
                onCancel={leaveEditor}
                onCursorChange={setCursor}
                markdown={isText && (doc.contentType?.toLowerCase().split(";", 1)[0] === "text/markdown" || /\.mdx?$/i.test(doc.label ?? ""))}
                saveLabel={t(($) => $.doc_mode.save_checkpoint)}
                savingLabel={t(($) => $.doc_mode.saving)}
                doneLabel={t(($) => $.doc_mode.done)}
                changeLabel={t(($) => $.doc_mode.changed_reload)}
                failLabel={t(($) => $.doc_mode.save_failed)}
                saveShortcutLabel={t(($) => $.doc_mode.save_shortcut)}
                preserveDraftOnCancel
              />
            ) : (
            <DocBody
              loading={isTextAttachment ? attachmentTextContent.isLoading : binaryAttachment && attachmentRecord ? false : current.isLoading}
              error={isTextAttachment ? attachmentTextContent.isError : binaryAttachment && attachmentRecord ? false : current.isError}
              onRetry={() => { void (isTextAttachment ? attachmentTextContent.refetch() : current.refetch()); }}
              content={bodyContent}
              contentUrl={current.data?.content_url ?? null}
              attachment={attachmentRecord}
              contentType={doc.contentType ?? current.data?.content_type ?? "text/markdown"}
              isText={isText}
              label={doc.label ?? "Document"}
              onAddToChat={onAddToChat ? (selection) => onAddToChat({ resource: doc, content: selection, revision: current.data?.revision, state: "saved", extent: "selection" }) : undefined}
              parentIssueId={doc.kind === "issue" ? doc.id : undefined}
              onAddComment={user ? addComment : undefined}
            />
            )}
          </div>
        </div>
        {diffView && (
          <aside data-chat-inspector className="absolute inset-0 z-10 flex w-full shrink-0 flex-col overflow-hidden border-l bg-card @3xl/document:static @3xl/document:w-80">
            <div className="flex items-center justify-between border-b px-3 py-2">
              <h3 className="text-caption font-semibold">{t(($) => $.doc_mode.history)}</h3>
              <Button size="icon-xs" variant="ghost" aria-label={t(($) => $.doc_mode.close_history)} onClick={() => setDiffView(viewId, false)}>
                <X aria-hidden="true" />
              </Button>
            </div>
            <DocVersionHistory
              versions={versions.data ?? []}
              current={versions.data?.[0] ? { ...versions.data[0], content: current.data?.content ?? null } : undefined}
              actorLabels={actorLabels}
              diffLabel={t(($) => $.doc_mode.diff)}
              loading={versions.isLoading}
              onRollback={(revision) => rollback.mutateAsync({ ref: doc, revision })}
              onDelete={(revision) => deleteVersion.mutateAsync({ ref: doc, revision })}
              onAddToChat={onAddToChat ? (content, revision) => onAddToChat({ resource: doc, content, revision, state: "saved", extent: "document" }) : undefined}
              rollbackLabel={t(($) => $.doc_mode.rollback)}
              rollbackConfirmTitle={t(($) => $.doc_mode.rollback_confirm_title)}
              rollbackConfirmDescription={t(($) => $.doc_mode.rollback_confirm_description)}
              cancelLabel={t(($) => $.doc_mode.cancel)}
            />
          </aside>
        )}
        {commentsOpen && <aside data-chat-inspector className="absolute inset-0 z-10 w-full shrink-0 overflow-hidden border-l bg-card @3xl/document:static @3xl/document:w-80">
          <DocumentCommentsPanel wsId={wsId} resource={doc} actorLabels={actorLabels} sourceContainer={sourceContainer} sourceReady={!editing && bodyContent !== null} sourceVersion={bodyContent ?? undefined} onClose={() => setCommentsOpen(false)} />
        </aside>}
      </div>

      <DocumentStatusBar
        content={editing ? edited : bodyContent ?? ""}
        cursor={cursor}
        draft={versionDirty || workspaceDirty}
        editing={editing || workspaceEditing}
      />
      <FloatingWorkingIndicator
        working={working}
        label={doc.label ?? "Document"}
        workingLabel={t(($) => $.doc_mode.working)}
      />
      {conflictDialog}
      {checkpointDialog}
    </div>
  );
}

function DocBody({
  loading,
  error,
  onRetry,
  content,
  contentUrl,
  attachment,
  contentType,
  isText,
  label,
  onAddToChat,
  parentIssueId,
  onAddComment,
}: {
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  content: string | null;
  contentUrl: string | null;
  attachment?: AttachmentRecord;
  contentType: string;
  isText: boolean;
  label: string;
  onAddToChat?: (content: string) => void;
  parentIssueId?: string;
  onAddComment?: (anchor: DocumentCommentAnchor) => void;
}) {
  const { t } = useT("chat");
  // The selection toolbar anchors to this content container. It only raises for
  // the read-only text (RichContent) branch; the binary/attachment branches
  // have nothing selectable, so the container ref is never attached there.
  const containerRef = useRef<HTMLDivElement>(null);
  const { bubble } = useDocSelectionBubble({ containerRef, parentIssueId, onAddToChat, onAddComment });
  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" />
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <p className="text-body">{label}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>{t(($) => $.doc_mode.retry)}</Button>
      </div>
    );
  }
  // Binary (image / PDF): render via the attachment preview; never edited in
  // place (D3/D10). Text (Markdown/HTML): render inline via RichContent.
  if (!isText && attachment && !contentUrl) {
    return (
      <div className="mx-auto flex min-h-full max-w-4xl items-start justify-center p-6">
        <Attachment attachment={{ kind: "record", attachment }} layout="block" />
      </div>
    );
  }
  if (!isText && contentUrl) {
    return (
      <div className="p-6">
        <Attachment
          attachment={{
            kind: "url",
            url: contentUrl,
            filename: label,
            contentType,
          }}
        />
      </div>
    );
  }
  return (
    <div ref={containerRef} data-document-readable data-comment-content="document-body" data-annotation-thread="document-body" className="mx-auto max-w-3xl p-6">
      <RichContent content={content ?? ""} className="doc-mode-body" />
      {bubble}
    </div>
  );
}

function DocumentSaveIndicator({
  status,
  lastSavedAt,
}: {
  readonly status: DocumentSaveStatus;
  readonly lastSavedAt?: number | null;
}) {
  const { t } = useT("chat");
  const locale = useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (status !== "saved" || lastSavedAt === null || lastSavedAt === undefined) {
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [lastSavedAt, status]);
  const elapsed = lastSavedAt ? Math.max(0, Math.floor((now - lastSavedAt) / 1_000)) : 0;
  const label =
    status === "saving"
      ? t(($) => $.doc_mode.saving)
      : status === "offline"
        ? t(($) => $.doc_mode.offline_draft)
        : status === "conflict"
          ? t(($) => $.doc_mode.conflict_short)
          : status === "error"
            ? t(($) => $.doc_mode.save_failed)
            : status === "dirty"
              ? t(($) => $.doc_mode.local_draft)
              : lastSavedAt === null || lastSavedAt === undefined
                ? t(($) => $.doc_mode.saved)
                : elapsed < 5
                  ? t(($) => $.doc_mode.auto_saved)
                  : elapsed < 60
                    ? t(($) => $.doc_mode.saved_seconds_ago, { count: elapsed })
                    : t(($) => $.doc_mode.saved_minutes_ago, { count: Math.floor(elapsed / 60) })
  return (
    <span
      role="status"
      aria-live="polite"
      title={
        status === "saved" && lastSavedAt
          ? new Date(lastSavedAt).toLocaleTimeString(locale)
          : undefined
      }
      className={
        status === "conflict" || status === "error"
          ? "shrink-0 text-caption text-destructive"
          : status === "offline"
            ? "shrink-0 text-caption text-warning"
            : "shrink-0 text-caption text-muted-foreground"
      }
    >
      {label}
    </span>
  );
}

function DocumentStatusBar({
  content,
  cursor,
  draft,
  editing,
}: {
  readonly content: string;
  readonly cursor: { readonly line: number; readonly column: number };
  readonly draft: boolean;
  readonly editing: boolean;
}) {
  const { t } = useT("chat");
  const counts = useMemo(() => documentCounts(content), [content]);
  return (
    <footer className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1 text-caption text-muted-foreground">
      {editing && (
        <span className="tabular-nums">
          {t(($) => $.doc_mode.cursor_position, cursor)}
        </span>
      )}
      <span className="tabular-nums">
        {t(($) => $.doc_mode.word_count, { count: counts.words })}
      </span>
      <span className="tabular-nums">
        {t(($) => $.doc_mode.character_count, { count: counts.characters })}
      </span>
      {draft && (
        <span className="text-warning">{t(($) => $.doc_mode.local_draft)}</span>
      )}
      {editing && (
        <span className="ml-auto hidden md:inline">
          {t(($) => $.doc_mode.editor_shortcuts)}
        </span>
      )}
    </footer>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function WorkspaceFileBody({
  location,
  onClearLocation,
  readingScope,
  legacyReadingScope,
  loading,
  error,
  onRetry,
  content,
  truncated,
  total,
  fullLoading,
  previewRefreshing,
  fullError,
  onLoadFull,
  label,
  onAddToChat,
  onAddComment,
  path,
}: {
  location?: DocumentTextLocation;
  onClearLocation: () => void;
  readingScope: string;
  legacyReadingScope?: string;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  content: string | null;
  truncated: boolean;
  total: number;
  fullLoading?: boolean;
  previewRefreshing: boolean;
  fullError?: boolean;
  onLoadFull?: () => void;
  label: string;
  onAddToChat?: (selection: string) => void;
  onAddComment?: (anchor: DocumentCommentAnchor) => void;
  path: string;
}) {
  const { t } = useT("chat");
  // A selected passage raises a floating toolbar above it (mirroring
  // issue-detail) instead of a fixed bottom bar. The container ref is the
  // scrollable content area the selection is detected within.
  const containerRef = useDocumentReadingPosition(readingScope, !loading && !error && content !== null, legacyReadingScope);
  const { bubble } = useDocSelectionBubble({ containerRef, onAddToChat, onAddComment });
  const markdown = /\.mdx?$/i.test(path);
  const language = languageForPath(path);
  if (loading) {
    return <div className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" /></div>;
  }
  if (error || content === null) {
    if (location?.window) {
      return <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <p role="alert" className="text-body">{t(($) => $.doc_file_list.search_failed)}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" size="sm" onClick={onRetry}>{t(($) => $.doc_mode.retry)}</Button>
          <Button variant="ghost" size="sm" onClick={onClearLocation}>{t(($) => $.doc_mode.preview)}</Button>
        </div>
      </div>;
    }
    return <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground"><p className="text-body">{label}</p><Button variant="outline" size="sm" onClick={onRetry}>{t(($) => $.doc_mode.retry)}</Button></div>;
  }
  return (
    <div className="flex h-full flex-col min-h-0">
      <div ref={containerRef} data-document-readable data-comment-content="document-body" data-annotation-thread="document-body" className="min-h-0 flex-1 overflow-auto p-6">
        {location ? <WorkspaceSearchSource content={content} location={location} onPreview={onClearLocation} /> : markdown ? (
          <div className="mx-auto max-w-3xl">
            <RichContent content={content} className="doc-mode-body" />
          </div>
        ) : language ? (
          <CodeBlockStatic
            body={content}
            language={language}
            lineNumbers
            wrap
            className="min-h-full rounded-lg p-4 text-caption"
          />
        ) : (
          <pre className="m-0 whitespace-pre-wrap font-mono text-caption">{content}</pre>
        )}
      </div>
      {bubble}
      {truncated && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-6 py-2 text-caption text-muted-foreground">
          <span>{t(($) => $.doc_mode.truncated, { total: formatBytes(total) })}</span>
          {onLoadFull && (
            <Button size="xs" variant="outline" disabled={fullLoading || previewRefreshing} aria-busy={fullLoading} onClick={onLoadFull}>
              {fullLoading && <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {t(($) => $.doc_mode.load_full_content)}
            </Button>
          )}
          {!onLoadFull && <span>{t(($) => $.doc_mode.load_full_upgrade_required)}</span>}
          {fullError && <span role="alert" className="text-destructive">{t(($) => $.doc_mode.load_full_failed)}</span>}
        </div>
      )}
    </div>
  );
}

// D7: the floating layer shows ONLY the working status (spinner) while the
// agent is editing the document — never the conversation content.
function FloatingWorkingIndicator({
  working,
  label,
  workingLabel,
}: {
  working: boolean;
  label: string;
  workingLabel: string;
}) {
  if (!working) return null;
  return (
    <div className="shrink-0 border-t px-4 py-2">
      <div className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
        <span className="text-body">{workingLabel}</span>
        <span className="text-faint-foreground">· {label}</span>
      </div>
    </div>
  );
}

// Scope 1: a human edits the requirement document's Markdown body in place. The
// editor is a CodeMirror source surface shared with code-oriented views. Save
// creates a named content checkpoint; the server appends it and
// a confirmed requirement is auto-reopened to change (maybeReopenRequirementOnEdit).
// The draft is never clobbered by a concurrent current-version change: on a 409
// conflict the user sees the message and reloads, rather than losing their edits.
function DocEdit({
  label,
  content,
  saving,
  error,
  onChange,
  onAutosave,
  onSave,
  onSaveAndRead,
  onCancel,
  onCursorChange,
  saveLabel,
  savingLabel,
  doneLabel,
  changeLabel,
  failLabel,
  saveShortcutLabel,
  markdown = false,
  preserveDraftOnCancel = false,
}: {
  label: string;
  content: string;
  saving: boolean;
  error: string | null;
  onChange: (content: string) => void;
  onAutosave?: () => void;
  onSave: () => void;
  onSaveAndRead?: () => void;
  onCancel: () => void;
  onCursorChange?: (position: {
    readonly line: number;
    readonly column: number;
  }) => void;
  saveLabel: string;
  savingLabel: string;
  doneLabel: string;
  changeLabel: string;
  failLabel: string;
  saveShortcutLabel: string;
  markdown?: boolean;
  preserveDraftOnCancel?: boolean;
}) {
  const { t } = useT("chat");
  const [mode, setMode] = useState<"source" | "preview">("source");
  useEffect(() => {
    if (!preserveDraftOnCancel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && mode === "preview") {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, onCancel, preserveDraftOnCancel]);
  return (
    <div
      className="flex h-full flex-col min-h-0"
      onKeyDown={(event) => {
        if (!markdown || mode !== "preview") return;
        if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          onSave();
        } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          onAutosave?.();
        } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          onSaveAndRead?.();
        }
      }}
    >
      {markdown && (
        <div className="flex shrink-0 items-center gap-1 border-b px-3 py-1.5">
          <Button
            type="button"
            size="sm"
            variant={mode === "source" ? "secondary" : "ghost"}
            className="gap-1.5"
            onClick={() => setMode("source")}
          >
            <Code2 className="h-4 w-4" />
            {t(($) => $.doc_mode.source)}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === "preview" ? "secondary" : "ghost"}
            className="gap-1.5"
            onClick={() => setMode("preview")}
          >
            <Eye className="h-4 w-4" />
            {t(($) => $.doc_mode.preview)}
          </Button>
        </div>
      )}
      <div className="mx-auto min-h-0 w-full max-w-3xl flex-1">
        {markdown && mode === "preview" ? (
          <ContentEditor
            value={content}
            onUpdate={(markdown) => onChange(markdown)}
            debounceMs={0}
            showBubbleMenu
          />
        ) : (
          <CodeMirrorEditor
            path={label || "document"}
            label={label || t(($) => $.doc_mode.source)}
            value={content}
            onChange={onChange}
            onSave={onAutosave ?? onSave}
            onCheckpoint={onSave}
            onExit={onCancel}
            onCursorChange={onCursorChange}
            autoFocus
          />
        )}
      </div>
      {error ? (
        <div className="shrink-0 border-t px-4 py-2">
          <Alert variant="destructive">
            <AlertDescription>
              {error === "changed_reload" ? changeLabel : failLabel}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-2 border-t px-4 py-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
          disabled={saving}
        >
          {doneLabel}
        </Button>
        <Button
          size="sm"
          onClick={onSave}
          disabled={saving || error === "changed_reload"}
          title={saveShortcutLabel}
        >
          {saving ? savingLabel : saveLabel}
        </Button>
      </div>
    </div>
  );
}
