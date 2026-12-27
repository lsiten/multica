import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setApiInstance, type ApiClient } from "@multica/core/api";
import { composeChatReferences } from "@multica/core/chat";
import { issueKeys } from "@multica/core/issues/queries";
import type { ChatMessage } from "@multica/core/types";
import { useChatTaskPreviews } from "./use-chat-task-previews";

const listTasks = vi.fn();
const { showPreviews, socket } = vi.hoisted(() => {
  let status: string | null = "connected";
  const listeners = new Set<() => void>();
  return {
    showPreviews: vi.fn(),
    socket: {
      getStatus: () => status,
      subscribeStatus(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      set(next: string | null) {
        status = next;
        listeners.forEach((listener) => listener());
      },
    },
  };
});

vi.mock("@multica/core/realtime", () => ({
  useOptionalWS: () => socket.getStatus() === null ? null : socket,
}));
vi.mock("../../runtimes/components/mirror/task-preview-provider", () => ({
  useTaskPreviews: showPreviews,
}));

function mention(id: string, session = "session", label = id): ChatMessage {
  return {
    id: "message-" + label,
    chat_session_id: session,
    role: "user",
    task_id: null,
    created_at: "2026-01-01T00:00:00Z",
    content: composeChatReferences("", [{
      id, label, content: "Issue details",
      source: { workspaceId: "ws", resource: { kind: "issue", id }, state: "saved", extent: "document" },
    }]),
  };
}

let client: QueryClient;
beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  setApiInstance({ listTasksByIssue: listTasks } as unknown as ApiClient);
  socket.set("connected");
  listTasks.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function mount(messages: ChatMessage[]) {
  return renderHook((session) => useChatTaskPreviews("ws", session, messages), {
    initialProps: "session",
    wrapper: ({ children }: { children: ReactNode }) =>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("follows the 16 most recently referenced issues, including a repeated mention", async () => {
  const messages = Array.from({ length: 17 }, (_, index) => mention("issue-" + index));
  messages.push(mention("issue-0", "session", "New title"));
  mount(messages);
  await advance(10);
  expect(listTasks).toHaveBeenCalledTimes(16);
  const ids = listTasks.mock.calls.map(([id]) => id);
  expect(ids).toContain("issue-0");
  expect(ids).not.toContain("issue-1");
});

it("uses lifecycle invalidation while connected and polls only the visible chat during an outage", async () => {
  const hook = mount([mention("first"), mention("second", "other")]);
  await advance(60_000);
  expect(listTasks).toHaveBeenCalledTimes(1);

  listTasks.mockResolvedValueOnce([
    { id: "finished", status: "completed" },
    { id: "run", status: "running" },
  ]);
  await act(() => client.invalidateQueries({ queryKey: issueKeys.tasks("first") }));
  await advance(10);
  expect(showPreviews).toHaveBeenLastCalledWith("ws", "chat:session", [
    expect.objectContaining({ id: "run", issue_title: "first" }),
  ], undefined);

  act(() => socket.set("reconnecting"));
  await advance(5_000);
  expect(listTasks).toHaveBeenCalledTimes(3);
  hook.rerender("other");
  await advance(5_000);
  expect(listTasks.mock.calls.map(([id]) => id)).toEqual(["first", "first", "first", "second", "second"]);

  act(() => socket.set("connected"));
  // The global reconnect handler invalidates active issue-task queries.
  await act(() => client.invalidateQueries({ queryKey: issueKeys.tasksAll() }));
  await advance(60_000);
  expect(listTasks).toHaveBeenCalledTimes(6);
  expect(listTasks.mock.lastCall?.[0]).toBe("second");
});

it("catches up after the first connection even if it opens before a fallback poll", async () => {
  socket.set("connecting");
  mount([mention("first")]);
  await advance(500);
  expect(listTasks).toHaveBeenCalledTimes(1);
  act(() => socket.set("connected"));
  await advance(10_000);
  expect(listTasks).toHaveBeenCalledTimes(2);
});

it("keeps checking for running issues without a realtime provider", async () => {
  socket.set(null);
  const hook = mount([mention("first")]);
  await advance(10_000);
  expect(listTasks).toHaveBeenCalledTimes(3);
  hook.unmount();
  await advance(10_000);
  expect(listTasks).toHaveBeenCalledTimes(3);
});
