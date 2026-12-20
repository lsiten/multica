import { View } from "react-native";
import { router } from "expo-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { IssueWorkflowHandoff } from "@multica/core/api/project-delivery";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { useActorLookup } from "@/data/use-actor-name";
import { handoffOptions } from "@/data/queries/delivery";
import { useT } from "@/lib/i18n";

export function WorkflowHandoff({
  ws,
  slug,
  handoff,
  showIssue,
}: {
  ws: string;
  slug: string;
  handoff: IssueWorkflowHandoff;
  showIssue?: boolean;
}) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const { getName } = useActorLookup();
  const action = useMutation({
    mutationFn: (receipt: IssueWorkflowHandoff) =>
      api.workflowHandoff(ws, receipt.issue_id, undefined, receipt.id),
    onSuccess: (receipt) => {
      if (receipt) client.setQueryData(handoffOptions(ws, receipt.issue_id).queryKey, receipt);
    },
    onSettled: (_result, _error, receipt) => {
      void client.invalidateQueries({ queryKey: handoffOptions(ws, receipt.issue_id).queryKey });
      void client.invalidateQueries({ queryKey: ["project-delivery", ws] });
      void client.invalidateQueries({ queryKey: ["issue-progress", ws] });
    },
  });
  const actor = handoff.assignee_type;
  return (
    <View className="gap-2 rounded-lg border border-border p-3">
      {showIssue && (
        <Text
          className="font-semibold text-brand"
          accessibilityRole="link"
          onPress={() => router.push(`/${slug}/issue/${handoff.issue_id}`)}
        >
          {handoff.identifier} · {handoff.title}
        </Text>
      )}
      <Text>
        {t(
          handoff.state === "accepted"
            ? "delivery.handoff_accepted"
            : handoff.state === "sent"
              ? "delivery.handoff_sent"
              : "delivery.handoff_unavailable",
        )}
      </Text>
      {handoff.assignee_id && (
        <Text>
          {actor === "member" || actor === "agent" || actor === "squad"
            ? getName(actor, handoff.assignee_id)
            : t("delivery.unavailable")}
        </Text>
      )}
      <Text className="text-sm text-muted-foreground">
        {new Date(handoff.sent_at).toLocaleString()} ·{" "}
        {t("delivery.attachments", { count: handoff.attachment_count })}
      </Text>
      {(["previous_run_id", "current_run_id"] as const).map(
        (key) =>
          handoff[key] && (
            <Button
              key={key}
              variant="outline"
              onPress={() =>
                router.push({
                  pathname: "/[workspace]/issue/[id]/run/[taskId]",
                  params: { workspace: slug, id: handoff.issue_id, taskId: handoff[key]! },
                })
              }
            >
              <Text>{t(key === "previous_run_id" ? "delivery.previous_run" : "delivery.current_run")}</Text>
            </Button>
          ),
      )}
      {handoff.can_accept && handoff.state === "sent" && (
        <Button disabled={action.isPending || action.isSuccess} onPress={() => action.mutate(handoff)}>
          <Text>{t("delivery.handoff_accept")}</Text>
        </Button>
      )}
      {action.isError && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("delivery.handoff_changed")}
        </Text>
      )}
    </View>
  );
}
