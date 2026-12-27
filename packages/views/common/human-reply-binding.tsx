"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useIsGuest } from "@multica/core/permissions";
import { cacheHumanResponse, humanRequestsOptions, humanRequestKeys, matchHumanTextAnswer, humanTextAnswerLabel } from "@multica/core/human-requests";
import { issueProgressKeys } from "@multica/core/issue-progress";
import { issueKeys } from "@multica/core/issues/queries";
import { chatKeys } from "@multica/core/chat/queries";
import type { HumanRequest, HumanTextReplyResult } from "@multica/core/types/human-request";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../i18n";

export function useHumanReplyBinding(channel: "chat" | "comment", scopeId: string | null, text: string, eligible: boolean, initialRequestId = "", onAnswered?: () => void) {
  const workspaceId = useWorkspaceId();
  const guest = useIsGuest(workspaceId);
  const { t } = useT("common");
  const client = useQueryClient();
  const acceptedReplyId = useRef<string | null>(null);
  const inFlight = useRef<symbol | null>(null);
  const latestText = useRef(text);
  const [sending, setSending] = useState(false);
  const filter = channel === "chat" ? { chat_session_id: scopeId ?? "" } : { issue_id: scopeId ?? "" };
  const canRead = !guest && !!workspaceId && !!scopeId;
  const query = useQuery({ ...humanRequestsOptions(workspaceId, filter), enabled: canRead });
  const [selectedId, setSelectedId] = useState(initialRequestId);
  const [plain, setPlain] = useState(false);
  const [seen, setSnapshot] = useState<{ scopeId: string; text: string; request: HumanRequest } | null>(null);
  const sameDraft = seen?.scopeId === scopeId && seen?.request.workspace_id === workspaceId && seen.text === text;
  const snapshot = canRead && sameDraft && eligible && !plain ? seen : null;
  const accessLost = !canRead && sameDraft;
  const [error, setError] = useState("");
  const scopedRequests = !canRead ? [] : query.data ??
    client.getQueriesData<HumanRequest>({ queryKey: humanRequestKeys.details(workspaceId) })
      .flatMap(([, cached]) => cached && (channel === "chat" ? cached.chat_session_id : cached.issue_id) === scopeId ? [cached] : []);
  const available = scopedRequests.filter(request => request.workspace_id === workspaceId &&
    (channel === "chat" ? request.chat_session_id : request.issue_id) === scopeId &&
    request.status === "pending" && request.can_respond &&
    request.payload.response_mode === "chat_or_card" && Date.parse(request.expires_at) > Date.now());
  const candidates = eligible && !plain ? available.filter(request => (!selectedId || selectedId === request.id) && !!matchHumanTextAnswer(request, text, selectedId === request.id)) : [];
  const candidate = candidates.length === 1 ? candidates[0] : undefined;
  // The request whose choices the member may pick: the explicit pick, else the
  // only pending request, else the single text-matched candidate.
  const selectedRequest = selectedId ? available.find(request => request.id === selectedId) : undefined;
  const focusRequest = selectedId ? selectedRequest : available.length === 1 ? available[0] : candidate;
  useEffect(() => { latestText.current = text; }, [text]);
  useEffect(() => {
    acceptedReplyId.current = null;
    setSnapshot(null);
    setSelectedId(initialRequestId);
    setPlain(false);
    setError("");
    setSending(false);
    return () => { inFlight.current = null; };
  }, [workspaceId, channel, scopeId, initialRequestId]);
  useEffect(() => {
    if (canRead) return;
    inFlight.current = null;
    setSending(false);
    setError("");
  }, [canRead]);
  useEffect(() => {
    if (!eligible || plain || !scopeId || candidates.length > 1) { setSnapshot(null); return; }
    setSnapshot(previous => previous?.scopeId === scopeId && previous.text === text ? previous : candidate ? { scopeId, text, request: candidate } : null);
  }, [candidate, candidates.length, eligible, plain, scopeId, selectedId, text]);
  const current = snapshot && available.find(request => request.id === snapshot.request.id);
  const stale = accessLost || (!!snapshot && current?.revision !== snapshot.request.revision);
  const answer = snapshot && matchHumanTextAnswer(snapshot.request, text, selectedId === snapshot.request.id);
  // Apply a validated text reply: record it and refresh every view that reads
  // the request. Shared by the typed `submit` and the clicked-choice `pick`.
  const applyAccepted = (result: HumanTextReplyResult) => {
    cacheHumanResponse(client, workspaceId, result.request);
    if (scopeId) void Promise.all([
      client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) }),
      client.invalidateQueries({ queryKey: issueProgressKeys.all(workspaceId) }),
      client.invalidateQueries({ queryKey: channel === "chat" ? chatKeys.messages(scopeId) : issueKeys.timeline(scopeId) }),
      client.invalidateQueries({ queryKey: channel === "chat" ? chatKeys.messagesPage(scopeId) : issueKeys.tasks(scopeId) }),
      ...(channel === "chat" ? [client.invalidateQueries({ queryKey: chatKeys.pendingTask(scopeId) })] : []),
    ]);
  };
  // A quick choice and a keyboard send can arrive before React paints the
  // pending state. Only the initiating composer may clear its draft.
  const sendAnswer = async (request: HumanRequest, raw: string, fromChoice: boolean): Promise<"accepted" | "blocked"> => {
    if (inFlight.current) return "blocked";
    if (!scopeId || Date.parse(request.expires_at) <= Date.now()) {
      setError(t($ => $.human_request.reply_stale));
      return "blocked";
    }
    const attempt = Symbol();
    inFlight.current = attempt;
    setSending(true);
    try {
      const result = await api.replyHumanRequest(request.id, { revision: request.revision, text: raw, channel, scope_id: scopeId });
      if (inFlight.current !== attempt) {
        void client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) });
        return "blocked";
      }
      applyAccepted(result);
      acceptedReplyId.current = result.reply?.reply_id ?? null;
      setError("");
      if (fromChoice && latestText.current === text) onAnswered?.();
      return "accepted";
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : undefined;
      if (status === 409) void client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) });
      if (inFlight.current === attempt) {
        setError(status === 409 ? t($ => $.human_request.reply_stale)
          : status === 404 ? t($ => $.human_request.reply_unsupported) : t($ => $.human_request.submit_failed));
      }
      return "blocked";
    } finally {
      if (inFlight.current === attempt) {
        inFlight.current = null;
        setSending(false);
      }
    }
  };
  const submit = async (raw: string): Promise<"ordinary" | "accepted" | "blocked"> => {
    if (inFlight.current || accessLost) return "blocked";
    if (guest || !eligible || plain) return "ordinary";
    if (!selectedId && candidates.length > 1) { setError(t($ => $.human_request.reply_choose_target)); return "blocked"; }
    if (snapshot && raw === snapshot.text && snapshot.scopeId === scopeId && (stale || Date.parse(snapshot.request.expires_at) <= Date.now())) { setError(t($ => $.human_request.reply_stale)); return "blocked"; }
    const exact = snapshot && raw === snapshot.text && snapshot.scopeId === scopeId ? matchHumanTextAnswer(snapshot.request, raw, selectedId === snapshot.request.id) : null;
    if (!exact || !snapshot) {
      if (available.some(request => !!matchHumanTextAnswer(request, raw, selectedId === request.id))) { setError(t($ => $.human_request.reply_choose_target)); return "blocked"; }
      if (available.length > 0) { setError(t($ => $.human_request.reply_no_match)); return "blocked"; }
      return "ordinary";
    }
    if (stale || !scopeId) { setError(t($ => $.human_request.reply_stale)); return "blocked"; }
    return sendAnswer(snapshot.request, raw, false);
  };
  // Answer directly from a rendered choice instead of the exact-text match: send
  // the choice's own label so the server's exact match accepts it, and clear the
  // composer draft so the member does not have to retype to confirm.
  const pick = async (requestId: string, choiceId: string): Promise<"accepted" | "blocked"> => {
    if (!eligible || plain || !canRead || !scopeId || focusRequest?.id !== requestId || stale) {
      setError(t($ => $.human_request.reply_stale));
      return "blocked";
    }
    const request = available.find(item => item.id === requestId);
    const choice = request && request.payload.kind === "choice" ? request.payload.choices.find(item => item.id === choiceId) : undefined;
    if (!request || !choice) return "blocked";
    return sendAnswer(request, choice.label, true);
  };
  const preview = accessLost ? <p role="alert" className="px-3 py-2 text-caption text-destructive">{t($ => $.human_request.reply_stale)}</p>
    : !canRead || !eligible ? null
    : available.length > 0 || snapshot ? <div className="space-y-2 px-3 py-2 text-caption" data-human-reply-binding>
    <label className="flex flex-wrap items-center gap-2"><span>{t($ => $.human_request.reply_target)}</span><select aria-label={t($ => $.human_request.reply_target)} className="min-w-0 max-w-full rounded-md border bg-background px-2 py-1 text-caption" value={selectedId} onChange={event => { setSelectedId(event.target.value); setPlain(false); setSnapshot(null); }}><option value="">{t($ => $.human_request.reply_auto)}</option>{available.map(request => <option key={request.id} value={request.id}>{request.payload.title}</option>)}</select></label>
    {!plain && !stale && focusRequest && focusRequest.payload.kind === "choice" && <div className="space-y-1" data-human-reply-choices>
      <span className="text-muted-foreground">{t($ => $.human_request.reply_options)}</span>
      <div className="flex flex-wrap gap-2">{focusRequest.payload.choices.map((choice, index) => <Button key={choice.id} size="sm" variant={choice.recommended ? "default" : "outline"} disabled={sending} aria-busy={sending || undefined} onClick={() => void pick(focusRequest.id, choice.id)} className="h-auto whitespace-normal text-left"><span aria-hidden="true">{String.fromCharCode(65 + index)} / {index + 1}. </span>{choice.label}{choice.recommended && <span className="text-caption"> · {t($ => $.human_request.recommended)}</span>}</Button>)}</div>
    </div>}
    {snapshot && answer && <p className="break-words">{t($ => $.human_request.reply_preview, { title: snapshot.request.payload.title, answer: humanTextAnswerLabel(snapshot.request, answer) })}</p>}
    {stale && <p role="alert" className="text-destructive">{t($ => $.human_request.reply_stale)}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2"><Button size="sm" variant={plain ? "secondary" : "ghost"} aria-pressed={plain} onClick={() => { setPlain(!plain); setError(""); }}>{t($ => $.human_request.reply_plain)}</Button>{(stale || error) && <Button size="sm" variant="outline" onClick={() => { setError(""); void query.refetch().then(result => { const refreshed = result.data?.filter(request => !!matchHumanTextAnswer(request, text, selectedId === request.id) && (!selectedId || selectedId === request.id)) ?? []; setSnapshot(refreshed.length === 1 && scopeId ? { scopeId, text, request: refreshed[0]! } : null); }); }}>{t($ => $.human_request.refresh)}</Button>}</div>
  </div> : error ? <p role="alert" className="px-3 py-2 text-caption text-destructive">{error}</p> : null;
  return { submit, pick, preview, acceptedReplyId, requiresSubmission: sending || stale || !!snapshot || available.length > 0, bound: !!snapshot && !!answer && !stale && candidates.length <= 1, stale };
}
