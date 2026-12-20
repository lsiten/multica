import { useRef, useState } from "react";
import { ActivityIndicator, Alert, Modal, ScrollView, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { ProjectFileDownloadAction } from "./project-file-download-action";
import type { ProjectDirectorySource, WorkspacePreviewSelection } from "@/data/project-directory";
import { directoryPreviewOptions } from "@/data/queries/project-directory";
import {
  nextWorkspacePreviewOffset,
  projectFilePreviewRangesOptions,
} from "@/data/queries/project-file-preview-ranges";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { supportsWorkspacePreviewRanges } from "@/data/workspace-review-metadata";
import { quoteFile } from "@/data/stores/chat-references";
import { useT } from "@/lib/i18n";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly path: string;
  readonly selection?: Omit<WorkspacePreviewSelection, "path">;
  readonly onClose: () => void;
};

export function ProjectFilePreview({ source, path, selection, onClose }: Props) {
  const { t } = useT("projects");
  const preview = useQuery(directoryPreviewOptions(source, path, selection));
  const { data: runtimes } = useQuery({ ...runtimeListOptions(source.workspaceId), enabled: false });
  const runtime = runtimes?.find(({ id }) => id === source.runtimeId);
  const first = preview.data;
  const offset =
    first?.downloadPin && supportsWorkspacePreviewRanges(runtime)
      ? nextWorkspacePreviewOffset(first)
      : undefined;
  const ranges = useInfiniteQuery(
    projectFilePreviewRangesOptions(source, { pin: first?.downloadPin, offset }),
  );
  const pages = ranges.data?.pages;
  const last = pages?.at(-1) ?? first;
  const canContinue = offset !== undefined && (!pages || ranges.hasNextPage);
  const loadMore = () => void ranges.fetchNextPage({ cancelRefetch: false });
  const { t: labels } = useT("collaboration");
  const pin = first?.downloadPin;
  const text = (first?.text ?? "") + (pages ?? []).map((page) => page.text).join("");
  const previewKey = JSON.stringify([
    pin?.scope,
    pin?.path,
    pin?.fileId,
    pin?.contentRevision,
    text.length,
  ]);
  const highlighted = useRef<{ key: string; start: number; end: number } | null>(null);
  const [range, setRange] = useState<{ key: string; start: number; end: number } | null>(null);
  const quote = () => {
    if (!pin || !first) return;
    const selected = highlighted.current;
    if (selected && selected.key !== previewKey) {
      Alert.alert(labels("chat.stale"));
      return;
    }
    const content = selected ? text.slice(selected.start, selected.end) : text;
    if (!quoteFile(source, pin, content, !!selected || !!last?.has_more)) {
      Alert.alert(labels("chat.stale"));
      return;
    }
    onClose();
    Alert.alert(labels("chat.quoted"));
  };
  const name = path.split("/").pop();

  return (
    <Modal animationType="fade" onRequestClose={onClose}>
      <SafeAreaProvider>
        <SafeAreaView className="flex-1 bg-background">
          <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
            <Text accessibilityRole="header" className="flex-1 font-semibold" numberOfLines={2}>
              {name}
            </Text>
            <Button variant="ghost" onPress={onClose}>
              <Text>{t("common:actions.close")}</Text>
            </Button>
          </View>
          <ProjectFileDownloadAction
            key={JSON.stringify([
              source.userId,
              source.workspaceId,
              source.runtimeId,
              source.resourceId,
              source.taskId,
              source.rootPath,
              path,
            ])}
            source={source}
            path={path}
            selection={selection}
            pin={preview.data?.downloadPin}
          />
          {source.chatSessionId && pin && !!first?.text && (
            <Button variant="secondary" className="mx-4 my-1" disabled={ranges.isFetching} onPress={quote}>
              <Text>
                {labels(
                  range?.key === previewKey
                    ? "chat.quoteSelection"
                    : last?.has_more
                      ? "chat.quotePart"
                      : "chat.reference",
                )}
              </Text>
            </Button>
          )}
          {preview.isPaused ? (
            <ProjectDirectoryStatus message={t("common:states.offline")} />
          ) : preview.isPending ? (
            <ProjectDirectoryStatus loading />
          ) : preview.isError ? (
            <ProjectDirectoryStatus
              message={t("resources.files.preview_failed")}
              onRetry={() => void preview.refetch()}
            />
          ) : !preview.data ? (
            <ProjectDirectoryStatus message={t("resources.files.preview_unavailable")} />
          ) : preview.data.size === 0 ? (
            <ProjectDirectoryStatus message={t("resources.files.empty_file")} />
          ) : (
            <ScrollView className="flex-1" contentContainerClassName="gap-4 px-4 py-4">
              {last?.has_more && !canContinue && (
                <Text className="text-sm text-muted-foreground">
                  {t("resources.files.preview_partial")}
                </Text>
              )}
              {source.chatSessionId && pin ? (
                <TextInput
                  key={previewKey}
                  accessibilityLabel={name}
                  readOnly
                  multiline
                  scrollEnabled={false}
                  showSoftInputOnFocus={false}
                  className="font-mono text-sm text-foreground"
                  value={text}
                  onSelectionChange={({
                    nativeEvent: {
                      selection: { start, end },
                    },
                  }) => {
                    if (start < 0 || end > text.length || start > end) return;
                    const next = start === end ? null : { key: previewKey, start, end };
                    highlighted.current = next;
                    setRange(next);
                  }}
                />
              ) : (
                <Text selectable className="font-mono text-sm">
                  {text}
                </Text>
              )}
              {ranges.isPaused ? (
                <ProjectDirectoryStatus message={t("common:states.offline")} />
              ) : ranges.isError && !ranges.isFetching ? (
                <ProjectDirectoryStatus message={t("resources.files.preview_failed")} onRetry={loadMore} />
              ) : canContinue ? (
                <Button
                  variant="outline"
                  size="lg"
                  onPress={loadMore}
                  disabled={ranges.isFetching}
                  accessibilityState={{ busy: ranges.isFetching }}
                >
                  {ranges.isFetching && <ActivityIndicator size="small" />}
                  <Text>{t("resources.files.load_more")}</Text>
                </Button>
              ) : null}
            </ScrollView>
          )}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
