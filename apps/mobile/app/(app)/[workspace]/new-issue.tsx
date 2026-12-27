/**
 * New issue creation modal — manual only.
 *
 * Layout follows Apple Reminders / Linear iOS / Things 3: one vertical
 * scrolling form (title → description → property chips), no sticky bottom
 * toolbar. Property chips are part of the form, not pinned above keyboard.
 * MentionSuggestionBar floats above keyboard only when the user is mid-@.
 *
 * No markdown toolbar / upload buttons in v1: mobile users creating an
 * issue rarely format markdown, and attachment upload is deferred to a
 * later release (see plan-issue-majestic-rabin.md "skip uploads").
 *
 * Mention pipeline shares `useMentionInput` with `issue/[id]/new-comment.tsx`
 * — both surfaces produce canonical `[@name](mention://type/id)` markdown
 * recognised by util.ParseMentions on the server.
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, TextInput, View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import type { Project } from "@multica/core/types";
import { Ionicons } from "@expo/vector-icons";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { SubmitIssueButton } from "@/components/issue/submit-issue-button";
import { CreateFormAttributeRow } from "@/components/issue/create-form-attribute-row";
import { MentionSuggestionBar } from "@/components/issue/mention-suggestion-bar";
import { DescriptionField } from "@/components/issue/description-field";
import { MOBILE_PLACEHOLDER_COLOR } from "@/components/ui/input-tokens";
import { useCreateIssue } from "@/data/mutations/issues";
import { projectDetailOptions } from "@/data/queries/projects";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useNewIssueDraftStore } from "@/data/stores/new-issue-draft-store";
import { useActorLookup } from "@/data/use-actor-name";
import { useIssueStatuses } from "@/lib/use-issue-statuses";
import { useColorScheme } from "@/lib/use-color-scheme";
import { THEME } from "@/lib/theme";
import { useMentionInput } from "@/lib/use-mention-input";
import { useT } from "@/lib/i18n";

export default function NewIssueModal() {
  const { kind, projectId } = useLocalSearchParams<{ kind?: string; projectId?: string }>();
  const target = kind === "requirement" && typeof projectId === "string" ? projectId : "";
  return target ? <ProjectRequirementForm key={target} target={target} /> : <NewIssueForm />;
}

function ProjectRequirementForm({ target }: { target: string }) {
  const { ws, member, loading } = useWorkspaceAccess();
  const project = useQuery(projectDetailOptions(ws, target));
  const { t } = useT("projects");
  if (loading || project.isPending) return <Text className="p-4">{t("delivery.loading")}</Text>;
  if (!member || !project.data || project.data.id !== target || project.data.workspace_id !== ws || project.data.archived_at) {
    return <Text className="p-4">{t("delivery.unavailable")}</Text>;
  }
  return <NewIssueForm key={target} requirementProject={project.data} />;
}

function NewIssueForm({ requirementProject }: { requirementProject?: Project }) {
  const { t } = useT("issues");
  const [kind, setKind] = useState<"task" | "requirement">(requirementProject ? "requirement" : "task");
  const [initialProject] = useState(requirementProject);
  const [title, setTitle] = useState("");
  const description = useMentionInput();
  const [dictating, setDictating] = useState(false);
  // Attribute chips (status / priority / assignee / due date / project)
  // live in `useNewIssueDraftStore` so the new-issue-picker/* formSheet
  // routes can read and write the same values without a parent-child
  // React relationship. The store is reset on mount + on unmount so
  // re-opening the new-issue modal starts clean.
  const status = useNewIssueDraftStore((s) => s.status);
  const setStatus = useNewIssueDraftStore((s) => s.setStatus);
  const priority = useNewIssueDraftStore((s) => s.priority);
  const assignee = useNewIssueDraftStore((s) => s.assignee);
  const dueDate = useNewIssueDraftStore((s) => s.dueDate);
  const project = useNewIssueDraftStore((s) => s.project);
  const resetDraft = useNewIssueDraftStore((s) => s.reset);
  const { isParked, labelOf } = useIssueStatuses();
  const { getName } = useActorLookup();
  const { colorScheme } = useColorScheme();
  const mutedFg = THEME[colorScheme].mutedForeground;
  const isParkedWithAgent = isParked(status) && (assignee?.type === "agent" || assignee?.type === "squad");

  useEffect(() => {
    resetDraft();
    if (initialProject) useNewIssueDraftStore.getState().setProject(initialProject);
    return () => {
      resetDraft();
    };
  }, [resetDraft, initialProject]);

  const createIssue = useCreateIssue();
  const isSubmitting = createIssue.isPending;

  const canSubmit = !dictating && !isSubmitting && title.trim().length > 0;

  const onSubmit = useCallback(async () => {
    const trimmedTitle = title.trim();
    if (!canSubmit) return;
    const finalDescription = description.serialize().trim();
    try {
      await createIssue.mutateAsync({
        title: trimmedTitle,
        kind,
        description: finalDescription || undefined,
        status,
        priority,
        ...(assignee ? { assignee_type: assignee.type, assignee_id: assignee.id } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(project ? { project_id: project.id } : {}),
        ...(isParkedWithAgent ? { suppress_run: true } : {}),
      });
      router.back();
    } catch (err) {
      Alert.alert(t("errors.create_failed"), err instanceof Error ? err.message : t("common:states.error"));
    }
  }, [
    canSubmit,
    title,
    kind,
    description,
    status,
    priority,
    assignee,
    dueDate,
    project,
    isParkedWithAgent,
    createIssue,
    t,
  ]);

  const headerRight = useCallback(
    () => <SubmitIssueButton disabled={!canSubmit} loading={isSubmitting} onPress={onSubmit} />,
    [canSubmit, isSubmitting, onSubmit],
  );

  return (
    <>
      <Stack.Screen options={{ headerRight, gestureEnabled: !dictating && !isSubmitting }} />
      <KeyboardAvoidingView
        className="flex-1 bg-background"
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          className="flex-1"
          contentContainerClassName="px-4 pt-4 pb-6 gap-4"
          keyboardShouldPersistTaps="handled"
        >
          <View className="flex-row flex-wrap gap-2">
            {(["task", "requirement"] as const).map((value) => (
              <Button
                key={value}
                size="sm"
                disabled={isSubmitting || dictating}
                variant={kind === value ? "default" : "outline"}
                accessibilityState={{ selected: kind === value }}
                onPress={() => setKind(value)}
              >
                <Text>{t(value === "task" ? "requirement.task" : "requirement.marker")}</Text>
              </Button>
            ))}
          </View>
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder={t("new.title_placeholder")}
            placeholderTextColor={MOBILE_PLACEHOLDER_COLOR}
            className="text-2xl font-semibold text-foreground py-2"
            autoFocus
            returnKeyType="next"
            editable={!isSubmitting}
          />
          <DescriptionField
            description={description}
            scope={JSON.stringify(["new-issue", kind, project?.id])}
            dictating={dictating}
            onDictating={setDictating}
            disabled={isSubmitting}
          />
          <CreateFormAttributeRow />
          {isParkedWithAgent && assignee && (
            <View className="flex-row items-center justify-between gap-2 rounded-lg border border-border bg-secondary/60 px-3 py-2">
              <View className="flex-1 flex-row items-center gap-2">
                <Ionicons name="pause-circle-outline" size={16} color={mutedFg} />
                <Text className="flex-1 text-xs text-foreground">
                  {t("parked.create_hint", {
                    name: getName(assignee.type, assignee.id),
                    status: labelOf(status),
                  })}
                </Text>
              </View>
              <Pressable
                onPress={() => setStatus("todo")}
                className="rounded-md px-2 py-1 active:bg-secondary"
              >
                <Text className="text-xs font-medium text-primary">{t("parked.switch_to_todo")}</Text>
              </Pressable>
            </View>
          )}
        </ScrollView>

        {/* Mention suggestions float above the keyboard only when the user
            types `@`. Self-hides via `if (!visible) return null` so it
            doesn't take space at rest. */}
        <MentionSuggestionBar {...description.suggestionBar} />
      </KeyboardAvoidingView>
    </>
  );
}
