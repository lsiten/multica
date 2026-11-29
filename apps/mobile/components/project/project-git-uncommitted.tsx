import { useState } from "react";
import { FlatList, Modal, Pressable, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { checkoutIndexOptions, type CheckoutPatchSelection } from "@/data/queries/checkout-git";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { CheckoutPatch } from "./project-git-patch";

const sides = ["unstaged", "staged"] as const;

export function ProjectGitUncommitted({ source }: { readonly source: ProjectDirectorySource }) {
  const { t } = useT("projects");
  const [side, setSide] = useState<(typeof sides)[number]>("unstaged");
  const [selected, setSelected] = useState<CheckoutPatchSelection | null>(null);
  const query = useQuery(checkoutIndexOptions(source));
  const status = query.data;
  if (query.isPaused) return <ProjectDirectoryStatus message={t("common:states.offline")} />;
  if (query.isPending) return <ProjectDirectoryStatus loading />;
  if (query.isError || !status) return <ProjectDirectoryStatus message={t("resources.git.index_unavailable")}
    onRetry={query.isError ? () => void query.refetch() : undefined} />;

  const files = status.files.filter((file) => side === "staged" ? file.staged : file.unstaged || file.untracked);
  const paths = new Set(files.map((file) => file.path));
  const rows = files.flatMap((file) => {
    const code = side === "staged" ? file.index_code : file.working_code;
    const row = { path: file.path, code, unsupported: file.unsupported || file.conflicted };
    return code === "R" && file.old_path && !paths.has(file.old_path)
      ? [row, { ...row, path: file.old_path, code: "D" }] : [row];
  });
  return (
    <>
      <View className="flex-row flex-wrap gap-2 border-b border-border px-4 py-2">
        {sides.map((item) => (
          <Button key={item} variant={item === side ? "secondary" : "ghost"}
            accessibilityState={{ selected: item === side }} onPress={() => setSide(item)}>
            <Text>{t(item === "staged" ? "resources.git.staged" : "resources.git.unstaged")}</Text>
          </Button>
        ))}
        <Button variant="ghost" disabled={query.isFetching} onPress={() => void query.refetch()}>
          <Text>{t("resources.git.refresh_changes")}</Text>
        </Button>
      </View>
      <FlatList data={rows} keyExtractor={({ path }) => path}
        renderItem={({ item }) => (
          <Pressable accessibilityRole="button" accessibilityState={{ disabled: item.unsupported }}
            disabled={item.unsupported || query.isFetching}
            className="min-h-12 flex-row items-center gap-2 border-b border-border px-4 py-2 active:bg-secondary"
            onPress={() => setSelected({
              path: item.path, side, status: { index_id: status.index_id, head: status.head, branch: status.branch },
            })}>
            <Text className="font-mono text-xs text-muted-foreground">{item.code}</Text>
            <Text className="flex-1 text-sm" numberOfLines={2}>{item.path}</Text>
          </Pressable>
        )}
        ListEmptyComponent={<ProjectDirectoryStatus message={t("resources.git.no_changes")} />}
      />
      {selected && (
        <Modal animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setSelected(null)}>
          <SafeAreaView className="flex-1 bg-background">
            <View className="flex-row items-center gap-2 border-b border-border px-4 py-2">
              <Text className="flex-1 font-semibold" accessibilityRole="header" numberOfLines={2}>{selected.path}</Text>
              <Button variant="ghost" onPress={() => setSelected(null)}><Text>{t("common:actions.close")}</Text></Button>
            </View>
            <CheckoutPatch source={source} selected={selected} />
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}
