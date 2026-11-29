import { useInfiniteQuery } from "@tanstack/react-query";
import { FlatList, Modal, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { WorkspaceFileOperation } from "@multica/core/types/workspace-file-operation";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ProjectDirectoryStatus } from "./project-directory-status";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { directoryTrashOptions } from "@/data/queries/project-directory";
import { useT } from "@/lib/i18n";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly onClose: () => void;
  readonly onRestore: (operation: WorkspaceFileOperation) => void;
};

export function ProjectDirectoryTrash({ source, onClose, onRestore }: Props) {
  const { t } = useT("projects");
  const trash = useInfiniteQuery(directoryTrashOptions(source));
  const entries = trash.data?.pages.flatMap((page) => page?.items ?? []) ?? [];
  const canRestore = !trash.isRefetching && (!trash.isError || trash.isFetchNextPageError);
  const loadMore = () => { if (!trash.isFetching) void trash.fetchNextPage({ cancelRefetch: false }); };

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-row items-center gap-3 border-b border-border px-4 py-2">
          <Text className="flex-1 font-semibold" accessibilityRole="header">{t("file_operations.trash")}</Text>
          <Button variant="ghost" onPress={onClose}><Text>{t("common:actions.close")}</Text></Button>
        </View>
        {trash.isPaused ? (
          <ProjectDirectoryStatus message={t("common:states.offline")} />
        ) : trash.isPending ? (
          <ProjectDirectoryStatus loading />
        ) : (
          <FlatList
            data={entries}
            keyExtractor={(item) => item.recovery_id}
            renderItem={({ item }) => (
              <View className="min-h-12 flex-row items-center gap-3 border-b border-border px-4 py-2">
                <Text className="flex-1 text-sm" numberOfLines={2}>{item.path}</Text>
                <Button variant="outline" disabled={!canRestore}
                  onPress={() => onRestore({ kind: "restore", path: item.path, recovery_id: item.recovery_id })}>
                  <Text>{t("file_operations.restore")}</Text>
                </Button>
              </View>
            )}
            ListEmptyComponent={!trash.isError && !trash.data?.pages.includes(null) && !trash.hasNextPage ?
              <ProjectDirectoryStatus message={t("file_operations.trash_empty")} /> : null}
            ListFooterComponent={trash.isError ? (
              <ProjectDirectoryStatus message={t("file_operations.trash_unavailable")} onRetry={trash.isFetchNextPageError ? loadMore : () => void trash.refetch()} />
            ) : trash.data?.pages.includes(null) ? (
              <ProjectDirectoryStatus message={t("file_operations.trash_unavailable")} />
            ) : trash.hasNextPage ? (
              <View className="items-center px-4 py-4">
                <Button variant="outline" onPress={loadMore} disabled={trash.isFetching}>
                  <Text>{t("resources.files.load_more")}</Text>
                </Button>
              </View>
            ) : null}
          />
        )}
      </SafeAreaView>
    </Modal>
  );
}
