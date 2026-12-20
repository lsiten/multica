/**
 * Edit issue title / description. Modal presentation, configured in
 * `[workspace]/_layout.tsx`. Save runs the optimistic `useUpdateIssue`
 * mutation; modal dismisses on success.
 *
 * Mirrors `project/[id]/edit.tsx` so users get the same gesture on both
 * record types (cancel/save in header, dirty Alert on dismiss-while-dirty).
 *
 * Description uses `useMentionInput` + `<DescriptionField>` so the @-mention
 * pipeline matches `new-issue.tsx`. v1 note: existing mentions in the
 * server-side description render as raw markdown text while editing because
 * there's no markdown-to-marker deserializer yet — `serialize()` still
 * produces a valid round-trip since unparsed `[@name](mention://...)` literals
 * pass through unchanged. New @-mentions added during the edit get serialized
 * normally via the marker pipeline.
 *
 * Properties (status / priority / assignee / labels / project / due_date)
 * are NOT edited here — they have dedicated chip pickers on the detail page.
 * This screen only owns the two free-text fields.
 */
import { useCallback, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { stripChannelMediaMarkers } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/data/api";
import { DescriptionField } from "@/components/issue/description-field";
import { MentionSuggestionBar } from "@/components/issue/mention-suggestion-bar";
import { MOBILE_PLACEHOLDER_COLOR } from "@/components/ui/input-tokens";
import { issueDetailOptions } from "@/data/queries/issues";
import { useUpdateIssue } from "@/data/mutations/issues";
import {
  buildIssueTextUpdate,
  resolveIssueText,
  isIssueTextConflict,
  mergeConflictSnapshot,
  conflictReviewText,
} from "@/data/issue-edit";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { useMentionInput } from "@/lib/use-mention-input";

export default function EditIssue() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const { t } = useT("issues");
  const detail = useQuery(issueDetailOptions(wsId, id));
  const update = useUpdateIssue(id);

  const [title, setTitle] = useState("");
  const [initialTitle, setInitialTitle] = useState("");
  const [initialDescription, setInitialDescription] = useState("");
  const [baseRevision, setBaseRevision] = useState<number>();
  const description = useMentionInput();
  const [seeded, setSeeded] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [review, setReview] = useState<{
    merge: ReturnType<typeof mergeConflictSnapshot>;
    refreshed: boolean;
  } | null>(null);
  const conflict = review !== null;
  const reloadConflict = useCallback(async () => {
    const result = await detail.refetch();
    if (result.isSuccess && result.data?.id && result.data.workspace_id === wsId) {
      setReview((active) => (active ? { ...active, refreshed: true } : null));
    }
  }, [detail, wsId]);
  // Seed once when data arrives, before committing the form. Background
  // refetches must not overwrite edits already in progress.
  const setDescriptionText = description.setText;

  if (detail.data && !seeded) {
    setTitle(detail.data.title);
    setInitialTitle(detail.data.title);
    const initial = detail.data.description ?? "";
    setDescriptionText(stripChannelMediaMarkers(initial));
    setInitialDescription(initial);
    setBaseRevision(detail.data.description_revision);
    setSeeded(true);
  }

  const currentDescription = description.serialize();

  const base = { title: initialTitle, description: initialDescription, description_revision: baseRevision };
  const patch = buildIssueTextUpdate(title, currentDescription, base);
  const dirty = seeded && Object.keys(patch).length > 0;
  const canSave =
    !!detail.data && !conflict && title.trim().length > 0 && dirty && !update.isPending && !dictating;
  const current = detail.data;
  const refreshed =
    review?.refreshed &&
    !detail.isFetching &&
    detail.isSuccess &&
    current?.id &&
    current.workspace_id === wsId
      ? conflictReviewText(current, review.merge)
      : null;
  const resolveConflict = (keepEdits: boolean) => {
    if (!refreshed) return;
    const latest = refreshed;
    const next = resolveIssueText(base, { title, description: currentDescription }, latest, keepEdits);
    setTitle(next.title);
    if (!keepEdits || next.description !== currentDescription) {
      description.reset();
      setDescriptionText(next.description);
    }
    setInitialTitle(latest.title);
    setInitialDescription(latest.description);
    setBaseRevision(latest.description_revision);
    setReview(null);
    update.reset();
  };

  const onCancel = useCallback(() => {
    if (update.isPending) return;
    if (!dirty) {
      router.back();
      return;
    }
    Alert.alert(t("form.discard_title"), t("form.discard_message_issue"), [
      { text: t("form.keep_editing"), style: "cancel" },
      {
        text: t("common:actions.discard"),
        style: "destructive",
        onPress: () => router.back(),
      },
    ]);
  }, [dirty, t, update.isPending]);

  const onSave = () => {
    if (!canSave) return;
    void update.mutateAsync(patch).then(
      () => {
        if (useWorkspaceStore.getState().currentWorkspaceId === wsId) router.back();
      },
      (error: unknown) => {
        if (useWorkspaceStore.getState().currentWorkspaceId !== wsId) return;
        if (error instanceof ApiError && isIssueTextConflict(error.status, error.body)) {
          setReview({ merge: mergeConflictSnapshot(error.body), refreshed: false });
          void reloadConflict();
          return;
        }
        Alert.alert(
          t("form.save_failed"),
          error instanceof Error ? error.message : t("common:states.error"),
        );
      },
    );
  };

  const headerLeft = useCallback(
    () => (
      <Pressable onPress={onCancel} className="px-1 py-1">
        <Text className="text-base text-brand">{t("common:actions.cancel")}</Text>
      </Pressable>
    ),
    [onCancel, t],
  );

  const headerRight = () => (
    <Pressable
      onPress={onSave}
      disabled={!canSave}
      className={canSave ? "px-1 py-1" : "px-1 py-1 opacity-40"}
    >
      <Text className="text-base text-brand font-semibold">
        {update.isPending ? t("edit.saving") : t("edit.save")}
      </Text>
    </Pressable>
  );

  return (
    <>
      <Stack.Screen
        options={{ headerLeft, headerRight, gestureEnabled: !dirty && !update.isPending && !dictating }}
      />
      <KeyboardAvoidingView
        className="flex-1 bg-background"
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          className="flex-1"
          contentContainerClassName="px-4 pt-4 pb-6 gap-4"
          keyboardShouldPersistTaps="handled"
        >
          {!detail.data && detail.isError ? (
            <View className="gap-3">
              <Text accessibilityRole="alert" className="text-sm text-destructive">
                {detail.error instanceof ApiError &&
                (detail.error.status === 403 || detail.error.status === 404)
                  ? t("common:states.record_unavailable")
                  : t("common:states.load_failed")}
              </Text>
              <Button
                variant="outline"
                onPress={() => {
                  void detail.refetch();
                }}
                disabled={detail.isFetching}
              >
                <Text>{t("common:actions.retry")}</Text>
              </Button>
            </View>
          ) : !detail.data ? (
            <Text className="text-sm text-muted-foreground">{t("common:states.loading")}</Text>
          ) : (
            <>
              {conflict && (
                <View className="gap-2 rounded-lg border border-border p-3">
                  <Text accessibilityRole="alert" className="font-semibold">
                    {t("edit.changed")}
                  </Text>
                  <Text className="text-sm text-muted-foreground">{t("edit.review")}</Text>
                  {refreshed ? (
                    <>
                      <Text className="font-semibold">{t("edit.latest")}</Text>
                      <Text selectable>{refreshed.title}</Text>
                      <Text selectable>
                        {stripChannelMediaMarkers(refreshed.description) || t("edit.empty")}
                      </Text>
                      <Button variant="outline" onPress={() => resolveConflict(true)}>
                        <Text>{t("edit.keep")}</Text>
                      </Button>
                      <Button
                        variant="outline"
                        onPress={() =>
                          Alert.alert(t("form.discard_title"), t("form.discard_message_issue"), [
                            { text: t("form.keep_editing"), style: "cancel" },
                            {
                              text: t("edit.load"),
                              style: "destructive",
                              onPress: () => resolveConflict(false),
                            },
                          ])
                        }
                      >
                        <Text>{t("edit.load")}</Text>
                      </Button>
                    </>
                  ) : (
                    <Button
                      disabled={detail.isFetching}
                      variant="outline"
                      onPress={() => void reloadConflict()}
                    >
                      <Text>{t(detail.isFetching ? "common:states.loading" : "common:actions.retry")}</Text>
                    </Button>
                  )}
                </View>
              )}
              <Field label={t("common:fields.title")}>
                <TextInput
                  value={title}
                  onChangeText={setTitle}
                  placeholder={t("new.title_placeholder")}
                  placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
                  className="text-base text-foreground bg-secondary/50 rounded-md px-3 py-2"
                  returnKeyType="next"
                  editable={!update.isPending && !conflict}
                />
              </Field>

              <Field label={t("common:fields.description")}>
                <DescriptionField
                  description={description}
                  disabled={update.isPending || conflict}
                  scope={JSON.stringify(["edit-issue", id])}
                  dictating={dictating}
                  onDictating={setDictating}
                />
              </Field>
            </>
          )}
        </ScrollView>
        {/* Mention suggestion bar floats above the keyboard while the user
            is mid-@. Outside the ScrollView so it doesn't scroll with the
            form body. */}
        <MentionSuggestionBar {...description.suggestionBar} />
      </KeyboardAvoidingView>
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View className="gap-1.5">
      <Text className="text-xs uppercase tracking-wider text-muted-foreground">{label}</Text>
      {children}
    </View>
  );
}
