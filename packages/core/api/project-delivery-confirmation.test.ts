// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  confirmsDeliveryMove,
  confirmsDeliverySave,
  deliveryReadiness,
  type DeliveryRevision,
} from "./project-delivery";

const required = { issue_id: "requirement", required: true };
const optional = { issue_id: "optional", required: false };
const batch: DeliveryRevision = {
  id: "a",
  revision: 2,
  title: "Release",
  state: "open",
  due_date: "2027-01-04",
  scope: [required, optional],
  reason: "",
  changed_by: "member",
  recorded_at: "now",
};

describe("delivery receipts", () => {
  it("requires the requested revision, identity, dates and mandatory tasks on save", () => {
    const draft = { ...batch, state: "open" as const, expected_revision: 1 };
    expect(confirmsDeliverySave({ ...batch, scope: [optional, required] }, draft)).toBe(true);
    for (const change of [
      { revision: 3 },
      { id: "other" },
      { due_date: "2027-01-03" },
      { scope: [required] },
      { scope: [optional, { ...required, required: false }] },
    ])
      expect(confirmsDeliverySave({ ...batch, ...change }, draft)).toBe(false);
  });
  it("checks both revisions and both sides of a move", () => {
    const move = {
      from_id: "a",
      to_id: "b",
      issue_id: required.issue_id,
      from_revision: 1,
      to_revision: 4,
      reason: "Postponed",
    };
    const source = { ...batch, scope: [optional] };
    const destination = { ...batch, id: "b", revision: 5, scope: [required] };
    expect(confirmsDeliveryMove([destination, source], move)).toBe(true);
    expect(confirmsDeliveryMove([destination, batch], move)).toBe(false);
    expect(confirmsDeliveryMove([{ ...destination, revision: 4 }, source], move)).toBe(false);
    expect(confirmsDeliveryMove([{ ...destination, scope: [] }, source], move)).toBe(false);
  });
  it("does not count optional scope towards acceptance", () => {
    const accepted = {
      ...required,
      id: required.issue_id,
      identifier: "REQ-1",
      title: "Test",
      phase: "accepted",
      has_draft: false,
    };
    expect(deliveryReadiness(batch, [accepted])).toEqual({ total: 1, accepted: 1 });
    expect(deliveryReadiness(batch, [{ ...accepted, phase: "review" }])).toEqual({ total: 1, accepted: 0 });
  });
});
