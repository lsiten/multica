// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import {
  applicationOperationSchema,
  type ApplicationOperationRequest,
} from "@multica/core/applications/schema";
import { api } from "@/data/api";
import { invalidateSessionEpoch } from "@/data/session-epoch";
import { latestReceipt, operationOptions, submitApplicationRequest } from "./applications";

vi.mock("@/data/api", () => ({ api: { applicationOperation: vi.fn(), getApplicationOperation: vi.fn() } }));
vi.mock("@/data/workspace-store", () => ({ useWorkspaceStore: vi.fn() }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: vi.fn() }));
vi.mock("@/lib/use-ws-subscriptions", () => ({ useWSSubscriptions: vi.fn() }));

const ws = "11111111-1111-4111-8111-111111111111";
const app = "22222222-2222-4222-8222-222222222222";
const host = "33333333-3333-4333-8333-333333333333";
const id = "44444444-4444-4444-8444-444444444444";
const run = applicationOperationSchema.parse({
  id,
  application_id: app,
  workspace_id: ws,
  actor_type: "member",
  actor_id: ws,
  state: "running",
  action: "start",
  created_at: "now",
  snapshot: {
    root_runtime_id: host,
    root_revision: 1,
    placements: {},
    plan: { root_id: app, nodes: [], waves: [] },
  },
});
const input: ApplicationOperationRequest = {
  action: "start",
  revision: 1,
  runtime_id: host,
  idempotency_key: "first",
  placements: {},
};
afterEach(() => {
  invalidateSessionEpoch();
  vi.resetAllMocks();
});

it("reuses the exact unconfirmed operation across sheet mounts and retires it only after a receipt", async () => {
  const send = vi.mocked(api.applicationOperation);
  send.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(run);
  await expect(submitApplicationRequest(ws, "one", app, input)).rejects.toThrow("offline");
  for (const [member, revision, key] of [
    ["two", 1, "second"],
    ["one", 2, "new"],
    ["one", 1, "retry"],
    ["one", 1, "again"],
  ] as const) {
    await submitApplicationRequest(ws, member, app, { ...input, revision, idempotency_key: key });
  }
  expect(send.mock.calls.map(([, , value]) => ("cancel" in value ? null : value.idempotency_key))).toEqual([
    "first",
    "second",
    "new",
    "first",
    "again",
  ]);
});

it("clears an unresolved key when the signed-in session changes", async () => {
  const send = vi.mocked(api.applicationOperation);
  send.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(run);
  await expect(submitApplicationRequest(ws, "one", app, input)).rejects.toThrow();
  invalidateSessionEpoch();
  await submitApplicationRequest(ws, "one", app, { ...input, idempotency_key: "new-session" });
  expect(send).toHaveBeenLastCalledWith(ws, app, { ...input, idempotency_key: "new-session" });
});

it("fetches by receipt ID and never adopts status from a different runtime", async () => {
  const client = new QueryClient();
  const get = vi.mocked(api.getApplicationOperation);
  get
    .mockResolvedValueOnce(run)
    .mockResolvedValueOnce({ ...run, snapshot: { ...run.snapshot, root_runtime_id: ws } });
  const options = operationOptions(ws, "one", { app, id, runtime: host });
  await expect(client.fetchQuery(options)).resolves.toEqual(run);
  expect(get).toHaveBeenCalledWith(ws, app, id, expect.any(AbortSignal));
  await client.invalidateQueries({ queryKey: options.queryKey });
  await expect(client.fetchQuery(options)).rejects.toThrow("Operation runtime changed");
  expect(client.getQueryData(options.queryKey)).toEqual(run);
  client.clear();
});

it("keeps newer running and terminal receipts over an older board or poll", () => {
  const queued = { ...run, state: "queued" as const };
  const done = { ...run, state: "completed" as const };
  expect(latestReceipt(run, queued)).toBe(run);
  expect(latestReceipt(queued, run)).toBe(run);
  expect(latestReceipt(done, run)).toBe(done);
  expect(latestReceipt(run, done)).toBe(done);
});
