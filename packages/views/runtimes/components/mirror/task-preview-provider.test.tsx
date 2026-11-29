import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { ApiError, api } from "@multica/core/api";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../../../test/i18n";
import { TaskPreviewProvider, useTaskPreviews } from "./task-preview-provider";

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (select: (value: { user: { id: string } }) => unknown) => select({ user: { id: "member" } }),
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/core/api")>(),
  api: { getTaskOperationPreview: vi.fn(async (_workspace: string, id: string) => ({ kind: "web", id })) },
}));
vi.mock("@multica/core/chat/queries", () => ({ useTaskMessages: () => ({ data: undefined }) }));
vi.mock("./use-video-session", () => ({ useVideoSession: () => ({ state: "streaming", stream: {} }) }));
vi.mock("./mirror-video", () => ({ MirrorVideo: ({ label }: { label: string }) => <video aria-label={label} /> }));

afterEach(() => vi.useRealTimers());

function Route({ surface, taskId }: { readonly surface: string; readonly taskId: string }) {
  useTaskPreviews("workspace", surface, [{ id: taskId, issue_id: "issue-a", status: "running" }], "Preview task");
  return null;
}

it("keeps a dismissed preview closed from the linked chat into the task and on a new run", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const app = (surface: string, taskId: string) => (
    <QueryClientProvider client={queryClient}>
      <TaskPreviewProvider><Route key={surface} surface={surface} taskId={taskId} /></TaskPreviewProvider>
    </QueryClientProvider>
  );
  const view = renderWithI18n(app("chat:one", "first"));
  fireEvent.click(await screen.findByRole("button", { name: "Close preview" }));
  expect(screen.queryByRole("complementary")).toBeNull();

  view.rerender(app("issue:issue-a", "second"));
  await waitFor(() => expect(screen.getByRole("button", { name: "View agent activity" })).toBeVisible());
  expect(screen.queryByRole("complementary")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "View agent activity" }));
  expect(screen.getByRole("complementary", { name: "Preview task" })).toBeVisible();
});

it("keeps the playing viewer through a temporary lookup failure and removes it on access denial", async () => {
  const read = vi.mocked(api.getTaskOperationPreview);
  const desktop = {
    kind: "desktop", id: "task-a",
    source: {
      resource: { backendIdentity: "https://example.test", workspaceId: "workspace", runtimeId: "runtime", uid: 501, displayId: 1 },
      source: { kind: "physical", sourceId: "screen" }, nativeEpoch: "epoch", generation: "generation", primary: true,
    },
  } as const;
  read.mockResolvedValueOnce(desktop);
  const queryClient = new QueryClient();
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TaskPreviewProvider><Route surface="issue:issue-a" taskId="task-a" /></TaskPreviewProvider>
    </QueryClientProvider>,
  );
  const video = await screen.findByLabelText("Preview task", { selector: "video" });
  const lookup = { queryKey: ["task-operation-preview", "workspace", "member", "task-a", "status"], exact: true };
  vi.useFakeTimers();
  const refetch = () => act(async () => {
    await queryClient.refetchQueries(lookup);
    await vi.advanceTimersByTimeAsync(1);
  });

  read.mockRejectedValueOnce(new ApiError("Unavailable", 503, "Unavailable"));
  await refetch();
  expect(screen.getByLabelText("Preview task", { selector: "video" })).toBe(video);

  read.mockRejectedValueOnce(new ApiError("Forbidden", 403, "Forbidden"));
  await refetch();
  expect(screen.queryByLabelText("Preview task", { selector: "video" })).toBeNull();

  read.mockRejectedValueOnce(new ApiError("Unavailable", 503, "Unavailable"));
  await refetch();
  expect(screen.queryByLabelText("Preview task", { selector: "video" })).toBeNull();
});
