// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { desktopManagementTarget, DesktopControl } from "./desktop-control";
import type { AgentDesktopControlStatus } from "../types/vscreen";

const source = { kind: "physical", sourceId: "screen-a" } as const;
function fixture() {
  vi.useFakeTimers();
  const lease: AgentDesktopControlStatus = {
    state: "controlling",
    controlId: "lease",
    leaseExpiresAt: new Date(Date.now() + 5000).toISOString(),
    leaseMaxExpiresAt: new Date(Date.now() + 3500).toISOString(),
  };
  const transport = {
    readiness: vi.fn(),
    status: vi.fn(async (): Promise<AgentDesktopControlStatus | null> => lease),
    request: vi.fn(async (): Promise<AgentDesktopControlStatus | null> => lease),
    send: vi.fn(async () => ({ clipboard: null })),
    stop: vi.fn(async () => undefined),
  };
  const update = vi.fn();
  return { transport, update, lease, control: new DesktopControl(transport, source, update) };
}
afterEach(() => {
  vi.useRealTimers();
});
it("requires explicit approval and stops at the earlier server deadline", async () => {
  const { control, transport } = fixture();
  transport.request.mockResolvedValueOnce({ state: "waiting_for_approval", requestId: "request" });
  await control.request();
  await control.send({ action: "press", key: "return" });
  expect(transport.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  await control.send({ action: "text", text: "拼音" });
  expect(transport.send).toHaveBeenCalledWith(
    "lease",
    { source, action: "text", text: "拼音" },
    expect.any(AbortSignal),
  );
  await vi.advanceTimersByTimeAsync(1500);
  await control.send({ action: "press", key: "return" });
  expect(transport.send).toHaveBeenCalledOnce();
  expect(transport.stop).toHaveBeenCalledWith({ controlId: "lease" });
  expect(transport.stop).toHaveBeenCalledOnce();
});
it("serializes motion, discards queued input on loss, and never retries text", async () => {
  const { control, transport, update } = fixture();
  await control.request();
  transport.send.mockRejectedValueOnce(new Error("offline"));
  const results = await Promise.all([
    control.send({ action: "text", text: "hello" }),
    control.send({ action: "press", key: "return" }),
  ]);
  expect(results).toEqual([null, null]);
  expect(transport.send).toHaveBeenCalledOnce();
  expect(update).toHaveBeenLastCalledWith({ state: "unknown" });
});
it("does not resume an unrelated lease and cancels a late request on exit", async () => {
  const { control, transport } = fixture();
  const pending = control.request();
  control.dispose();
  await pending;
  await vi.advanceTimersByTimeAsync(2500);
  await control.send({ action: "click", x: 0.5, y: 0.5 });
  expect(transport.stop).toHaveBeenCalledWith({ controlId: "lease" });
  expect(transport.stop).toHaveBeenCalledOnce();
  expect(transport.status).not.toHaveBeenCalled();
  expect(transport.send).not.toHaveBeenCalled();
});
it("loses control immediately when the broker revokes it", async () => {
  const { control, transport } = fixture();
  await control.request();
  transport.status.mockResolvedValueOnce({ state: "other_controller" });
  await vi.advanceTimersByTimeAsync(2000);
  await control.send({ action: "click", x: 0.5, y: 0.5 });
  expect(transport.send).not.toHaveBeenCalled();
  expect(transport.stop).not.toHaveBeenCalled();
});

it("keeps stop available after a failed release and blocks all further input", async () => {
  const { control, transport, update } = fixture();
  await control.request();
  transport.stop.mockRejectedValueOnce(new Error("unconfirmed"));
  expect(await control.stop()).toBe(false);
  await control.send({ action: "press", key: "return" });
  expect(transport.send).not.toHaveBeenCalled();
  expect(update).toHaveBeenLastCalledWith({ state: "stop_failed" });
  expect(await control.stop()).toBe(true);
  expect(update).toHaveBeenLastCalledWith({ state: "view" });
});

it("keeps only the latest unsent pointer location before a click", async () => {
  const { control, transport } = fixture();
  await control.request();
  await Promise.all([
    control.send({ action: "move", x: 0.2, y: 0.1 }),
    control.send({ action: "move", x: 0.4, y: 0.1 }),
    control.send({ action: "move", x: 0.6, y: 0.1 }),
    control.send({ action: "click", x: 0.6, y: 0.1 }),
  ]);
  expect(transport.send.mock.calls).toHaveLength(3);
  expect(transport.send).toHaveBeenNthCalledWith(
    2,
    "lease",
    { source, action: "move", x: 0.6, y: 0.1 },
    expect.any(AbortSignal),
  );
  await control.stop();
});

it("batches adjacent committed text but never crosses a backspace", async () => {
  const { control, transport } = fixture();
  await control.request();
  await Promise.all([
    control.send({ action: "click", x: 0.2, y: 0.25 }),
    control.send({ action: "text", text: "远" }),
    control.send({ action: "text", text: "程" }),
    control.send({ action: "press", key: "delete" }),
    control.send({ action: "text", text: "端" }),
  ]);
  expect(transport.send).toHaveBeenCalledTimes(4);
  expect(transport.send).toHaveBeenNthCalledWith(
    2,
    "lease",
    { source, action: "text", text: "远程" },
    expect.any(AbortSignal),
  );
  expect(transport.send).toHaveBeenNthCalledWith(
    3,
    "lease",
    { source, action: "press", key: "delete" },
    expect.any(AbortSignal),
  );
  await control.stop();
});

it("allows only active, authorized management targets and never grants the manager a viewer lease", () => {
  const expires = new Date(Date.now() + 60_000).toISOString();
  const pending = {
    canManage: true,
    state: "approval_pending" as const,
    requestId: "req",
    requesterId: "user",
    requestExpiresAt: expires,
  };
  expect(desktopManagementTarget(pending)).toMatchObject({ kind: "approval", id: "req", member: "user" });
  expect(desktopManagementTarget({ ...pending, canManage: false })).toBeNull();
  expect(desktopManagementTarget(pending, Date.parse(expires))).toBeNull();
  expect(desktopManagementTarget({ ...pending, state: "waiting_for_approval" })).toBeNull();
  const controlling = {
    canManage: true,
    state: "other_controller" as const,
    controllerId: "user",
    controlId: "lease",
    leaseExpiresAt: expires,
    leaseMaxExpiresAt: expires,
  };
  expect(desktopManagementTarget(controlling)).toMatchObject({ kind: "lease", id: "lease" });
  expect(desktopManagementTarget({ ...controlling, leaseMaxExpiresAt: undefined })).toBeNull();
  expect(desktopManagementTarget({ ...controlling, state: "controlling" })).toBeNull();
});

it("cancels only the pending viewer request even when the reply is late", async () => {
  const { control, transport } = fixture();
  transport.request.mockResolvedValueOnce({ state: "waiting_for_approval", requestId: "pending" });
  const requested = control.request();
  control.dispose();
  await requested;
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.stop).toHaveBeenCalledWith({ requestId: "pending" });
});
