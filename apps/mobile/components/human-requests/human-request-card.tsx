import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, AppState, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { HumanRequest, HumanRequestAnswer } from "@multica/core/types";
import { router } from "expo-router";
import { isRequirementReviewCard } from "@multica/core/human-requests/requirements";
import { useAuthStore } from "@/data/auth-store";
import { BreakdownReview, RequirementReview, useReviewDocuments } from "./requirement-review";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { useWorkspaceStore } from "@/data/workspace-store";
import { humanRequestKeys, humanRequestOptions, useHumanRequestExpiry, useRespondHumanRequest } from "@/data/queries/human-requests";
import { useT } from "@/lib/i18n";

export function HumanRequestCard({ requestId, fallbackContent }: { requestId: string; fallbackContent?: string }) {
  const workspaceId = useWorkspaceStore(s => s.currentWorkspaceId);
  const query = useQuery(humanRequestOptions(workspaceId, requestId));
  useHumanRequestExpiry(query.data);
  const { t } = useT("common");
  if (query.isError || !query.data) return <View className="gap-2">
    {fallbackContent && <Text>{fallbackContent}</Text>}
    {query.isPending ? <ActivityIndicator accessibilityLabel={t("human_request.loading")} /> : <>
      <Text accessibilityRole="alert">{t("human_request.load_failed")}</Text>
      <Button variant="outline" onPress={() => void query.refetch()}><Text>{t("human_request.retry")}</Text></Button>
    </>}
  </View>;
  return <HumanRequestContent key={`${query.data.id}:${query.data.revision}`} request={query.data} />;
}

function HumanRequestContent({ request }: { request: HumanRequest }) {
  const { t } = useT("common");
  const [answer, setAnswer] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const submit = useRespondHumanRequest(request.id);
  const client = useQueryClient();
  const workspaceId = useWorkspaceStore(s => s.currentWorkspaceId);
  const slug = useWorkspaceStore(s => s.currentWorkspaceSlug);
  const userId = useAuthStore(s => s.user?.id);
  const isReview = isRequirementReviewCard(request);
  const breakdown = request.payload.key === "requirement-breakdown";
  const docs = useReviewDocuments(request, isReview && (request.status === "pending" || request.status === "answered"));
  const payload = request.payload;
  const [now, setNow] = useState(Date.now);
  const expiry = Date.parse(request.expires_at);
  useEffect(() => {
    if (request.status !== "pending" || expiry <= now) return;
    const recheck = () => setNow(Date.now());
    const timer = setTimeout(recheck, Math.min(2_147_483_647, Math.max(0, expiry - Date.now())));
    const listener = AppState.addEventListener("change", (state) => { if (state === "active") recheck(); });
    return () => { clearTimeout(timer); listener.remove(); };
  }, [expiry, request.status, now]);
  const pending = request.status === "pending" && expiry > now;
  const actionable = pending && request.can_respond && request.recipient_id === userId &&
    workspaceId === request.workspace_id && payload.kind !== "unknown";
  const blocked = submit.isPending || (isReview && !docs.ready);
  const send = (decision: HumanRequestAnswer["decision"], value?: string) => {
    const latest = client.getQueryData<HumanRequest>(humanRequestKeys.detail(workspaceId, request.id));
    if (!actionable || submit.isPending || (decision !== "reject" && blocked) || Date.now() >= expiry ||
      useAuthStore.getState().user?.id !== request.recipient_id ||
      useWorkspaceStore.getState().currentWorkspaceId !== request.workspace_id ||
      latest?.revision !== request.revision || latest.status !== "pending" || !latest.can_respond) return;
    submit.mutate({ revision: request.revision, decision, ...(value ? { answer: value } : {}) });
  };
  const primary = () => {
    if (payload.kind === "confirmation") {
      Alert.alert(payload.title, payload.impact || payload.next, [{ text: t("human_request.decline"), style: "cancel" }, { text: payload.action_label, onPress: () => send("approve") }]);
      return;
    }
    send(payload.kind === "manual" ? "completed" : "input", payload.kind === "input" ? answer : undefined);
  };
  const status = request.status === "answered" ? t("human_request.received") : request.status === "declined" ? t("human_request.declined") : request.status === "cancelled" ? t("human_request.cancelled") : request.status === "expired" || !pending && request.status === "pending" ? t("human_request.expired") : t("human_request.unavailable");
  return <View className="gap-3 rounded-lg border border-border bg-card p-4" accessibilityLabel={payload.title}>
    <Text className="font-semibold text-foreground">{payload.title}</Text>
    {pending && <>
      {payload.steps.map((step, index) => <Text key={index}>{index+1}. {step}</Text>)}
      {payload.impact && <Text>{payload.impact}</Text>}
      {!isReview && payload.affected_issue_ids?.length ? <Text className="text-sm text-muted-foreground">
        {t("human_request.affected_subissues", {
          count: payload.affected_issue_ids.length,
          ids: payload.affected_issue_ids.join(", "),
        })}
      </Text> : null}
      <Text className="text-sm text-muted-foreground">{payload.next}</Text>
    </>}
    {isReview && (pending || request.status === "answered") && <RequirementReview
      request={request} choice={pending ? answer : request.response?.answer ?? ""} docs={docs} />}
    {payload.verification && pending && <Text className="text-sm">{payload.verification}</Text>}
    {request.status === "answered" && breakdown && request.response?.created_issue_ids?.map((id, index) =>
      <Text key={id} accessibilityRole="link" className="text-brand" onPress={() => slug && router.push(`/${slug}/issue/${id}`)}>
        {t("issues:requirement.plan_created", { number: index + 1 })}
      </Text>)}
    {payload.details && <>
      <Button variant="ghost" onPress={() => setDetailsOpen(!detailsOpen)} accessibilityState={{ expanded: detailsOpen }}><Text>{t("human_request.details")}</Text></Button>
      {detailsOpen && <Text className="text-sm text-muted-foreground">{payload.details}</Text>}
    </>}
    {!pending && <Text accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">{status}</Text>}
    {pending && !actionable && <Text className="text-sm text-muted-foreground">{payload.kind === "unknown" ? t("human_request.unavailable") : t("human_request.other_member")}</Text>}
    {actionable && <>
      {breakdown && <BreakdownReview request={request} disabled={blocked} submit={(value) => send("input", value)} />}
      {!breakdown && payload.kind === "input" && <View className="gap-1"><Text>{payload.input_label}</Text><AutosizeTextArea accessibilityLabel={payload.input_label} value={answer} onChangeText={setAnswer} editable={!submit.isPending} maxLength={2000} /></View>}
      <View className="gap-2">
        {!breakdown && (payload.kind === "choice" ? <>
          {payload.choices.map((choice) => <Button key={choice.id}
            variant={(isReview ? answer === choice.id : choice.recommended) ? "default" : "outline"}
            accessibilityState={isReview ? { selected: answer === choice.id } : undefined} disabled={submit.isPending}
            onPress={() => isReview ? setAnswer(choice.id) : send("choice", choice.id)}>
            <Text>{choice.label}{choice.recommended ? " · " + t("human_request.recommended") : ""}</Text>
          </Button>)}
          {isReview && <Button disabled={blocked || !answer} onPress={() => send("choice", answer)}>
            <Text>{payload.action_label}</Text>
          </Button>}
        </> : <Button disabled={blocked || payload.kind === "input" && !answer.trim()} onPress={primary}>
          <Text>{payload.action_label}</Text>
        </Button>)}
        <Button variant="outline" disabled={submit.isPending} onPress={() => send("reject")}><Text>{t("human_request.decline")}</Text></Button>
      </View>
      {submit.isPending && <ActivityIndicator accessibilityLabel={t("human_request.submitting")} />}
      {submit.isError && <View className="gap-2"><Text accessibilityRole="alert" className="text-destructive">{t("human_request.submit_failed")}</Text><Button variant="outline" onPress={() => { submit.reset(); void client.invalidateQueries({ queryKey: humanRequestKeys.detail(workspaceId, request.id) }); }}><Text>{t("human_request.refresh")}</Text></Button></View>}
    </>}
  </View>;
}
