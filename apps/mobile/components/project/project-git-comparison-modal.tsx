import { useState } from "react";
import { FlatList, Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { GitComparisonSelection, ProjectDirectorySource } from "@/data/project-directory";
import { checkoutChangePagesOptions, checkoutChangesOptions } from "@/data/queries/checkout-git";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { CheckoutPatch } from "./project-git-patch";

type Props = {
  readonly source: ProjectDirectorySource;
  readonly selection: GitComparisonSelection;
  readonly onClose: () => void;
};

export function ProjectGitComparisonModal({ source, selection, onClose }: Props) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const options = checkoutChangesOptions(source, selection);
  const comparison = useQuery(options);
  const snapshot = comparison.isError ? null : comparison.data;
  const pagesOptions = checkoutChangePagesOptions(source, snapshot);
  const changes = useInfiniteQuery(pagesOptions);
  const validating = comparison.fetchStatus !== "idle";
  const close = selected ? () => setSelected(null) : onClose;
  const title = selected ?? (selection.kind === "commit" ? selection.sha.slice(0, 12) : selection.target);
  const files = [...new Map(changes.data?.pages.flatMap((page) =>
    page?.page.files.map((file) => [file.path, file] as const) ?? [],
  )).values()];
  const loadMore = () => {
    if (!validating && !changes.isFetching && !changes.isPaused) void changes.fetchNextPage({ cancelRefetch: false });
  };

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
      <SafeAreaView className="flex-1 bg-background">
        <View className="flex-row items-center gap-2 border-b border-border px-4 py-2">
          <Text className="flex-1 font-semibold" accessibilityRole="header" numberOfLines={2}>{title}</Text>
          <Button variant="ghost" onPress={close}>
            <Text>{t(selected ? "common:actions.back" : "common:actions.close")}</Text>
          </Button>
        </View>
        {selected && snapshot ? <CheckoutPatch key={snapshot.version_id + selected} source={source} selected={{ snapshot, path: selected }} />
          : !comparison.data && comparison.isPaused ? <ProjectDirectoryStatus message={t("common:states.offline")} />
            : comparison.isPending ? <ProjectDirectoryStatus loading />
              : !snapshot ? <ProjectDirectoryStatus message={t("resources.git.comparison_unavailable")}
                onRetry={comparison.isError ? () => void comparison.refetch() : undefined} />
                : (
                  <FlatList
                    data={files}
                    keyExtractor={({ path }) => path}
                    renderItem={({ item }) => (
                      <Pressable accessibilityRole="button" disabled={validating} onPress={() => setSelected(item.path)}
                        className="min-h-12 flex-row items-center gap-2 border-b border-border px-4 py-2 active:bg-secondary">
                        <Text className="flex-1 text-sm" numberOfLines={2}>{item.path}</Text>
                        <Text className="font-mono text-xs text-muted-foreground">+{item.additions} −{item.deletions}</Text>
                      </Pressable>
                    )}
                    ListEmptyComponent={<ProjectDirectoryStatus message={t("resources.git.no_changes")} />}
                    ListFooterComponent={comparison.isPaused || changes.isPaused ? <ProjectDirectoryStatus message={t("common:states.offline")} />
                      : changes.isFetchNextPageError ? <ProjectDirectoryStatus message={t("resources.git.comparison_unavailable")}
                        onRetry={() => {
                          void client.resetQueries({ queryKey: pagesOptions.queryKey, exact: true });
                          void comparison.refetch();
                        }} />
                        : changes.hasNextPage ? (
                          <View className="items-center px-4 py-4">
                            <Button variant="outline" onPress={loadMore} disabled={validating || changes.isFetching}>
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
