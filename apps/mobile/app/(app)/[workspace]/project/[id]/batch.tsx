import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deliveryReadiness,
  type DeliveryRevision,
  type ProjectDelivery,
} from "@multica/core/api/project-delivery";
import { collaborationDateBoundary } from "@multica/core/collaboration/filters";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api, ApiError } from "@/data/api";
import { deliveryOptions } from "@/data/queries/delivery";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useActorLookup } from "@/data/use-actor-name";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useT } from "@/lib/i18n";

type Mode = "create" | "edit" | "move" | "complete";

export default function DeliveryBatch() {
  const { ws, userId } = useWorkspaceAccess();
  const { id, mode, revision, batch } = useLocalSearchParams<{
    id: string;
    mode: string;
    revision?: string;
    batch?: string;
  }>();
  const { t } = useT("projects");
  const query = useQuery(deliveryOptions(ws, id));
  if (!query.data)
    return query.isPending ? (
      <Text className="p-4">{t("delivery.loading")}</Text>
    ) : (
      <Button className="m-4" onPress={() => void query.refetch()}>
        <Text>{t("delivery.retry")}</Text>
      </Button>
    );
  if (mode === "history" && batch) return <History ws={ws} id={id} batch={batch} data={query.data} />;
  if (mode !== "move" && mode !== "edit" && mode !== "create" && mode !== "complete") {
    return <Text className="p-4">{t("delivery.unavailable")}</Text>;
  }
  const current =
    mode === "create" ? undefined : query.data.batches.find((b) => b.current.id === batch)?.current;
  return (
    <BatchForm
      key={JSON.stringify([ws, userId, id, mode, batch, revision])}
      ws={ws}
      id={id}
      mode={mode}
      initial={current}
      view={query.data}
      stale={
        query.isError ||
        !query.data.can_manage ||
        (mode !== "create" && (current?.state !== "open" || current.revision !== Number(revision)))
      }
    />
  );
}

function BatchForm({
  ws,
  id,
  mode,
  initial,
  view,
  stale,
}: {
  ws: string;
  id: string;
  mode: Mode;
  initial?: DeliveryRevision;
  view: ProjectDelivery;
  stale: boolean;
}) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const [batch] = useState(initial);
  const [title, setTitle] = useState(batch?.title ?? "");
  const [due, setDue] = useState(batch?.due_date ?? "");
  const [scope, setScope] = useState(batch?.scope ?? []);
  const [reason, setReason] = useState("");
  const [search, setSearch] = useState("");
  const [item, setItem] = useState("");
  const [target, setTarget] = useState<DeliveryRevision>();
  const complete = mode === "complete";
  const move = mode === "move";
  const edit = !move && !complete;
  const known = new Map(view.requirements.map((row) => [row.id, row]));
  const candidates = view.batches.filter((b) => b.current.state === "open" && b.current.id !== batch?.id);
  const destination = candidates.find((b) => b.current.id === target?.id)?.current;
  const conflict = stale || (!!target && target.revision !== destination?.revision);
  const dirty = !!(
    item ||
    target ||
    reason ||
    title !== (batch?.title ?? "") ||
    due !== (batch?.due_date ?? "") ||
    (batch ? scope !== batch.scope : scope.length)
  );
  const ready = batch && deliveryReadiness(batch, view.requirements);
  const valid =
    !conflict &&
    (mode === "create" || (!!batch && !!reason.trim())) &&
    (move
      ? !!item && !!target && !target.scope.some((ref) => ref.issue_id === item)
      : complete
        ? ready && ready.accepted === ready.total
        : !!title.trim() &&
          !!collaborationDateBoundary(due, false) &&
          scope.length <= 100 &&
          (mode !== "create" || scope.some((row) => row.required)));
  const save = useMutation({
    mutationFn: () => {
      if (!valid) throw new Error("Delivery changed");
      return api.changeDelivery(
        ws,
        id,
        move && batch && target
          ? {
              from_id: batch.id,
              from_revision: batch.revision,
              to_id: target.id,
              to_revision: target.revision,
              issue_id: item,
              reason: reason.trim(),
            }
          : {
              ...(batch ? { id: batch.id } : {}),
              expected_revision: batch?.revision ?? 0,
              title: title.trim(),
              state: complete ? "closed" : "open",
              due_date: due,
              scope,
              reason: reason.trim(),
            },
      );
    },
    onSettled: () => client.invalidateQueries({ queryKey: deliveryOptions(ws, id).queryKey }),
  });
  const busy = save.isPending || save.isSuccess;
  useDraftGuard(dirty && !save.isSuccess, save.isPending, t("form.discard_title"));
  useEffect(() => {
    if (save.isSuccess && router.canGoBack()) router.back();
  }, [save.isSuccess]);
  const changed = conflict || (save.error instanceof ApiError && save.error.status === 409);
  const label = t(`delivery.${mode}`);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Stack.Screen options={{ title: label }} />
      {changed && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("delivery.changed")}
        </Text>
      )}
      {edit && (
        <>
          <Text>{t("delivery.name")}</Text>
          <TextField
            accessibilityLabel={t("delivery.name")}
            maxLength={100}
            value={title}
            onChangeText={setTitle}
            editable={!busy}
          />
          <Text>{t("delivery.due")}</Text>
          <TextField
            accessibilityLabel={t("delivery.due")}
            placeholder={t("graph.date_format")}
            value={due}
            onChangeText={setDue}
            editable={!busy}
            invalid={!!due && !collaborationDateBoundary(due, false)}
          />
          <TextField
            accessibilityLabel={t("delivery.search")}
            placeholder={t("delivery.search")}
            value={search}
            onChangeText={setSearch}
          />
          {!view.requirements.length && <Text>{t("delivery.no_requirements")}</Text>}
          {view.requirements
            .filter((row) =>
              (row.identifier + " " + row.title)
                .toLocaleLowerCase()
                .includes(search.trim().toLocaleLowerCase()),
            )
            .map((row) => {
              const selected = scope.find((entry) => entry.issue_id === row.id);
              return (
                <View key={row.id} className="gap-2 border-b border-border py-2">
                  <View className="min-h-12 flex-row items-center gap-3">
                    <Text className="flex-1">
                      {row.identifier} · {row.title}
                    </Text>
                    <Switch
                      accessibilityLabel={row.identifier + " " + row.title}
                      checked={!!selected}
                      disabled={busy || (!selected && scope.length >= 100)}
                      onCheckedChange={(checked) =>
                        setScope(
                          checked
                            ? [...scope, { issue_id: row.id, required: true }]
                            : scope.filter((entry) => entry.issue_id !== row.id),
                        )
                      }
                    />
                  </View>
                  {selected && (
                    <View className="min-h-11 flex-row items-center gap-3">
                      <Text className="flex-1">{t("delivery.required")}</Text>
                      <Switch
                        accessibilityLabel={row.identifier + " " + t("delivery.required")}
                        disabled={busy}
                        checked={selected.required}
                        onCheckedChange={(required) =>
                          setScope(
                            scope.map((entry) => (entry === selected ? { ...entry, required } : entry)),
                          )
                        }
                      />
                    </View>
                  )}
                </View>
              );
            })}
          {scope
            .filter((entry) => !known.has(entry.issue_id))
            .map((entry) => (
              <Button
                key={entry.issue_id}
                variant="outline"
                disabled={busy}
                onPress={() => setScope(scope.filter((row) => row.issue_id !== entry.issue_id))}
              >
                <Text>
                  {t("delivery.remove")} · {entry.identifier || t("delivery.unavailable")}
                </Text>
              </Button>
            ))}
        </>
      )}
      {complete && batch && ready && (
        <>
          <Text className="font-semibold">
            {batch.title} · {batch.due_date}
          </Text>
          <Text>{t("delivery.readiness", ready)}</Text>
          {batch.scope.map((row) => (
            <Text key={row.issue_id}>
              {known.get(row.issue_id)?.title ?? row.identifier ?? t("delivery.unavailable")}
            </Text>
          ))}
        </>
      )}
      {move && batch && (
        <>
          <Text className="font-semibold">{t("delivery.requirement")}</Text>
          {batch.scope.map((row) => (
            <Button
              key={row.issue_id}
              disabled={busy || !known.has(row.issue_id)}
              variant={row.issue_id === item ? "default" : "outline"}
              onPress={() => {
                setItem(row.issue_id);
                setTarget(undefined);
              }}
            >
              <Text numberOfLines={1}>
                {known.get(row.issue_id)?.title ?? row.identifier ?? t("delivery.unavailable")}
              </Text>
            </Button>
          ))}
          <Text className="font-semibold">{t("delivery.destination")}</Text>
          {candidates.map(({ current }) => (
            <Button
              key={current.id}
              variant={current.id === target?.id ? "default" : "outline"}
              disabled={busy || !item || current.scope.some((row) => row.issue_id === item)}
              onPress={() => setTarget(current)}
            >
              <Text numberOfLines={1}>
                {current.title} · {current.due_date}
              </Text>
            </Button>
          ))}
        </>
      )}
      {mode !== "create" && (
        <>
          <Text>{t("delivery.reason")}</Text>
          <AutosizeTextArea
            accessibilityLabel={t("delivery.reason")}
            maxLength={500}
            value={reason}
            onChangeText={setReason}
            editable={!busy}
          />
        </>
      )}
      {save.isError && !changed && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("delivery.save_failed")}
        </Text>
      )}
      <Button disabled={!valid || busy} onPress={() => save.mutate()}>
        <Text>{move || complete ? label : t("delivery.save")}</Text>
      </Button>
      <Button variant="outline" disabled={save.isPending} onPress={() => router.back()}>
        <Text>{t("delivery.cancel")}</Text>
      </Button>
    </ScrollView>
  );
}

function History({ ws, id, batch, data }: { ws: string; id: string; batch: string; data: ProjectDelivery }) {
  const { t } = useT("projects");
  const { getName } = useActorLookup();
  const query = useInfiniteQuery({
    queryKey: ["project-delivery", ws, id, "history", batch],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) => api.deliveryHistory(ws, id, batch, pageParam, signal),
    getNextPageParam: (page) => (page.has_more ? page.revisions.at(-1)?.revision : undefined),
  });
  const labels = new Map(data.requirements.map((row) => [row.id, row.identifier + " · " + row.title]));
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1 bg-background" contentContainerClassName="gap-3 p-4 pb-12">
      <Stack.Screen options={{ title: t("delivery.history") }} />
      {query.isPending && <Text>{t("delivery.loading")}</Text>}
      {query.isError && (
        <Button onPress={() => void query.refetch()}>
          <Text>{t("delivery.retry")}</Text>
        </Button>
      )}
      {query.data?.pages
        .flatMap((page) => page.revisions)
        .map((revision) => (
          <View key={revision.revision} className="gap-2 border-b border-border py-3">
            <Text className="font-medium">
              {t("delivery.version", { version: revision.revision })} · {revision.title}
            </Text>
            <Text>
              {revision.due_date} · {getName("member", revision.changed_by)} ·{" "}
              {new Date(revision.recorded_at).toLocaleString()}
            </Text>
            {!!revision.reason && <Text selectable>{revision.reason}</Text>}
            {revision.scope.map((entry) => (
              <Text key={entry.issue_id} className="text-sm">
                {labels.get(entry.issue_id) ?? entry.identifier ?? t("delivery.unavailable")}
                {entry.required && " · " + t("delivery.required")}
              </Text>
            ))}
          </View>
        ))}
      {query.hasNextPage && (
        <Button
          disabled={query.isFetchingNextPage}
          variant="outline"
          onPress={() => void query.fetchNextPage()}
        >
          <Text>{t("delivery.more")}</Text>
        </Button>
      )}
    </ScrollView>
  );
}
