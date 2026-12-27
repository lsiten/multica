import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { requirementNextStep } from "@multica/core/human-requests/requirements";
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
  const known = children.isSuccess && !children.isFetching && !children.isStale;
  const ready =
    known &&
    children.data.some((child) => issueBehavesAs(child, "done")) &&
    children.data.every((child) => issueBehavesAsAny(child, CLOSED_CATEGORIES));
  const step = current && requirementNextStep(current, known ? children.data.length : null, ready);
  const kind = step === "accepted" ? null : step;
  const mutationKey = ["requirement-review", ws, issue.id];
  const posting = useIsMutating({ mutationKey, exact: true }) > 0;
  const requestKey = JSON.stringify([ws, issue.id, issue.description_revision ?? issue.revision, baseline, agent, kind]);
  const post = useMutation({
    mutationKey,
    retry: false,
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
      const instruction = kind === "additional"
        ? `${t("requirement.request_breakdown")} ${t("requirement.only_missing")}`
        : t("requirement.request_" + kind);
      const posted = await api.createComment(
        issue.id,
        `[@${name}](mention://agent/${agent}) ${instruction}`,
        { workspaceId: ws },
      );
      if (!posted.id) throw new Error("Unconfirmed request");
      return requestKey;
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: issueKeys.all(ws) }),
        client.invalidateQueries({ queryKey: ["requirements", ws, issue.id] }),
      ]),
  });
  const status = step && {
    change: "change_draft", confirmation: "not_submitted", accepted: "accepted",
    acceptance: "awaiting_acceptance", breakdown: "awaiting_breakdown", additional: "delivery_pending",
  }[step];
  const reviewLabels: Record<string, string> = {
    "requirement-confirm": "waiting_confirmation",
    "requirement-change-review": "waiting_change",
    "requirement-breakdown": "waiting_breakdown",
    "requirement-acceptance": "waiting_acceptance",
  };
  const submitted = post.isSuccess && post.data === requestKey;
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
        current && (review || status) && (
          <Text>
            {review
              ? t("requirement." + (reviewLabels[review.key] ?? "waiting_for"), {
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
            variant={kind === "additional" ? "outline" : "default"}
            disabled={posting || submitted || query.isError || query.isFetching || children.isError}
            onPress={() => {
              if (!client.isMutating({ mutationKey, exact: true })) post.mutate();
            }}
          >
            <Text>
              {t(
                kind === "acceptance"
                  ? "requirement.submit_acceptance"
                  : kind === "breakdown"
                    ? "requirement.submit_breakdown"
                    : kind === "additional" ? "requirement.submit_additional" : "requirement.submit_review",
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
