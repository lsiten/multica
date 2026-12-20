import { useState } from "react";
import { Alert, RefreshControl, ScrollView, View } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  agreementKey,
  agreementRequest,
  agreementTypes,
  checkAgreements,
  newAgreement,
} from "@multica/core/collaboration/agreements";
import type {
  SquadCollaborationMember,
  SquadCollaborationRelation,
} from "@multica/core/types/collaboration-graph";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { squadListOptions } from "@/data/queries/squads";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { createRequestId } from "@/lib/request-id";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useT } from "@/lib/i18n";

type Relation = SquadCollaborationRelation;
type Draft = { revision: number; relations: Relation[] };

export default function SquadScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, userId, admin, member } = useWorkspaceAccess();
  const squads = useQuery(squadListOptions(ws));
  const squad = squads.data?.find((item) => item.id === id);
  const manage =
    !!squad && !squads.isError && !squad.archived_at && (admin || (member && squad.creator_id === userId));
  return (
    <>
      {squad && <Stack.Screen options={{ title: squad.name }} />}
      {ws && id && <Agreements key={JSON.stringify([ws, id, userId])} ws={ws} id={id} manage={manage} />}
    </>
  );
}

function Agreements({ ws, id, manage }: { ws: string; id: string; manage: boolean }) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const [revision, setRevision] = useState("");
  const [history, setHistory] = useState<number | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const key = ["squad-graph", ws, id];
  const live = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.squadGraph(ws, id, signal),
    refetchInterval: 15_000,
    staleTime: 0,
  });
  const previous = useQuery({
    queryKey: [...key, "history", history],
    queryFn: ({ signal }) => api.squadGraph(ws, id, signal, history ?? undefined),
    enabled: history !== null,
    staleTime: Infinity,
  });
  const save = useMutation({
    mutationFn: (input: Draft) =>
      api.squadGraph(ws, id, undefined, agreementRequest(input.revision, input.relations)),
    onSuccess: (next) => {
      client.setQueryData(key, next);
      setDraft(null);
      setEditing(null);
    },
    onError: () => {
      void live.refetch();
    },
  });
  useDraftGuard(!!draft, save.isPending, t("graph.discard_draft"));
  const query = history === null ? live : previous;
  const graph = query.data;
  const canEdit = manage && history === null && !live.isError && !!live.data;
  const members = graph?.members ?? [];
  const items = history === null && draft ? draft.relations : (graph?.relations ?? []);
  const { invalidRelations, duplicateRelations } = checkAgreements(members, items);
  const availableRelation = canEdit ? newAgreement(members, items, "") : null;
  const conflict = !!draft && draft.revision !== live.data?.revision;
  const blocked = save.isPending || conflict;
  const update = (relations: Relation[]) => {
    if (!live.data || !canEdit || blocked) return;
    setDraft({ revision: draft?.revision ?? live.data.revision, relations });
    save.reset();
  };
  const memberName = (type: string, key: string) =>
    members.find((member) => member.member_type === type && member.member_id === key)?.label ?? key;
  const describe = (relation: Relation) => (
    <>
      <Text className="font-medium">
        {memberName(relation.from_member_type, relation.from_member_id)} →{" "}
        {memberName(relation.to_member_type, relation.to_member_id)}
      </Text>
      <Text>
        {t("graph." + relation.type, { defaultValue: relation.type })}
        {relation.label && " · " + relation.label}
      </Text>
      {!!relation.trigger && (
        <Text className="text-sm">
          {t("graph.trigger")} · {relation.trigger}
        </Text>
      )}
      {relation.deliverables.length > 0 && (
        <Text className="text-sm">
          {t("graph.deliverables")} · {relation.deliverables.join(", ")}
        </Text>
      )}
      {!!relation.acceptance && (
        <Text className="text-sm">
          {t("graph.acceptance")} · {relation.acceptance}
        </Text>
      )}
    </>
  );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
      }
    >
      <Text className="text-muted-foreground">{t("graph.squad_description")}</Text>
      {live.data && <Text>{t("graph.revision", { revision: live.data.revision })}</Text>}
      <View className="flex-row items-center gap-2">
        <TextField
          className="flex-1"
          value={revision}
          editable={!draft && !save.isPending}
          placeholder={t("graph.history")}
          accessibilityLabel={t("graph.history")}
          keyboardType="number-pad"
          onChangeText={(value) => {
            if (/^\d{0,9}$/.test(value)) setRevision(value);
          }}
        />
        <Button
          variant="outline"
          disabled={!!draft || !live.data || +revision < 1 || +revision > live.data.revision}
          onPress={() => {
            setHistory(+revision);
            setEditing(null);
          }}
        >
          <Text>{t("graph.history")}</Text>
        </Button>
      </View>
      {history !== null && (
        <>
          <Text>
            {t("graph.history_read_only")} · {history}
          </Text>
          <Button
            variant="outline"
            onPress={() => {
              setHistory(null);
              setRevision("");
            }}
          >
            <Text>{t("graph.current_revision")}</Text>
          </Button>
        </>
      )}
      {query.isPending && <Text>{t("collaboration:loading")}</Text>}
      {query.isError && (
        <Button variant="outline" onPress={() => void query.refetch()}>
          <Text>{t("graph.retry")}</Text>
        </Button>
      )}
      {graph && (
        <>
          {!manage && <Text className="text-sm text-muted-foreground">{t("graph.read_only")}</Text>}
          <Text className="font-semibold">{t("graph.accessible_nodes")}</Text>
          <Text>{members.map((item) => item.label).join(" · ") || t("graph.empty_squad")}</Text>
          {!!graph.derived_relations?.length && (
            <>
              <Text className="font-semibold">{t("graph.leader_relations")}</Text>
              {graph.derived_relations.map((item) => (
                <View key={item.id} className="gap-1">
                  {describe(item)}
                </View>
              ))}
            </>
          )}
          <Text className="font-semibold">{t("graph.relations_title")}</Text>
          {!items.length && (
            <Text className="text-sm text-muted-foreground">
              {t(members.length < 2 ? "graph.need_members" : "graph.empty_relation_hint")}
            </Text>
          )}
          {items.map((item) => (
            <View key={item.id} className="gap-2 border-b border-border py-3">
              {describe(item)}
              {canEdit && (
                <Button
                  disabled={blocked}
                  variant="outline"
                  onPress={() => setEditing(editing === item.id ? null : item.id)}
                >
                  <Text>{editing === item.id ? t("common:actions.done") : t("common:actions.edit")}</Text>
                </Button>
              )}
              {canEdit && editing === item.id && (
                <EditRelation
                  members={members}
                  item={item}
                  disabled={blocked}
                  change={(patch) =>
                    update(items.map((entry) => (entry.id === item.id ? { ...entry, ...patch } : entry)))
                  }
                  remove={() =>
                    Alert.alert(t("graph.delete"), item.label || t("graph." + item.type), [
                      { text: t("common:actions.cancel"), style: "cancel" },
                      {
                        text: t("graph.delete"),
                        style: "destructive",
                        onPress: () => {
                          update(items.filter((entry) => entry.id !== item.id));
                          setEditing(null);
                        },
                      },
                    ])
                  }
                />
              )}
            </View>
          ))}
          {canEdit && (
            <Button
              variant="outline"
              disabled={blocked || !availableRelation}
              onPress={() => {
                if (!availableRelation) return;
                const next = { ...availableRelation, id: createRequestId() };
                update([...items, next]);
                setEditing(next.id);
              }}
            >
              <Text>{t("graph.add_relation")}</Text>
            </Button>
          )}
          {(invalidRelations || duplicateRelations) && (
            <Text accessibilityRole="alert" className="text-destructive">
              {t("graph.invalid_relations")}
            </Text>
          )}
        </>
      )}
      {draft && (
        <>
          {(save.isError || conflict) && (
            <Text accessibilityRole="alert" className="text-destructive">
              {t("graph.save_conflict")}
            </Text>
          )}
          <Button
            disabled={!canEdit || blocked || invalidRelations || duplicateRelations}
            onPress={() => save.mutate(draft)}
          >
            <Text>{t("graph.save")}</Text>
          </Button>
          <Button
            variant="outline"
            disabled={save.isPending}
            onPress={() => {
              setDraft(null);
              setEditing(null);
              save.reset();
            }}
          >
            <Text>{t("graph.discard_draft")}</Text>
          </Button>
        </>
      )}
    </ScrollView>
  );
}

function EditRelation({
  members,
  item,
  disabled,
  change,
  remove,
}: {
  members: SquadCollaborationMember[];
  item: Relation;
  disabled: boolean;
  change: (patch: Partial<Relation>) => void;
  remove: () => void;
}) {
  const { t } = useT("projects");
  const memberChoice = (from: boolean) => (
    <>
      <Text>{t(from ? "graph.from_member" : "graph.to_member")}</Text>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
        {members.map((member) => {
          const key = agreementKey(member.member_type, member.member_id);
          const a = agreementKey(item.from_member_type, item.from_member_id);
          const b = agreementKey(item.to_member_type, item.to_member_id);
          return (
            <Button
              key={key}
              size="sm"
              variant={key === (from ? a : b) ? "default" : "outline"}
              disabled={disabled || key === (from ? b : a)}
              onPress={() =>
                change(
                  from
                    ? { from_member_type: member.member_type, from_member_id: member.member_id }
                    : { to_member_type: member.member_type, to_member_id: member.member_id },
                )
              }
            >
              <Text>{member.label}</Text>
            </Button>
          );
        })}
      </ScrollView>
    </>
  );
  return (
    <>
      {memberChoice(true)}
      {memberChoice(false)}
      <Text>{t("graph.relation_type")}</Text>
      <View className="flex-row flex-wrap gap-2">
        {agreementTypes.map((type) => (
          <Button
            key={type}
            size="sm"
            variant={type === item.type ? "default" : "outline"}
            disabled={disabled}
            onPress={() => change({ type })}
          >
            <Text>{t("graph." + type)}</Text>
          </Button>
        ))}
      </View>
      {(["label", "trigger", "deliverables", "acceptance"] as const).map((field) => {
        const label = field === "label" ? t("graph.relation_label") : t(`graph.${field}`);
        return (
          <View className="gap-1" key={field}>
            <Text>{label}</Text>
            <TextField
              accessibilityLabel={label}
              editable={!disabled}
              value={field === "deliverables" ? item.deliverables.join(",") : item[field]}
              onChangeText={(value) =>
                change(field === "deliverables" ? { deliverables: value.split(/[,，]/) } : { [field]: value })
              }
            />
          </View>
        );
      })}
      <Button variant="destructive" disabled={disabled} onPress={remove}>
        <Text>{t("graph.delete")}</Text>
      </Button>
    </>
  );
}
