import { useCallback } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { HandoffSelection } from "@/data/project-handoff";
import {
  beginProjectHandoff, canCancelProjectHandoff, canCompleteProjectHandoff, isActiveHandoff,
  isFinishedProjectHandoff, projectHandoffKey, resetProjectHandoff, runProjectHandoff, useProjectHandoffAttempts,
} from "@/data/project-handoff-attempt";
import { useT } from "@/lib/i18n";
import { ProjectHandoffForm } from "./project-handoff-form";
import { ProjectHandoffProgress } from "./project-handoff-progress";
import { useProjectHandoffStatus } from "./use-project-handoff-status";

type Props = {
  readonly selection: HandoffSelection;
  readonly onClose: () => void;
};

export function ProjectHandoffModal({ selection, onClose }: Props) {
  const client = useQueryClient();
  const { t } = useT("projects");
  const key = projectHandoffKey(selection);
  const attempt = useProjectHandoffAttempts((state) => state[key]);
  const readStatus = useCallback((signal: AbortSignal) =>
    runProjectHandoff(client, { key, action: "status", signal }), [client, key]);
  const retryAt = useCallback(() => useProjectHandoffAttempts.getState()[key]?.statusRetryAt, [key]);
  const active = !!attempt && isActiveHandoff(attempt);
  const receipt = attempt?.receipt;
  const moveUnconfirmed = attempt?.problem === "move_unconfirmed" || receipt?.error === "workspace_handoff_source_unconfirmed";
  const finishing = attempt?.pending === "complete";
  const statusMonitor = useProjectHandoffStatus({
    workspaceId: selection.source.workspaceId,
    attemptId: attempt?.request.id,
    destinationId: attempt?.request.destination.runtime_id,
    retryAt,
    enabled: !!attempt && !attempt.pending && !attempt.problem && attempt.activity.idleReads < 20 && active,
    recover: finishing || ((!attempt?.pending || attempt.pending === "status") && (moveUnconfirmed ||
      (active && (!attempt?.problem || attempt.problem === "status_unconfirmed")))),
    mode: finishing ? "finishing-move" : moveUnconfirmed ? "move-receipt" : "transfer",
  }, readStatus);

  const moving = selection.intent === "move";
  const title = t(moving ? "handoff.move" : "handoff.copy");
  const state = receipt?.state;
  const startStatus = moving ? "starting_move" : "starting";
  const status = !attempt ? undefined :
    attempt.pending === "complete" ? "finishing" :
      attempt.pending === "cancel" ? "canceling" :
        attempt.pending === "start" ? startStatus :
          attempt.problem ? attempt.problem :
            receipt?.error === "workspace_handoff_source_unconfirmed" ? "move_unconfirmed" :
              state === "failed" && receipt?.error === "workspace_handoff_destination_exists" ? "destination_exists" :
                state === "starting" ? startStatus :
                  state === "moved" && receipt?.result?.moved ? "moved_directly" :
                    state === "copied" && receipt?.error ? "retained" :
                      state === "copied" && moving ? "ready_to_move" : state;
  const progress = status === "receiving" ? receipt?.progress : undefined;
  const run = (action: "start" | "cancel" | "complete") => void runProjectHandoff(client, { key, action });
  const cancel = () => {
    run("cancel");
    statusMonitor.abort();
  };

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
          <Text className="flex-1 font-semibold" accessibilityRole="header">{title}</Text>
          <Button variant="ghost" onPress={onClose}><Text>{t("common:actions.close")}</Text></Button>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 p-4">
          <Text className="text-sm text-muted-foreground" numberOfLines={3}>{selection.path}</Text>
          {attempt ? (
            <>
              <Text className="font-medium">{attempt.target.label}</Text>
              <Text className="text-sm text-muted-foreground">{attempt.request.destination.relative_path}</Text>
              {progress
                ? <ProjectHandoffProgress progress={progress} receivingLabel={t("handoff.receiving")} />
                : status && <Text className="text-sm" accessibilityLiveRegion="polite">{t(`handoff.${status}`)}</Text>}
              <View className="flex-row flex-wrap gap-2">
                {canCompleteProjectHandoff(attempt) && (
                  <Button onPress={() => run("complete")}><Text>{t("handoff.finish_move")}</Text></Button>
                )}
                {canCancelProjectHandoff(attempt) && (
                  <Button variant="outline" onPress={cancel}><Text>{t("handoff.cancel")}</Text></Button>
                )}
                {!attempt.pending && (active || state === "unknown" || (attempt.problem && attempt.problem !== "rejected")) && (
                  <Button variant="outline" onPress={statusMonitor.check}><Text>{t("handoff.check")}</Text></Button>
                )}
                {!attempt.pending && attempt.problem === "start_unconfirmed" && (
                  <Button variant="outline" onPress={() => run("start")}><Text>{t("common:actions.retry")}</Text></Button>
                )}
                {(isFinishedProjectHandoff(attempt) || attempt.problem === "rejected") && (
                  <Button variant="outline" onPress={() => resetProjectHandoff(key)}><Text>{t("handoff.another")}</Text></Button>
                )}
              </View>
            </>
          ) : (
            <ProjectHandoffForm selection={selection} onStart={(target, path) => {
              if (beginProjectHandoff(selection, target, path)) run("start");
            }} />
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
