import type {
  SquadCollaborationMember,
  SquadCollaborationRelation,
  UpdateSquadCollaborationGraphRequest,
} from "../types/collaboration-graph";

export const agreementTypes = ["coordinate", "handoff", "review", "accept"] as const;

export function agreementKey(type: string, id: string) {
  return type + ":" + id;
}

export function checkAgreements(
  members: SquadCollaborationMember[],
  relations: SquadCollaborationRelation[],
) {
  const available = new Set(members.map((member) => agreementKey(member.member_type, member.member_id)));
  const seen = new Set<string>();
  let duplicateRelations = false;
  let invalidRelations = false;
  for (const relation of relations) {
    const from = agreementKey(relation.from_member_type, relation.from_member_id);
    const to = agreementKey(relation.to_member_type, relation.to_member_id);
    if (
      from === to ||
      !available.has(from) ||
      !available.has(to) ||
      !agreementTypes.includes(relation.type) ||
      !["member", "agent"].includes(relation.from_member_type) ||
      !["member", "agent"].includes(relation.to_member_type)
    ) {
      invalidRelations = true;
    }
    const key = JSON.stringify([from, to, relation.type]);
    if (seen.has(key)) duplicateRelations = true;
    seen.add(key);
  }
  return { invalidRelations, duplicateRelations };
}

export function agreementRequest(
  revision: number,
  relations: SquadCollaborationRelation[],
): UpdateSquadCollaborationGraphRequest {
  return {
    expected_revision: revision,
    relations: relations.map(({ id: _id, ...item }) => ({
      ...item,
      deliverables: item.deliverables.map((entry) => entry.trim()).filter(Boolean),
    })),
  };
}

export function newAgreement(
  members: SquadCollaborationMember[],
  relations: SquadCollaborationRelation[],
  id: string,
) {
  const used = new Set(
    relations.map((item) =>
      JSON.stringify([
        item.from_member_type,
        item.from_member_id,
        item.to_member_type,
        item.to_member_id,
        item.type,
      ]),
    ),
  );
  for (const type of ["handoff", "coordinate", "review", "accept"] as const) {
    for (const from of members) {
      for (const to of members) {
        if (from.member_id === to.member_id && from.member_type === to.member_type) continue;
        if (used.has(JSON.stringify([from.member_type, from.member_id, to.member_type, to.member_id, type])))
          continue;
        return {
          id,
          from_member_id: from.member_id,
          from_member_type: from.member_type,
          to_member_id: to.member_id,
          to_member_type: to.member_type,
          type,
          label: "",
          trigger: "",
          acceptance: "",
          deliverables: [],
        } satisfies SquadCollaborationRelation;
      }
    }
  }
  return null;
}
