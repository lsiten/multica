import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, View } from "react-native";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { ProjectFilePreview } from "./project-file-preview";
import { useProjectFileOperations } from "./use-project-file-operations";
import type { ProjectDirectorySource, WorkspacePreviewSelection } from "@/data/project-directory";
import { directoryEntriesOptions, refreshDirectoryEntries, watchDirectoryEntries } from "@/data/queries/project-directory";
import { useT } from "@/lib/i18n";
import { THEME } from "@/lib/theme";
import { useColorScheme } from "@/lib/use-color-scheme";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly relativePath: string;
  readonly onOpenDirectory: (path: string) => void;
};

export function ProjectDirectoryBrowser({ source, relativePath, onOpenDirectory }: Props) {
  const { t } = useT("projects");
  const { colorScheme } = useColorScheme();
  const client = useQueryClient();
  const [preview, setPreview] = useState<WorkspacePreviewSelection | null>(null);
  const listing = useInfiniteQuery(directoryEntriesOptions(source, relativePath));
  useEffect(() => watchDirectoryEntries(client, source, relativePath), [client, source, relativePath]);
  const pages = listing.data?.pages;
  const operations = useProjectFileOperations(source, relativePath,
    listing.isSuccess && !listing.isPaused && pages?.every((page) => page?.operationsSupported === true) === true,
  );
  const entries = useMemo(() => {
    const rows = pages?.flatMap((page) => page?.entries.map((entry) => ({
      ...entry, directoryId: page.directoryId, metadataOnly: page.metadataOnly,
    })) ?? []) ?? [];
    return Array.from(new Map(rows.map((entry) => [entry.path, entry])).values());
  }, [pages]);
  const unsupported = pages?.includes(null);
  const loadMore = () => {
    if (!listing.isFetching && !listing.isPaused) void listing.fetchNextPage({ cancelRefetch: false });
  };
  const retry = () => void refreshDirectoryEntries(client, source, relativePath);

  if (!pages && listing.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (listing.isPending) return <ProjectDirectoryStatus loading />;

  return (
    <>
      {operations.toolbar}
      <FlatList
        className="flex-1"
        data={entries}
        keyExtractor={(item) => item.path}
        renderItem={({ item }) => {
          const name = item.path.split("/").pop() ?? item.path;
          return (
            <View className="flex-row items-center border-b border-border pr-2">
              <Pressable
                accessibilityRole="button"
                accessibilityHint={t(item.directory ? "resources.files.open_folder" : "resources.files.open_preview")}
                onPress={() => item.directory ? onOpenDirectory(item.path) : setPreview({
                  path: item.path, fileId: item.file_id, directoryId: item.directoryId, size: item.size,
                })}
                className="min-h-12 flex-1 flex-row items-center gap-3 px-4 py-3 active:bg-secondary"
              >
                <Ionicons
                  accessible={false}
                  name={item.directory ? "folder-outline" : "document-text-outline"}
                  color={THEME[colorScheme].mutedForeground}
                  size={19}
                />
                <Text className="flex-1 text-sm" numberOfLines={2}>{name}</Text>
                <Ionicons accessible={false} name="chevron-forward" color={THEME[colorScheme].mutedForeground} size={16} />
              </Pressable>
              {operations.rowActions(item)}
            </View>
          );
        }}
        ListEmptyComponent={!unsupported && !listing.isError && !listing.hasNextPage
          ? <ProjectDirectoryStatus message={t("resources.files.empty")} />
          : null}
        ListFooterComponent={
          listing.isPaused ? (
            <ProjectDirectoryStatus message={t("common:states.offline")} />
          ) : listing.isError ? (
            <ProjectDirectoryStatus message={t("resources.files.load_failed")} onRetry={retry} />
          ) : unsupported ? (
            <ProjectDirectoryStatus message={t("resources.files.paging_unavailable")} />
          ) : listing.hasNextPage ? (
            <View className="items-center px-4 py-4">
              <Button variant="outline" onPress={loadMore} disabled={listing.isFetching} accessibilityState={{ busy: listing.isFetchingNextPage }}>
                {listing.isFetchingNextPage && <ActivityIndicator size="small" />}
                <Text>{t("resources.files.load_more")}</Text>
              </Button>
            </View>
          ) : null
        }
      />
      {preview && (
        <ProjectFilePreview source={source} path={preview.path} selection={preview} onClose={() => setPreview(null)} />
      )}
      {operations.dialogs}
    </>
  );
}
