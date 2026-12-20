import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { humanTextAnswerLabel } from "@multica/core/human-requests/text-answer";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api, ApiError } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { chatKeys } from "@/data/queries/chat";
import { issueKeys } from "@/data/queries/issues";
import { humanRequestKeys, useHumanRequestSync } from "@/data/queries/human-requests";
import { resolveTextAnswer, textRequests, type AnswerSelection } from "@/lib/human-text-reply";
import { useT } from "@/lib/i18n";

type Preview = AnswerSelection & { scope: string; text: string };
export type ReplyScope = { channel: "chat" | "comment"; scopeId: string };

export function useHumanTextAnswer(
  scope: ReplyScope | undefined,
  text: string,
  change: (value: string) => void,
  eligible: boolean,
  busy: boolean,
) {
  const { t } = useT("common");
  const client = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspaceId) ?? "";
  const member = useAuthStore((s) => s.user?.id) ?? "";
  const { channel, scopeId } = scope ?? { channel: "comment", scopeId: "" };
  const target = { workspaceId, channel, scopeId };
  const key = JSON.stringify([workspaceId, member, channel, scopeId]);
  const enabled = !!(workspaceId && member && scopeId);
  const query = useQuery({
    queryKey: [...humanRequestKeys.all(workspaceId), "composer", member, channel, scopeId],
    queryFn: ({ signal }) => api.listHumanRequests(target, signal),
    enabled,
    retry: false,
  });
  useHumanRequestSync();
  const [selection, setSelection] = useState<{ scope: string; target: AnswerSelection | "plain" }>();
  const [snapshot, setSnapshot] = useState<Preview>();
  const [error, setError] = useState("");
  const pending = useRef(false);
  const chosen = selection?.scope === key ? selection.target : undefined;
  const plain = chosen === "plain";
  const selected = chosen && chosen !== "plain" ? chosen : null;
  const rows = textRequests(query.data ?? [], target, member);
  const seen = snapshot?.scope === key && snapshot.text === text ? snapshot : null;
  const resolved = resolveTextAnswer(rows, text, selected, seen);
  const candidate = resolved.kind === "answer" ? resolved.request : null;
  // Freeze the request the member actually saw. A revision change alone
  // must not rebind already typed text to the new version.
  if (!seen && candidate && eligible && !plain) {
    setSnapshot({ scope: key, text, id: candidate.id, revision: candidate.revision });
  } else if (snapshot && !seen && !candidate) {
    setSnapshot(undefined);
  }
  const [lastInput, setLastInput] = useState({ scope: key, text });
  if (lastInput.scope !== key || lastInput.text !== text) {
    setLastInput({ scope: key, text });
    setError("");
  }
  const choose = (next?: AnswerSelection | "plain") => {
    setSnapshot(undefined);
    setError("");
    setSelection(next ? { scope: key, target: next } : undefined);
  };
  const refresh = () => client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) });
  const bound = !!seen || !!selected;
  const active = enabled && !plain && (bound || (eligible && rows.length > 0));
  const submit = async (): Promise<"ordinary" | "answered" | "blocked"> => {
    if (!enabled || plain || (!eligible && !bound)) return "ordinary";
    if (pending.current) return "blocked";
    const current = resolveTextAnswer(textRequests(query.data ?? [], target, member), text, selected, seen);
    if (current.kind === "ordinary" && !query.isPending && !query.isError) return "ordinary";
    if (query.isError || query.isPending || current.kind === "stale") {
      setError(t("human_request.reply_stale"));
      void refresh();
      return "blocked";
    }
    if (
      !eligible ||
      current.kind !== "answer" ||
      !seen ||
      seen.id !== current.request.id ||
      seen.revision !== current.request.revision
    ) {
      setError(
        t(
          current.kind === "unmatched" || !eligible
            ? "human_request.reply_no_match"
            : "human_request.reply_choose_target",
        ),
      );
      return "blocked";
    }
    pending.current = true;
    try {
      const result = await api.replyHumanRequest(target, seen.id, seen.revision, text);
      client.setQueryData(humanRequestKeys.detail(workspaceId, result.id), result);
      for (const queryKey of [
        ["issue-progress", workspaceId],
        ["requirements", workspaceId],
        ["project-delivery", workspaceId],
        ...(channel === "chat"
          ? [chatKeys.messages(scopeId), chatKeys.pendingTask(scopeId), chatKeys.sessions(workspaceId)]
          : [issueKeys.timeline(workspaceId, scopeId), issueKeys.detail(workspaceId, scopeId)]),
      ])
        void client.invalidateQueries({ queryKey });
      choose();
      return "answered";
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0;
      setError(
        t(
          status === 409
            ? "human_request.reply_stale"
            : status === 404
              ? "human_request.reply_unsupported"
              : "human_request.submit_failed",
        ),
      );
      return "blocked";
    } finally {
      pending.current = false;
      void refresh();
    }
  };
  const question =
    rows.find((row) => row.id === selected?.id && row.revision === selected.revision) ??
    candidate ??
    (rows.length === 1 ? rows[0] : null);
  const visible = active || (enabled && (!!error || plain));
  const controls = visible && (
    <View className="gap-1 rounded-md bg-secondary px-2 py-1">
      <View className="flex-row items-center gap-2">
        <ScrollView
          className="min-w-0 flex-1"
          horizontal
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-2"
        >
          {rows.map((row) => (
            <Button
              key={row.id}
              accessibilityLabel={t("human_request.reply_target") + " · " + row.payload.title}
              className="max-w-48"
              size="sm"
              disabled={busy}
              variant={row.id === selected?.id ? "default" : "outline"}
              onPress={() => choose({ id: row.id, revision: row.revision })}
            >
              <Text numberOfLines={1} className="shrink">
                {t("human_request.reply_target")} · {row.payload.title}
              </Text>
            </Button>
          ))}
        </ScrollView>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onPress={() => choose(plain ? undefined : "plain")}
        >
          <Text>{t(plain ? "human_request.reply_auto" : "human_request.reply_plain")}</Text>
        </Button>
      </View>
      {!plain && question?.payload.kind === "choice" && (
        <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
          {question.payload.choices.map((option, index) => (
            <Button
              key={option.id}
              disabled={busy}
              variant="ghost"
              size="sm"
              onPress={() => {
                choose({ id: question.id, revision: question.revision });
                change(option.label);
              }}
            >
              <Text>
                {String.fromCharCode(65 + index)} · {option.label}
              </Text>
            </Button>
          ))}
        </ScrollView>
      )}
      {!plain && question?.payload.kind === "input" && <Text>{question.payload.input_label}</Text>}
      {!plain && eligible && resolved.kind === "answer" && (
        <Text className="text-sm text-brand">
          {t("human_request.reply_preview", {
            title: resolved.request.payload.title,
            answer: humanTextAnswerLabel(resolved.request, resolved.answer),
          })}
        </Text>
      )}
      {(error || (!plain && resolved.kind === "stale")) && (
        <Text accessibilityRole="alert" className="text-destructive">
          {error || t("human_request.reply_stale")}
        </Text>
      )}
    </View>
  );
  return { controls, submit, active, reset: () => choose() };
}
