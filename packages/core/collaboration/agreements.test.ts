// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SquadCollaborationMember, SquadCollaborationRelation } from "../types/collaboration-graph";
import { agreementRequest, checkAgreements, newAgreement } from "./agreements";

const members: SquadCollaborationMember[] = [
  { member_type: "agent", member_id: "same", role: "lead", label: "Agent" },
  { member_type: "member", member_id: "same", role: "member", label: "Member" },
];

describe("squad collaboration agreements", () => {
  it("distinguishes member kinds with identical ids and sends a revision without the draft id", () => {
    const first = newAgreement(members, [], "draft")!;
    expect(first).toMatchObject({ from_member_type: "agent", to_member_type: "member", type: "handoff" });
    expect(checkAgreements(members, [first])).toEqual({ invalidRelations: false, duplicateRelations: false });
    const request = agreementRequest(12, [{ ...first, deliverables: [" file ", " "] }]);
    expect(request.expected_revision).toBe(12);
    expect(request.relations[0]).not.toHaveProperty("id");
    expect(request.relations[0]?.deliverables).toEqual(["file"]);
  });

  it("rejects repeated, self-directed and revoked relationships", () => {
    const first = newAgreement(members, [], "draft")!;
    expect(checkAgreements(members, [first, { ...first, id: "copy" }]).duplicateRelations).toBe(true);
    expect(checkAgreements(members, [{ ...first, to_member_type: "agent" }]).invalidRelations).toBe(true);
    expect(checkAgreements(members.slice(1), [first]).invalidRelations).toBe(true);
  });

  it("offers unused directed pairs before stopping at the last available type", () => {
    const entries: SquadCollaborationRelation[] = [];
    for (let i = 0; i < 8; i++) {
      const next = newAgreement(members, entries, String(i));
      expect(next).not.toBeNull();
      entries.push(next!);
      expect(checkAgreements(members, entries).duplicateRelations).toBe(false);
    }
    expect(newAgreement(members, entries, "overflow")).toBeNull();
    expect(newAgreement(members.slice(1), [], "empty")).toBeNull();
  });
});
