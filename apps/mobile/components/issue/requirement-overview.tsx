import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@multica/core/types";
import { HumanRequestCard } from "@/components/human-requests/human-request-card";
import { useIssueVersion } from "@/components/human-requests/requirement-review";
import { WorkflowHandoff } from "@/components/project/workflow-handoff";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { handoffOptions } from "@/data/queries/delivery";
import { issueKeys } from "@/data/queries/issue-keys";
import { useActorLookup } from "@/data/use-actor-name";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { CLOSED_CATEGORIES, issueBehavesAs, issueBehavesAsAny } from "@/lib/issue-status";

export function IssueHandoff({ issue }: { issue: Issue }) {
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { t } = useT("projects");
  const query = useQuery(handoffOptions(issue.workspace_id, issue.id));
  if (query.isError)
    return (
      <Button variant="outline" onPress={() => void query.refetch()}>
        <Text>{t("delivery.retry")}</Text>
      </Button>
    );
  return query.data && slug ? (
    <WorkflowHandoff ws={issue.workspace_id} slug={slug} handoff={query.data} />
  ) : null;
}

export function RequirementOverview({ issue }: { issue: Issue }) {
  const { t } = useT("issues");
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const { getName } = useActorLookup();
  const ws = issue.workspace_id;
  const client = useQueryClient();
  const [show, setShow] = useState(false);
  const [opened, setOpened] = useState("");
  const query = useQuery({
    queryKey: ["requirements", ws, issue.id, "current", issue.description_revision ?? issue.revision],
    queryFn: ({ signal }) => api.requirement(ws, issue.id, signal),
    refetchInterval: 30_000,
    staleTime: 0,
  });
  const children = useQuery({
    queryKey: ["requirements", ws, issue.id, "children"],
    queryFn: ({ signal }) => api.requirementChildren(ws, issue.id, signal),
    refetchOnMount: "always",
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const current = query.data;
  const baseline = current?.confirmed_revision;
  const document = useIssueVersion(issue.id, show && baseline ? baseline : undefined);
  const review = current?.active_review;
  const agent = issue.assignee_type === "agent" ? issue.assignee_id : null;
  const confirmed = baseline && current?.accepted_revision === baseline;
  const known = children.isSuccess && !children.isFetching && !children.isStale;
  const ready =
    known &&
    children.data.some((child) => issueBehavesAs(child, "done")) &&
    children.data.every((child) => issueBehavesAsAny(child, CLOSED_CATEGORIES));
  const kind = current?.unconfirmed_change
    ? "change"
    : !baseline
      ? "confirmation"
      : ready && !confirmed
        ? "acceptance"
        : known && !ready
          ? "breakdown"
          : null;
  const post = useMutation({
    mutationFn: async () => {
      if (
        !agent ||
        !current ||
        review ||
        !kind ||
        query.isError ||
        ws !== useWorkspaceStore.getState().currentWorkspaceId
      ) {
        throw new Error("Requirement changed");
      }
      const name = getName("agent", agent).replace(/[[\]\\()]/g, (character) => "\\" + character);
      const instruction = t("requirement.request_" + kind);
      const posted = await api.createComment(
        issue.id,
        `[@${name}](mention://agent/${agent}) ${instruction}`,
        { workspaceId: ws },
      );
      if (!posted.id) throw new Error("Unconfirmed request");
      return kind;
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: issueKeys.all(ws) }),
        client.invalidateQueries({ queryKey: ["requirements", ws, issue.id] }),
      ]),
  });
  const status = current?.unconfirmed_change
    ? "change_draft"
    : !baseline
      ? "not_submitted"
      : confirmed && ready
        ? "accepted"
        : ready
          ? "awaiting_acceptance"
          : known && !children.data.length
            ? "awaiting_breakdown"
            : "confirmed";
  const submitted = post.isSuccess && post.data === kind;
  return (
    <View className="gap-2 rounded-lg border border-border p-3">
      <Text className="font-semibold">{t("requirement.marker")}</Text>
      {query.isError || children.isError ? (
        <Button
          variant="outline"
          onPress={() => {
            void query.refetch();
            void children.refetch();
          }}
        >
          <Text>{t("requirement.reload")}</Text>
        </Button>
      ) : (
        current && (
          <Text>
            {review
              ? t("requirement.waiting_for", {
                  name: getName("member", review.recipient_id),
                  revision: review.revision,
                })
              : t("requirement." + status)}
          </Text>
        )
      )}
      {!!baseline && (
        <Button
          variant="outline"
          size="sm"
          accessibilityState={{ expanded: show }}
          onPress={() => setShow(!show)}
        >
          <Text>{t("requirement.baseline_version", { revision: baseline })}</Text>
        </Button>
      )}
      {show &&
        !!baseline &&
        (document.isError ? (
          <Button variant="outline" onPress={() => void document.refetch()}>
            <Text>{t("requirement.reload")}</Text>
          </Button>
        ) : (
          <Text selectable>{document.data?.content ?? t("requirement.loading_review")}</Text>
        ))}
      {review ? (
        <>
          <Button
            variant="outline"
            accessibilityState={{ expanded: opened === review.id }}
            onPress={() => setOpened(opened === review.id ? "" : review.id)}
          >
            <Text>{t("requirement.open_review")}</Text>
          </Button>
          {opened === review.id && <HumanRequestCard requestId={review.id} />}
        </>
      ) : (
        current &&
        kind &&
        (agent ? (
          <Button
            disabled={post.isPending || submitted || query.isError || query.isFetching}
            onPress={() => post.mutate()}
          >
            <Text>
              {t(
                kind === "acceptance"
                  ? "requirement.submit_acceptance"
                  : kind === "breakdown"
                    ? "requirement.submit_breakdown"
                    : "requirement.submit_review",
              )}
            </Text>
          </Button>
        ) : (
          <Text>{t("requirement.assign_agent")}</Text>
        ))
      )}
      {submitted && !review && (
        <Text accessibilityLiveRegion="polite">{t("requirement.request_posted")}</Text>
      )}
      {post.isError && (
        <Text className="text-destructive" accessibilityRole="alert">
          {t("common:human_request.submit_failed")}
        </Text>
      )}
      {children.data?.map((row) => (
        <Text
          key={row.id}
          accessibilityRole="link"
          className="py-2 text-brand"
          onPress={() => slug && router.push(`/${slug}/issue/${row.id}`)}
        >
          {row.identifier} · {row.title}
        </Text>
      ))}
    </View>
  );
}
