/**
 * Chat sessions list-level realtime — Layer 3.
 *
 * Mounted globally in workspace `_layout.tsx` via `<RealtimeSubscriptions />`.
 * Keeps the chatKeys.sessions(wsId) cache fresh regardless of which tab
 * the user is on — so when they DO open Chat tab, the dropdown / sheet
 * already reflects reality (latest titles, has_unread flags, deletions).
 *
 * Events handled here are listing-level only — per-session events
 * (chat:message, task:*) belong in `use-chat-session-realtime.ts` because
 * they target a specific session id known only inside the chat screen.
 */
import { groupParticipantKey, groupParticipantPrefix } from "@multica/core/chat/group";
import { useQueryClient } from "@tanstack/react-query";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { chatKeys } from "@/data/queries/chat";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { dropSessionFromList, patchSessionListAfterRename } from "./chat-ws-updaters";

export function useChatSessionsRealtime() {
  const qc = useQueryClient();

  useWSSubscriptions(
    (ws, wsId) => {
      const invalidateSessions = () => qc.invalidateQueries({ queryKey: chatKeys.sessions(wsId) });

      const refreshScope = () => {
        void refetchChatSessionsAfterCommit(qc, ["chat-scope", wsId]);
        void refetchChatSessionsAfterCommit(qc, ["squads", wsId]);
        void refetchChatSessionsAfterCommit(qc, ["project-bindings", wsId]);
        void refetchChatSessionsAfterCommit(qc, ["squad-graph", wsId]);
      };
      return [
        ws.on("squad:created", refreshScope),
        ws.on("squad:updated", refreshScope),
        ws.on("squad:deleted", refreshScope),
        ws.on("agent:status", refreshScope),
        ws.on("agent:archived", refreshScope),
        ws.on("agent:restored", refreshScope),
        ws.on("member:added", refreshScope),
        ws.on("member:updated", refreshScope),
        ws.on("member:removed", refreshScope),
        ws.on("project:created", refreshScope),
        ws.on("project:updated", refreshScope),
        ws.on("project:deleted", refreshScope),
        ws.on("project_supervision:updated", ({ project_id }) => {
          void qc.invalidateQueries({ queryKey: ["project-supervision", wsId, project_id] });
        }),
        ws.onReconnect(() => {
          refreshScope();
          void refetchChatSessionsAfterCommit(qc, groupParticipantPrefix(wsId));
          void qc.invalidateQueries({ queryKey: ["project-supervision", wsId] });
          void qc.invalidateQueries({ queryKey: ["project-graph", wsId] });
        }),
        // chat:done flips `has_unread` server-side; refetch so the dot shows
        // even when the user isn't in the chat screen.
        ws.on("chat:done", invalidateSessions),
        // Cancellation may delete a queued prompt or append "Stopped.", both
        // of which change the session preview.
        ws.on("task:cancelled", invalidateSessions),
        ws.on("chat:cancel_finalized", invalidateSessions),
        // chat:session_read clears the unread flag (could be triggered from
        // web/desktop on the same account).
        ws.on("chat:session_read", invalidateSessions),
        // A channel /new creates a visible session without navigating this
        // device; refresh the list and leave the current screen untouched.
        ws.on("chat:session_created", (payload) => {
          if (payload.workspace_id === wsId) {
            void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
          }
        }),
        ws.on("chat:session_updated", (p) => {
          const payload = p as Parameters<typeof patchSessionListAfterRename>[2];
          patchSessionListAfterRename(qc, wsId, payload);
          void refetchChatSessionsAfterCommit(qc, groupParticipantKey(wsId, payload.chat_session_id));
          void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
        }),
        ws.on("chat:session_deleted", (payload) => {
          dropSessionFromList(qc, wsId, payload);
        }),
        // Reconnect: we may have missed events while disconnected.
        ws.onReconnect(() => void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId))),
      ];
    },
    [qc],
  );
}
