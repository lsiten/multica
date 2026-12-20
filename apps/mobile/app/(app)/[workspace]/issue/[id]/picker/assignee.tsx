/**
 * Assignee picker route for an existing issue. Uses the native iOS Stack
 * header + UISearchController (registered in ../_layout.tsx with
 * `headerShown: true` + title); the search bar wiring is encapsulated in
 * `useNativeSearchBar`.
 */
import { Alert } from "react-native";
import { useLocalSearchParams, router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { AssigneePickerBody } from "@/components/issue/pickers/assignee-picker-body";
import { issueDetailOptions } from "@/data/queries/issues";
import { useUpdateIssue } from "@/data/mutations/issues";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useActorLookup } from "@/data/use-actor-name";
import { useIssueStatuses } from "@/lib/use-issue-statuses";
import { useNativeSearchBar } from "@/lib/use-native-search-bar";
import { useT } from "@/lib/i18n";

export default function IssueAssigneePickerRoute() {
  const { t } = useT("issues");
  const { id, revision } = useLocalSearchParams<{ id: string; revision?: string }>();
  const expected = revision && /^[1-9][0-9]*$/.test(revision) ? Number(revision) : undefined;
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { data: issue } = useQuery(issueDetailOptions(wsId, id));
  const { isParked, labelOf } = useIssueStatuses();
  const { getName } = useActorLookup();
  const updateIssue = useUpdateIssue(id);
  const query = useNativeSearchBar(t("picker.search_people"), { autoFocus: true });

  const commit = (patch: Parameters<typeof updateIssue.mutate>[0]) => {
    if (updateIssue.isPending) return;
    if (revision && (!expected || !issue || issue.revision !== expected)) {
      Alert.alert(t("projects:work_progress.action_changed"));
      return;
    }
    void updateIssue.mutateAsync({ ...patch, ...(expected ? { expected_revision: expected } : {}) })
      .then(() => router.back(), () => Alert.alert(t("projects:work_progress.action_failed")));
  };

  const value =
    issue?.assignee_type && issue?.assignee_id
      ? { type: issue.assignee_type, id: issue.assignee_id }
      : null;

  return (
    <AssigneePickerBody
      value={value}
      query={query}
      onChange={(next) => {
        if (next === null) {
          commit({ assignee_type: null, assignee_id: null });
          return;
        }
        const isAgentLike = next.type === "agent" || next.type === "squad";
        if (issue && isAgentLike && isParked(issue.status)) {
          const statusName = labelOf(issue.status);
          const assigneeName = getName(next.type, next.id);
          Alert.alert(
            t("parked.assign_alert_title", { status: statusName }),
            t("parked.assign_alert_message", { name: assigneeName, status: statusName }),
            [
              {
                text: t("parked.assign_move_and_start"),
                onPress: () => {
                  commit({
                    assignee_type: next.type,
                    assignee_id: next.id,
                    status: "todo",
                  });
                },
              },
              {
                text: t("parked.assign_keep_parked", { status: statusName }),
                onPress: () => {
                  commit({
                    assignee_type: next.type,
                    assignee_id: next.id,
                    suppress_run: true,
                  });
                },
              },
              { text: t("common:actions.cancel"), style: "cancel" },
            ],
          );
          return;
        }
        commit({
          assignee_type: next.type,
          assignee_id: next.id,
        });
      }}
    />
  );
}
