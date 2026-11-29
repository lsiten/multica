import { FlatList, View } from "react-native";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { checkoutPatchOptions, type CheckoutPatchSelection } from "@/data/queries/checkout-git";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";

export function CheckoutPatch({ source, selected }: {
  readonly source: ProjectDirectorySource;
  readonly selected: CheckoutPatchSelection;
}) {
  const { t } = useT("projects");
  const query = useInfiniteQuery(checkoutPatchOptions(source, selected));
  const first = query.data?.pages[0];
  if (!query.data && query.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (query.isPending) return <ProjectDirectoryStatus loading />;
  if (!first || first.preview !== "text") return <ProjectDirectoryStatus message={t("resources.git.diff_unavailable")}
    onRetry={query.isError ? () => void query.refetch() : undefined} />;
  const rows = query.data?.pages.flatMap((page) => page?.page?.lines ?? []) ?? [];
  const loadMore = () => {
    if (!query.isFetching && !query.isPaused) void query.fetchNextPage({ cancelRefetch: false });
  };

  return (
    <FlatList
      data={rows}
      keyExtractor={(_, index) => String(index)}
      renderItem={({ item }) => (
        <Text selectable className={item.kind === "add" ? "bg-secondary px-3 font-mono text-xs text-foreground" :
          item.kind === "remove" ? "bg-secondary px-3 font-mono text-xs text-destructive" : "px-3 font-mono text-xs text-muted-foreground"}>
          {item.text}
        </Text>
      )}
      ListEmptyComponent={<ProjectDirectoryStatus message={t("resources.git.no_changes")} />}
      ListFooterComponent={query.isPaused ? <ProjectDirectoryStatus message={t("common:states.offline")} />
        : query.isFetchNextPageError ? <ProjectDirectoryStatus message={t("resources.git.diff_unavailable")} onRetry={loadMore} />
          : query.hasNextPage ? (
            <View className="items-center px-4 py-4">
              <Button variant="outline" onPress={loadMore} disabled={query.isFetching}>
                <Text>{t("resources.files.load_more")}</Text>
              </Button>
            </View>
          ) : null}
    />
  );
}
