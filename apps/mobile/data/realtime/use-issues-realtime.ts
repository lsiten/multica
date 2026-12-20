/**
 * Workspace Issues realtime — listing-level subscription. Mounted globally
 * (workspace-session-lifetime) alongside `useMyIssuesRealtime` so the
 * workspace-wide list stays fresh regardless of which tab is foregrounded.
 *
 * issue:created     — payload includes the full Issue object; prepend in
 *                     place. Avoids a refetch and keeps UI snappy when
 *                     someone else creates an issue while we're looking
 *                     at the list.
 * issue:updated     — patch in-place; client-side filter/grouping
 *                     re-derives on the next render.
 * issue:deleted     — strip from the list.
 * issue_labels:changed — handled by `patchIssueLabels` in the shared
 *                     updaters (already patches `list(wsId)` too — see
 *                     `issue-ws-updaters.ts`). No subscription needed
 *                     here because `useMyIssuesRealtime` already drives
 *                     it for every workspace surface.
 * onReconnect       — invalidate `list(wsId)` since we may have missed
 *                     a create/delete while disconnected.
 *
 * This hook is independent of `useMyIssuesRealtime` (different cache key
 * `list(wsId)` vs `myAll(wsId)`). Both are listing-level subscriptions mounted
 * for the workspace session.
 */
import { useQueryClient } from "@tanstack/react-query";
import { issueKeys } from "@/data/queries/issue-keys";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { refreshIssuePages } from "./issue-pages-refresh";

export function useIssuesRealtime() {
  const qc = useQueryClient();

  useWSSubscriptions(
    (ws, wsId) => {
      const invalidateList = () =>
        qc.invalidateQueries({ queryKey: issueKeys.list(wsId) });
      const refreshPages = () => { void refreshIssuePages(qc, wsId); };

      const refreshProgress = () => {
        void qc.invalidateQueries({ queryKey: ["issue-progress", wsId] });
        void qc.invalidateQueries({ queryKey: ["requirements", wsId] });
        void qc.invalidateQueries({ queryKey: ["project-delivery", wsId] });
        void qc.invalidateQueries({ queryKey: ["issue-handoff", wsId] });
      };
      return [
        ws.on("issue:created", refreshProgress),
        ws.on("issue:updated", refreshProgress),
        ws.on("issue:deleted", refreshProgress),
        ws.on("project:updated", refreshProgress),
        ws.on("project_supervision:updated", refreshProgress),
        ws.on("human-request:changed", refreshProgress),
        ws.on("task:queued", refreshProgress),
        ws.on("task:dispatch", refreshProgress),
        ws.on("task:running", refreshProgress),
        ws.on("task:waiting_local_directory", refreshProgress),
        ws.on("task:completed", refreshProgress),
        ws.on("task:failed", refreshProgress),
        ws.on("task:cancelled", refreshProgress),
        ws.onReconnect(refreshProgress),
        ws.on("issue:created", refreshPages),
        ws.on("issue:updated", refreshPages),
        ws.on("issue:deleted", refreshPages),
        ws.on("issue_labels:changed", refreshPages),
        ws.on("project:updated", refreshPages),
        ws.on("project:deleted", refreshPages),
        ws.on("squad:updated", refreshPages),
        ws.onReconnect(() => { void invalidateList(); refreshPages(); }),
      ];
    },
    [qc],
  );
}
