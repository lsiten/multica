import { useCallback } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { ProjectDirectorySource } from "@/data/project-directory";
import {
  beginGitAttempt, canCancelGitAttempt, gitAttemptKey, isActiveGitAttempt, isFinishedGitAttempt, resetGitAttempt,
  runGitAttempt, useProjectGitAttempts,
} from "@/data/project-git-handoff-attempt";
import { useT } from "@/lib/i18n";
import { ProjectGitHandoffForm } from "./project-git-handoff-form";
import { ProjectHandoffProgress } from "./project-handoff-progress";
import { useProjectHandoffStatus } from "./use-project-handoff-status";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly head: string;
  readonly onClose: () => void;
};

export function ProjectGitHandoffModal({ source, head, onClose }: Props) {
  const { t } = useT("projects");
  const key = gitAttemptKey(source, head);
  const attempt = useProjectGitAttempts((state) => state[key]);
  const readStatus = useCallback((signal: AbortSignal) =>
    runGitAttempt({ key, action: "status", signal }), [key]);
  const retryAt = useCallback(() => useProjectGitAttempts.getState()[key]?.statusRetryAt, [key]);
  const active = !!attempt && isActiveGitAttempt(attempt);
  const statusMonitor = useProjectHandoffStatus({
    workspaceId: source.workspaceId,
    attemptId: attempt?.request.id,
    destinationId: attempt?.request.destination.runtime_id,
    retryAt,
    enabled: !!attempt && !attempt.pending && !attempt.problem && attempt.activity.idleReads < 20 && active,
    recover: active && (!attempt?.pending || attempt.pending === "status") &&
      (!attempt?.problem || attempt.problem === "status_unconfirmed"),
  }, readStatus);
  const cancel = () => {
    void runGitAttempt({ key, action: "cancel" });
    statusMonitor.abort();
  };

  const state = attempt?.receipt?.state;
  const progress = !attempt?.problem && attempt?.pending !== "cancel" && state === "receiving" ? attempt?.receipt?.progress : undefined;
  const message = attempt?.pending === "cancel" ? t("handoff.canceling") :
    attempt?.pending === "start" ? t("git_handoff.starting") :
      attempt?.problem === "rejected" || state === "failed" ? t("git_handoff.failed") :
        attempt?.problem || !state || state === "unknown" ? t("git_handoff.unknown") :
          state === "copied" ? t("git_handoff.copied") :
            state === "canceled" ? t("handoff.canceled") :
              state === "starting" ? t("git_handoff.starting") : t("git_handoff.receiving");

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
          <Text className="flex-1 font-semibold" accessibilityRole="header">{t("git_handoff.send")}</Text>
          <Button variant="ghost" onPress={onClose}><Text>{t("common:actions.close")}</Text></Button>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 p-4">
          <Text selectable className="font-mono text-xs text-muted-foreground">{head}</Text>
          {attempt ? (
            <>
              {progress
                ? <ProjectHandoffProgress progress={progress} receivingLabel={t("git_handoff.receiving")} />
                : <Text accessibilityLiveRegion="polite">{message}</Text>}
              {attempt.receipt?.isolated_ref && <Text selectable className="font-mono text-xs">{attempt.receipt.isolated_ref}</Text>}
              <View className="flex-row flex-wrap gap-2">
                {canCancelGitAttempt(attempt) && (
                  <Button variant="outline" onPress={cancel}><Text>{t("handoff.cancel")}</Text></Button>
                )}
                {!attempt.pending && (isActiveGitAttempt(attempt) || state === "unknown" || (attempt.problem && attempt.problem !== "rejected")) && (
                  <Button variant="outline" onPress={statusMonitor.check}><Text>{t("handoff.check")}</Text></Button>
                )}
                {!attempt.pending && attempt.problem === "start_unconfirmed" && (
                  <Button variant="outline" onPress={() => void runGitAttempt({ key, action: "start" })}><Text>{t("common:actions.retry")}</Text></Button>
                )}
                {isFinishedGitAttempt(attempt) && (
                  <Button variant="outline" onPress={() => resetGitAttempt(key)}><Text>{t("handoff.another")}</Text></Button>
                )}
              </View>
            </>
          ) : (
            <ProjectGitHandoffForm source={source} head={head} onSend={(request, sender) => {
              const attemptKey = beginGitAttempt(source, request, sender);
              if (attemptKey) void runGitAttempt({ key: attemptKey, action: "start" });
            }} />
          )}
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}
