// @vitest-environment node
import { expect, it, vi } from "vitest";
import type { ApplicationBoard, ApplicationInstance, ApplicationOperationRequest } from "./schema";
import { currentBulkSelection, enqueueBulk } from "./bulk";

const item = { applicationId: "app", runtimeId: "host", revision: 2 };
const row = {
  id: "instance",
  workspace_id: "ws",
  application_id: "app",
  runtime_id: "host",
  can_manage: true,
} as ApplicationInstance;
const board = {
  applications: [{ id: "app", workspace_id: "ws", revision: 2 }],
  instances: [row],
} as ApplicationBoard;

it("checks the current workspace, visible instances, permission and revision before bulk changes", () => {
  const current = (visible: ApplicationInstance[], input = item) =>
    currentBulkSelection(board, "ws", visible, { instance: input });
  expect(current([row]).get("instance")).toEqual(item);
  expect(current([]).size).toBe(0);
  expect(current([{ ...row, can_manage: false }]).size).toBe(0);
  expect(current([{ ...row, workspace_id: "other" }]).size).toBe(0);
  expect(current([{ ...row, runtime_id: "replacement" }]).size).toBe(0);
  expect(current([row], { ...item, revision: 1 }).size).toBe(0);
});

it("retains the original key only for an identical unconfirmed operation", async () => {
  const receipts = new Map();
  const next = vi
    .fn()
    .mockReturnValueOnce("first")
    .mockReturnValueOnce("second")
    .mockReturnValueOnce("third");
  const send = vi.fn(async (id: string, _input: ApplicationOperationRequest) => {
    if (id === "other") throw new Error("interrupted");
    return { id: "receipt" };
  });
  const input = {
    action: "restart" as const,
    force: true,
    items: [item, { ...item, applicationId: "other" }],
  };
  const results = await enqueueBulk("ws", input, receipts, send, next);
  expect(results.succeeded).toEqual(["receipt"]);
  expect(results.failed.map((result) => result.item.applicationId)).toEqual(["other"]);
  const retry = { ...input, items: results.failed.map(({ item }) => item) };
  await enqueueBulk("ws", retry, receipts, send, next);
  await enqueueBulk("ws", { ...retry, action: "start" }, receipts, send, next);
  expect(send.mock.calls.map(([, request]) => request.idempotency_key)).toEqual([
    "first",
    "second",
    "second",
    "third",
  ]);
  expect(send.mock.calls[3]?.[1].force).toBe(false);
  expect(receipts.size).toBe(1);
});
