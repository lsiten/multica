// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { WSSubscriptionSetup } from "@/lib/use-ws-subscriptions";
import type { WSClient } from "@/data/realtime/ws-client";
import { humanRequestKeys, useHumanRequestsRealtime } from "./human-requests";

const state = vi.hoisted(() => ({
  client: undefined as unknown as QueryClient,
  setup: undefined as unknown as WSSubscriptionSetup,
}));
vi.mock("@tanstack/react-query", async (load) => ({
  ...await load<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => state.client,
}));
vi.mock("@/data/api", () => ({ api: {} }));
vi.mock("@/data/workspace-store", () => ({ useWorkspaceStore: vi.fn() }));
vi.mock("@/lib/use-ws-subscriptions", () => ({
  useWSSubscriptions: (setup: WSSubscriptionSetup) => { state.setup = setup; },
}));

it("refreshes the matching request and composer, then recovers the workspace on reconnect", () => {
  const client = new QueryClient();
  state.client = client;
  const detail = humanRequestKeys.detail("workspace", "request");
  const other = humanRequestKeys.detail("workspace", "another");
  const foreign = humanRequestKeys.detail("other", "request");
  const issue = humanRequestKeys.composer("workspace", "me", "comment", "issue");
  const chat = humanRequestKeys.composer("workspace", "me", "chat", "chat");
  for (const key of [detail, other, foreign, issue, chat]) client.setQueryData(key, {});
  const off = vi.fn();
  const on = vi.fn<(name: string, handler: (payload: unknown) => void) => () => void>(() => off);
  const onReconnect = vi.fn<(handler: () => void) => () => void>(() => off);
  useHumanRequestsRealtime();
  const cleanups = state.setup({ on, onReconnect } as unknown as WSClient, "workspace");
  expect(on).toHaveBeenCalledWith("human-request:changed", expect.any(Function));
  const changed = on.mock.calls[0]![1];
  changed({ request_id: "request", issue_id: "issue", chat_session_id: "" });
  for (const key of [detail, issue]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of [other, chat, foreign]) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  onReconnect.mock.calls[0]![0]();
  for (const key of [other, chat]) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  expect(client.getQueryState(foreign)?.isInvalidated).toBe(false);
  cleanups?.forEach(cleanup => cleanup());
  expect(off).toHaveBeenCalledTimes(2);
  client.clear();
});

it.each(["change", "reconnect"])("supersedes an older first read on %s", async event => {
  const client = new QueryClient();
  state.client = client;
  const key = humanRequestKeys.detail("workspace", "request");
  let finish!: (status: string) => void;
  const original = new Promise<string>(resolve => { finish = resolve; });
  const queryFn = vi.fn<() => Promise<string>>().mockReturnValueOnce(original).mockResolvedValue("answered");
  const observer = new QueryObserver(client, { queryKey: key, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  const on = vi.fn<(name: string, handler: (payload: unknown) => void) => () => void>(() => vi.fn());
  const onReconnect = vi.fn<(handler: () => void) => () => void>(() => vi.fn());
  useHumanRequestsRealtime();
  const cleanups = state.setup({ on, onReconnect } as unknown as WSClient, "workspace");
  try {
    expect(queryFn).toHaveBeenCalledTimes(1);
    if (event === "change") on.mock.calls[0]![1]({ request_id: "request" });
    else onReconnect.mock.calls[0]![0]();
    await vi.waitFor(() => expect(client.getQueryData(key)).toBe("answered"));
    finish("pending");
    await original;
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(key)).toBe("answered");
  } finally {
    cleanups?.forEach(cleanup => cleanup());
    unsubscribe();
    client.clear();
  }
});
