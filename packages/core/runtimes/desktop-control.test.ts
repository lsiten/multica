// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { desktopManagementTarget, DesktopControl } from "./desktop-control";
import type { AgentDesktopControlInput, AgentDesktopControlStatus, DesktopInputOrder } from "../types/vscreen";

const source = { kind: "physical", sourceId: "screen-a" } as const;
function fixture(capabilities: Partial<AgentDesktopControlStatus> = {}) {
  vi.useFakeTimers();
  const lease: AgentDesktopControlStatus = {
    state: "controlling",
    controlId: "lease",
    leaseExpiresAt: new Date(Date.now() + 5000).toISOString(),
    leaseMaxExpiresAt: new Date(Date.now() + 3500).toISOString(),
    ...capabilities,
  };
  const transport = {
    readiness: vi.fn(),
    status: vi.fn(async (): Promise<AgentDesktopControlStatus | null> => lease),
    request: vi.fn(async (): Promise<AgentDesktopControlStatus | null> => lease),
    newStream: vi.fn(() => "stream"),
    send: vi.fn<(
      id: string, input: AgentDesktopControlInput, signal: AbortSignal, order?: DesktopInputOrder,
    ) => Promise<{ clipboard: null }>>(async () => ({ clipboard: null })),
    stop: vi.fn(async () => undefined),
  };
  const update = vi.fn();
  return { transport, update, lease, control: new DesktopControl(transport, source, update) };
}
afterEach(() => {
  vi.useRealTimers();
});

const wheel = (dy: number, x = 0.5) => ({ action: "scroll", x, y: 0.5, dy, dx: 0 } as const);
const slow = (ms: number) => () => new Promise<{ clipboard: null }>(resolve => {
  setTimeout(() => resolve({ clipboard: null }), ms);
});

it("sends the lift position before a slow acknowledgement and cancels all delayed samples on stop", async () => {
  const { control, transport } = fixture({ orderedMoves: true, orderedScroll: true });
  transport.send.mockImplementation(slow(600));
  await control.request();
  for (let index = 0; index < 30; index++) {
    void control.send(wheel(-1));
    await vi.advanceTimersByTimeAsync(16);
  }
  expect(transport.send).toHaveBeenCalledTimes(3);
  expect(control.canCoast()).toBe(false);
  control.flushMotion();
  expect(transport.send).toHaveBeenCalledTimes(4);
  expect(transport.send.mock.calls[3]?.[1].dy).toBe(-30);
  void control.send(wheel(1));
  control.flushMotion();
  await control.stop();
  await vi.advanceTimersByTimeAsync(800);
  expect(transport.send).toHaveBeenCalledTimes(4);
  expect(transport.send.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("uses observed motion latency to gate inertia and preserves the original stream across status polls", async () => {
  const { control, transport } = fixture({ orderedMoves: true, orderedScroll: true });
  await control.request();
  expect(control.canCoast()).toBe(false);
  transport.send.mockImplementationOnce(slow(32)).mockImplementationOnce(slow(600));
  void control.send(wheel(1));
  await vi.advanceTimersByTimeAsync(32);
  expect(control.canCoast()).toBe(true);
  void control.send(wheel(1));
  await vi.advanceTimersByTimeAsync(2100);
  expect(control.canCoast()).toBe(false);
  await control.send(wheel(-1));
  expect(transport.newStream).toHaveBeenCalledOnce();
  expect(transport.send.mock.calls[2]?.[3]?.sequence).toBe(3);
  await control.stop();
  expect(control.canCoast()).toBe(false);
});

it("does not add momentum on a legacy server that only orders mouse moves", async () => {
  const { control } = fixture({ orderedMoves: true });
  await control.request();
  await control.send({ action: "move", x: 0.5, y: 0.5 });
  expect(control.canCoast()).toBe(false);
  await control.stop();
});

it("keeps only three absolute moves in flight and waits for every reply before a click or drag", async () => {
  const { control, transport } = fixture({ orderedMoves: true });
  transport.send.mockImplementationOnce(slow(350)).mockImplementationOnce(slow(110)).mockImplementationOnce(slow(80));
  await control.request();
  for (let i = 0; i < 9; i++) {
    void control.send({ action: "move", x: i / 10, y: 0.4 });
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(transport.send.mock.calls.map(([, , , order]) => order?.sequence)).toEqual([1, 2, 3]);
  void control.send({ action: "click", x: 0.8, y: 0.4 });
  void control.send({ action: "drag", x: 0.8, y: 0.4, x2: 0.2, y2: 0.3 });
  await vi.advanceTimersByTimeAsync(259);
  expect(transport.send).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(transport.send.mock.calls.slice(3).map(([, input, , order]) => [input.action, order])).toEqual([
    ["click", undefined], ["drag", undefined],
  ]);
  await control.stop();
});

it("sends cumulative scroll positions and does not mix anchors or other input into a batch", async () => {
  const { control, transport } = fixture({ orderedMoves: true, orderedScroll: true });
  transport.send.mockImplementationOnce(slow(300)).mockImplementationOnce(slow(60)).mockImplementationOnce(slow(70));
  await control.request();
  void control.send(wheel(2));
  void control.send(wheel(4));
  await vi.advanceTimersByTimeAsync(32);
  void control.send(wheel(-6));
  await vi.advanceTimersByTimeAsync(32);
  void control.send(wheel(5, 0.8));
  void control.send({ action: "press", key: "return" });
  await vi.advanceTimersByTimeAsync(235);
  expect(transport.send.mock.calls.map(([, input, , order]) => [input.dy, order?.sequence, order?.scrollBatch]))
    .toEqual([[2, 1, 1], [6, 2, 1], [0, 3, 1]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(transport.send.mock.calls[3]?.[1]).toMatchObject({ x: 0.8, dy: 5 });
  expect(transport.send.mock.calls[3]?.[3]).toEqual({ stream: "stream", sequence: 4, scrollBatch: 4 });
  expect(transport.send.mock.calls[4]?.[1].action).toBe("press");
  await control.stop();
});

it.each([{}, { orderedMoves: true }, { orderedMoves: true, orderedScroll: true }])(
  "keeps all wheel lines across protocol limits and drops a queued zero reversal with %o", async (capabilities) => {
    const { control, transport } = fixture(capabilities);
    transport.send.mockImplementationOnce(slow(600));
    await control.request();
    void control.send({ action: "press", key: "tab" });
    void control.send(wheel(8));
    void control.send(wheel(-8));
    void control.send(wheel(0));
    for (let index = 0; index < 30; index++) void control.send(wheel(12));
    await vi.advanceTimersByTimeAsync(700);
    expect(transport.send.mock.calls.map(([, input]) => input.dy)).toEqual([undefined, 192, 168]);
    if (!("orderedScroll" in capabilities)) {
      expect(transport.send.mock.calls.every(([, , , order]) => !order)).toBe(true);
    }
    await control.stop();
  },
);

it("times out stalled motion without replaying a click or blocking a new lease", async () => {
  const expires = new Date(Date.now() + 60_000).toISOString();
  const { control, transport, update, lease } = fixture({ orderedMoves: true, leaseExpiresAt: expires, leaseMaxExpiresAt: expires });
  transport.send.mockImplementationOnce(slow(6000));
  await control.request();
  const old = control.send({ action: "move", x: 0.1, y: 0.4 });
  const click = control.send({ action: "click", x: 0.1, y: 0.4 });
  await vi.advanceTimersByTimeAsync(4000);
  expect(await Promise.all([old, click])).toEqual([null, null]);
  expect(transport.send.mock.calls[0]?.[2].aborted).toBe(true);
  expect(update).toHaveBeenLastCalledWith({ state: "unknown" });
  const fresh = { ...lease, controlId: "new" };
  transport.request.mockResolvedValue(fresh);
  transport.status.mockResolvedValue(fresh);
  await control.request();
  await control.send({ action: "move", x: 0.9, y: 0.1 });
  expect(transport.send.mock.calls[1]?.[0]).toBe("new");
  await vi.advanceTimersByTimeAsync(2500);
  expect(transport.send).toHaveBeenCalledTimes(2);
  expect(transport.stop).toHaveBeenCalledOnce();
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ state: "active" }));
  await control.stop();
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
