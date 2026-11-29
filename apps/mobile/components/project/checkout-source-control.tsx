import { useState, type ReactNode } from "react";
import { FlatList, Pressable, View } from "react-native";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { gitHandoffOidSchema } from "@multica/core/types/workspace-git-handoff";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { GitComparisonSelection, ProjectDirectorySource } from "@/data/project-directory";
import { checkoutBranchesOptions, checkoutHistoryOptions } from "@/data/queries/checkout-git";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { ProjectGitComparisonModal } from "./project-git-comparison-modal";
import { ProjectGitHandoffModal } from "./project-git-handoff-modal";
import { ProjectGitUncommitted } from "./project-git-uncommitted";

type GitRead = "git_history" | "branches" | "index";

export function CheckoutSourceControl({ source }: { readonly source: ProjectDirectorySource }) {
  const { t } = useT("projects");
  const [selected, setSelected] = useState<GitRead | null>(null);
  const tabs = [
    { action: "git_history", title: t("resources.git.history") },
    { action: "branches", title: t("resources.git.branches") },
    { action: "index", title: t("resources.git.uncommitted") },
  ] as const;

  return (
    <View className="flex-1">
      <View className="flex-row flex-wrap gap-2 border-b border-border px-4 py-2" accessibilityRole="tablist">
        {tabs.map(({ action, title }) => (
          <Button
            key={action}
            variant={selected === action ? "secondary" : "ghost"}
            accessibilityRole="tab"
            accessibilityState={{ selected: selected === action }}
            onPress={() => setSelected(action)}
          >
            <Text>{title}</Text>
          </Button>
        ))}
      </View>
      {selected && <CheckoutGitList key={selected} source={source} action={selected} />}
    </View>
  );
}

type Row = {
  readonly id: string;
  readonly title: string;
  readonly caption?: string;
  readonly comparison?: GitComparisonSelection;
};

function CheckoutGitList({ source, action }: { readonly source: ProjectDirectorySource; readonly action: GitRead }) {
  if (action === "index") return <ProjectGitUncommitted source={source} />;
  return action === "git_history" ? <CheckoutHistory source={source} /> : <CheckoutBranches source={source} />;
}

function CheckoutHistory({ source }: { readonly source: ProjectDirectorySource }) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const opts = checkoutHistoryOptions(source);
  const history = useInfiniteQuery(opts);
  const first = history.data?.pages[0];
  if (!history.data && history.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (history.isPending) return <ProjectDirectoryStatus loading />;
  if (!first) return <ProjectDirectoryStatus message={t("resources.git.unavailable")}
    onRetry={history.isError ? () => void history.refetch() : undefined} />;

  const commits = [...new Map(history.data?.pages.flatMap((page) =>
    (page?.commits ?? []).map((commit) => [commit.sha, commit] as const),
  )).values()];
  const rows: Row[] = commits.map(({ sha, subject }) => ({
    id: sha, title: subject || sha, caption: sha.slice(0, 7),
    comparison: gitHandoffOidSchema.safeParse(sha).success ? { kind: "commit", sha } : undefined,
  }));
  const loadMore = () => {
    if (!history.isFetching && !history.isPaused) void history.fetchNextPage({ cancelRefetch: false });
  };
  const footer = history.isPaused ? <ProjectDirectoryStatus message={t("common:states.offline")} />
    : history.isFetchNextPageError ? (
      <View className="items-center gap-2 px-4 py-4">
        <Text className="text-center text-sm text-muted-foreground">{t("resources.git.history_changed")}</Text>
      </View>
    ) : history.hasNextPage ? (
      <View className="items-center px-4 py-4">
        <Button variant="outline" onPress={loadMore} disabled={history.isFetching}>
          <Text>{t("resources.git.load_more_commits")}</Text>
        </Button>
      </View>
    ) : first.has_more && !first.head ? <ProjectDirectoryStatus message={t("resources.git.history_snapshot_unavailable")} /> : null;

  const header = <View className="items-start border-b border-border px-4 py-2">
    <Button variant="ghost" disabled={history.isFetching || history.isPaused}
      onPress={() => void client.resetQueries({ queryKey: opts.queryKey, exact: true })}>
      <Text>{t("resources.git.refresh_history")}</Text>
    </Button>
  </View>;
  return <CheckoutRows source={source} rows={rows} header={header} footer={footer} empty={t("resources.git.no_history")} />;
}

function CheckoutBranches({ source }: { readonly source: ProjectDirectorySource }) {
  const { t } = useT("projects");
  const git = useQuery(checkoutBranchesOptions(source));
  if (git.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (git.isPending) return <ProjectDirectoryStatus loading />;
  if (git.isError || !git.data) return <ProjectDirectoryStatus message={t("resources.git.unavailable")}
    onRetry={git.isError ? () => void git.refetch() : undefined} />;

  const rows: Row[] = git.data.map((target) => ({
    id: target, title: target, comparison: target.trim() ? { kind: "branch", target } : undefined,
  }));
  return <CheckoutRows source={source} rows={rows} empty={t("resources.git.no_branches")} />;
}

function CheckoutRows({ source, rows, empty, header, footer }: {
  readonly source: ProjectDirectorySource;
  readonly rows: readonly Row[];
  readonly empty: string;
  readonly header?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const { t } = useT("projects");
  const [sendHead, setSendHead] = useState<string | null>(null);
  const [comparison, setComparison] = useState<GitComparisonSelection | null>(null);

  return (
    <>
      <FlatList
        data={rows}
        keyExtractor={({ id }) => id}
        renderItem={({ item }) => {
          const selected = item.comparison;
          return (
            <View className="flex-row items-center gap-2 border-b border-border px-4 py-2">
              <Pressable className="min-h-12 flex-1 justify-center gap-1 active:bg-secondary"
                accessibilityRole={selected ? "button" : undefined}
                accessibilityHint={selected ? t("resources.git.view_changes") : undefined}
                onPress={selected ? () => setComparison(selected) : undefined}
              >
                <Text className="text-sm" numberOfLines={2}>{item.title}</Text>
                {item.caption && <Text className="font-mono text-xs text-muted-foreground">{item.caption}</Text>}
              </Pressable>
              {selected?.kind === "commit" && (
                <Button variant="outline" onPress={() => setSendHead(selected.sha)}>
                  <Text>{t("git_handoff.send")}</Text>
                </Button>
              )}
            </View>
          );
        }}
        ListEmptyComponent={<ProjectDirectoryStatus message={empty} />}
        ListHeaderComponent={header ? <>{header}</> : null}
        ListFooterComponent={footer ? <>{footer}</> : null}
      />
      {sendHead && <ProjectGitHandoffModal source={source} head={sendHead} onClose={() => setSendHead(null)} />}
      {comparison && <ProjectGitComparisonModal source={source} selection={comparison} onClose={() => setComparison(null)} />}
    </>
  );
}
