import { useState } from "react";
import { Pressable, RefreshControl, ScrollView } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { squadListOptions } from "@/data/queries/squads";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";

export default function Squads() {
  const { t } = useT("projects");
  const { ws, slug } = useWorkspaceAccess();
  const query = useQuery(squadListOptions(ws));
  const [search, setSearch] = useState("");
  const rows = query.data?.filter(
    (item) => !item.archived_at && item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      refreshControl={
        <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
      }
    >
      <TextField
        placeholder={t("common:actions.search")}
        accessibilityLabel={t("common:actions.search")}
        value={search}
        onChangeText={setSearch}
      />
      {query.isPending && <Text>{t("collaboration:loading")}</Text>}
      {query.isError && (
        <Button variant="outline" onPress={() => void query.refetch()}>
          <Text>{t("graph.retry")}</Text>
        </Button>
      )}
      {rows?.length === 0 && <Text>{t("collaboration:empty")}</Text>}
      {rows?.map((squad) => (
        <Pressable
          key={squad.id}
          accessibilityRole="button"
          className="min-h-14 justify-center gap-1 border-b border-border py-3 active:opacity-60"
          onPress={() =>
            slug &&
            router.push({
              pathname: "/[workspace]/more/squad/[id]",
              params: { workspace: slug, id: squad.id },
            })
          }
        >
          <Text className="font-medium">{squad.name}</Text>
          {!!squad.description && (
            <Text numberOfLines={3} className="text-sm text-muted-foreground">
              {squad.description}
            </Text>
          )}
        </Pressable>
      ))}
    </ScrollView>
  );
}
