import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiInstance, type ApiClient } from "@multica/core/api";
import { issueKeys } from "@multica/core/issues/queries";
import type { Issue, Requirement } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { RequirementOverview } from "./requirement-overview";

const realtime = vi.hoisted(() => ({
  status: "connected",
  changed: (_event: unknown) => {},
}));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/workspace", () => ({
  useActorName: () => ({ getActorName: (kind: string) => kind === "member" ? "Taylor" : "Team [A]" }),
}));
vi.mock("@multica/core/realtime", () => ({
  useWSStatus: () => realtime.status,
  useWSEvent: (event: string, handler: typeof realtime.changed) => {
    if (event === "human-request:changed") realtime.changed = handler;
  },
}));
vi.mock("../../common/human-request-card", () => ({
  HumanRequestCard: ({ requestId }: { requestId: string }) => <div>Review card {requestId}</div>,
}));

const issue = {
  id: "issue-1", workspace_id: "ws-1", kind: "requirement", description: "First draft",
  description_revision: 1, assignee_type: "agent", assignee_id: "agent-1",
} as Issue;

const approved: Requirement = {
  issue_id: issue.id, lifecycle_status: "confirmed", confirmed_revision: 3, unconfirmed_change: false,
};
const draft: Requirement = { issue_id: issue.id, lifecycle_status: "pending_confirm", unconfirmed_change: false };
const getRequirement = vi.fn<ApiClient["getRequirement"]>();
const getIssueContentVersion = vi.fn<ApiClient["getIssueContentVersion"]>();
const post = vi.fn<(message: string) => Promise<string | false>>();
let client: QueryClient;

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  realtime.status = "connected";
  getRequirement.mockReset().mockResolvedValue(approved);
  getIssueContentVersion.mockReset();
  post.mockReset().mockResolvedValue("comment-1");
  setApiInstance({ getRequirement, getIssueContentVersion } as unknown as ApiClient);
});

afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

function overview(current = issue, childCount: number | null = 0, readyForAcceptance = false) {
  return (
    <QueryClientProvider client={client}>
      <RequirementOverview
        issue={current}
        childCount={childCount}
        readyForAcceptance={readyForAcceptance}
        onRequestReview={post}
      />
    </QueryClientProvider>
  );
}

function seed(data: Requirement) {
  getRequirement.mockResolvedValue(data);
  client.setQueryData(issueKeys.requirement("ws-1", data.issue_id), data);
}

describe("requirement review and delivery", () => {
  it("requests an initial breakdown only with a known empty list, and supplements existing work on demand", async () => {
    seed(approved);
    const view = renderWithI18n(overview(issue, null));
    expect(screen.queryByRole("button", { name: "Request breakdown" })).not.toBeInTheDocument();
    view.rerender(overview());
    expect(screen.getByRole("button", { name: "Request breakdown" })).toBeEnabled();
    view.rerender(overview(issue, 2));
    expect(screen.queryByText("Ready to break down")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Request breakdown" })).not.toBeInTheDocument();
    expect(screen.getByText("Delivery pending")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Request additional tasks" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.stringContaining("requirement-breakdown")));
    expect(post.mock.calls[0]?.[0]).toContain("existing tasks");
    expect(await screen.findByRole("status")).toHaveTextContent("Request posted");
  });

  it.each([
    { changes: { delivery_ready: false }, count: 2, ready: true, status: "Delivery pending" },
    { changes: { delivery_ready: true }, count: null, ready: false, status: "Delivery ready for acceptance" },
    { changes: { accepted_revision: 3, delivery_ready: true }, count: null, ready: false, status: "Delivery accepted" },
    { changes: { accepted_revision: 3, delivery_ready: false }, count: 2, ready: true, status: "Delivery pending" },
    { changes: { accepted_revision: 2 }, count: 1, ready: true, status: "Delivery ready for acceptance" },
    { changes: { accepted_revision: 3 }, count: null, ready: false, status: "Delivery accepted" },
    { changes: { accepted_revision: 3, unconfirmed_change: true }, count: 1, ready: true, status: "Unsubmitted change" },
  ])("derives $status from $changes with $count direct tasks", ({ changes, count, ready, status }) => {
    seed({ ...approved, ...changes });
    renderWithI18n(overview(issue, count, ready));
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(!!screen.queryByRole("button", { name: "Request acceptance" })).toBe(status === "Delivery ready for acceptance");
    expect(!!screen.queryByRole("button", { name: "Submit for review" })).toBe(status === "Unsubmitted change");
    expect(screen.queryByRole("button", { name: "Request breakdown" })).not.toBeInTheDocument();
  });

  it.each([
    ["requirement-confirm", "Waiting for Taylor to confirm v4"],
    ["requirement-change-review", "Waiting for Taylor to review changes in v4"],
    ["requirement-breakdown", "Waiting for Taylor to review the task breakdown for v4"],
    ["requirement-acceptance", "Waiting for Taylor to accept delivery for v4"],
    ["future-review", "Waiting for Taylor to review v4"],
  ])("keeps %s with the designated reviewer and opens the existing card on demand", (key, status) => {
    seed({
      ...(key === "requirement-confirm" ? draft : approved),
      active_review: {
        id: "card-1", key, recipient_id: "reviewer", revision: 4,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    renderWithI18n(overview(issue, 2, true));
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Request |Submit for review/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Review card card-1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View review" }));
    expect(screen.getByText("Review card card-1")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    expect(getIssueContentVersion).not.toHaveBeenCalled();
  });

  it("shares an in-flight submission between two views and allows retry after a failed comment", async () => {
    seed(draft);
    let finish!: (value: false) => void;
    post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderWithI18n(<>{overview()}{overview()}</>);
    const buttons = screen.getAllByRole("button", { name: "Submit for review" });
    act(() => { buttons[0]!.click(); buttons[1]!.click(); });
    await waitFor(() => expect(buttons[1]).toBeDisabled());
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toContain("[@Team \\[A\\]](mention://agent/agent-1)");
    expect(post.mock.calls[0]?.[0]).toContain("requirement-confirm");
    await act(async () => { finish(false); });
    await waitFor(() => expect(buttons[0]).toBeEnabled());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(buttons[0]!);
    expect(await screen.findByRole("status")).toHaveTextContent("Request posted");
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("hands an offline request directly to the existing comment queue exactly once", async () => {
    onlineManager.setOnline(false);
    seed(draft);
    renderWithI18n(overview());
    fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0]).toHaveLength(1);
    await act(async () => { onlineManager.setOnline(true); });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("never carries a late successful request or an open baseline into another requirement", async () => {
    const other = { ...issue, id: "issue-2" };
    seed({ ...approved, issue_id: other.id });
    seed(approved);
    let finish!: (value: string) => void;
    post.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    getIssueContentVersion.mockImplementation(() => new Promise(() => {}));
    const view = renderWithI18n(overview(issue, 1, true));
    fireEvent.click(screen.getByRole("button", { name: "Approved v3" }));
    fireEvent.click(screen.getByRole("button", { name: "Request acceptance" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    view.rerender(overview(other, 1, true));
    expect(screen.getByRole("button", { name: "Request acceptance" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Approved v3" })).toHaveAttribute("aria-expanded", "false");
    await act(async () => { finish("old-comment"); });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(getIssueContentVersion).toHaveBeenCalledTimes(1);
  });

  it("clears the request receipt after reassignment or a document revision and routes only to an agent", async () => {
    seed({ ...approved, unconfirmed_change: true });
    const view = renderWithI18n(overview({ ...issue, assignee_type: "member" }));
    expect(screen.getByText("Assign an agent to prepare the review.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit for review" })).not.toBeInTheDocument();
    view.rerender(overview());
    fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Request posted");
    expect(post.mock.calls[0]?.[0]).toContain("requirement-change-review");
    const reassigned = { ...issue, assignee_id: "agent-2" };
    view.rerender(overview(reassigned));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Request posted");
    expect(post.mock.calls[1]?.[0]).toContain("mention://agent/agent-2");
    view.rerender(overview({ ...reassigned, description_revision: 2 }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("withdraws an outdated action on read failure and recovers on explicit refresh", async () => {
    seed({ ...approved, delivery_ready: true });
    renderWithI18n(overview(issue, 1, true));
    expect(screen.getByRole("button", { name: "Request acceptance" })).toBeEnabled();
    getRequirement.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await client.invalidateQueries({ queryKey: issueKeys.requirement("ws-1", issue.id) }); });
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    expect(screen.queryByRole("button", { name: "Request acceptance" })).not.toBeInTheDocument();
    getRequirement.mockResolvedValue({ ...approved, delivery_ready: false });
    fireEvent.click(refresh);
    expect(await screen.findByText("Delivery pending")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("refreshes an expired card once, even if the server clock still considers it active", async () => {
    vi.useFakeTimers();
    seed({
      ...draft,
      active_review: {
        id: "card-1", key: "requirement-confirm", recipient_id: "reviewer", revision: 4,
        expires_at: new Date(Date.now() + 2_000).toISOString(),
      },
    });
    renderWithI18n(overview());
    await act(async () => vi.advanceTimersByTimeAsync(2_100));
    expect(getRequirement).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "View review" })).toBeEnabled();
    expect(post).not.toHaveBeenCalled();
  });

  it("refreshes when a direct child reopens and keeps a fallback for deeper delivery changes", async () => {
    vi.useFakeTimers();
    seed({ ...approved, delivery_ready: true, accepted_revision: 3 });
    const view = renderWithI18n(overview(issue, 1, true));
    getRequirement.mockResolvedValue({ ...approved, delivery_ready: false });
    view.rerender(overview(issue, null));
    view.rerender(overview(issue, 1, false));
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(getRequirement).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Delivery pending")).toBeInTheDocument();
    getRequirement.mockResolvedValue({ ...approved, delivery_ready: true });
    await act(async () => vi.advanceTimersByTimeAsync(30_100));
    expect(getRequirement).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Request acceptance" })).toBeInTheDocument();
  });

  it("reuses a fresh draft, ignores unrelated events, and batches matching review notifications", async () => {
    vi.useFakeTimers();
    seed(draft);
    renderWithI18n(overview());
    act(() => { realtime.changed({ issue_id: "other" }); });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(getRequirement).not.toHaveBeenCalled();
    act(() => {
      for (let index = 0; index < 20; index++) realtime.changed({ issue_id: issue.id });
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(getRequirement).toHaveBeenCalledTimes(1);
  });

  it("still refreshes disconnected views, including drafts without children", async () => {
    vi.useFakeTimers();
    realtime.status = "reconnecting";
    seed(draft);
    renderWithI18n(overview());
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(getRequirement).toHaveBeenCalledTimes(1);
  });
});
