import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { RESOURCES } from "@multica/views/locales";
import { WorktreeManager } from "./worktree-manager";
import type { ManagedWorktree } from "../../../shared/daemon-types";
import { api } from "@multica/core/api";
import { pagedReviewRequestSchema } from "@multica/core/types/local-review-pages";
import { reviewFileFixture, reviewManifestFixture } from "../../../../../../packages/views/test/local-review-pages";
import { toWorktreeLifecycle, worktreeLifecycleSchema } from "@multica/core/types/worktree-lifecycle";
import { parseManagedWorktrees } from "@multica/core/types/managed-worktree";

vi.mock("@multica/core/api", () => ({ api: { listAgents: vi.fn(), listRuntimes: vi.fn() } }));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: "user" } }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const listWorktrees = vi.fn();
const cleanupWorktrees = vi.fn();
const readLocalReviewPage = vi.fn();
const row = (agentId: string, path: string): ManagedWorktree => ({
  ...toWorktreeLifecycle(worktreeLifecycleSchema.parse({ run_status: "completed", next_action: "cleanup" })),
  agentId, agentName: "Same name", path, workspaceId: "ws", taskName: path,
  taskId: "task-id", repositories: [],
  consumerTaskIds: [], codeEnvironmentId: "", physicalWorktreeIds: [], retentionReason: "unavailable", retainedTaskId: "",
  kind: "issue", sizeBytes: 123, active: false, protectionReason: "",
});

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
      <I18nProvider locale="zh-Hans" resources={RESOURCES}>
        <WorktreeManager status={{ state: "running", profile: "test", daemonId: "daemon" }} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listAgents).mockResolvedValue([]);
  vi.mocked(api.listRuntimes).mockResolvedValue([]);
  Object.defineProperty(window, "daemonAPI", { configurable: true, value: { listWorktrees, cleanupWorktrees, readLocalReviewPage, readLocalReviewBranches: async () => ({ branches: ["main"] }) } });
});

describe("worktree management", () => {
  it("opens the read-only Git dialog for the selected repository without cleaning it", async () => {
    listWorktrees.mockResolvedValue([{ ...row("agent-id", "/task-root"), runtimeId: "runtime", repositories: ["/repo/worktree"], repositoryDetails: [{ path: "/repo/worktree", target: "main", reviewState: "open", nextAction: "review", reason: "review" }] }]);
    readLocalReviewPage.mockImplementation(async (raw: unknown) => {
      const input = pagedReviewRequestSchema.parse(raw);
      if (input.action === "branches") return { branches: ["main"] };
      if (input.action === "index") return { kind: "index", version_id: "a".repeat(64), unstaged_version_id: "b".repeat(64), status: { index_id: "c".repeat(64), branch: "feature", head: "1".repeat(40), files: [{ path: "entry.ts", index_code: " ", working_code: "M", staged: false, unstaged: true, untracked: false, conflicted: false, unsupported: false }] } };
      if (input.action === "repositories") return { repositories: [input.path] };
      if (input.action === "lease") return { version_id: input.version_id, expires_at: "2100-01-01T00:00:00Z" };
      if (input.action === "file") return reviewFileFixture(input, "+manager-change");
      return reviewManifestFixture(input);
    });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /查看 Git 变更/ }));
    const file = await screen.findByRole("button", { name: "entry.ts" });
    expect(readLocalReviewPage).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "file" }), expect.anything(),
    );
    fireEvent.click(file);
    expect(await screen.findByText("+manager-change")).toBeInTheDocument();
    expect(readLocalReviewPage).toHaveBeenCalledWith(expect.objectContaining({ task_id: "task-id", workspace_id: "ws", runtime_id: "runtime", path: "/repo/worktree" }), expect.any(String));
    expect(cleanupWorktrees).not.toHaveBeenCalled();
  }, 15_000);
  it("groups local worktrees by business agent even when agents share a runtime", async () => {
    listWorktrees.mockResolvedValue([
      { ...row("agent-id", "/first"), agentName: "" },
      { ...row("second-agent", "/third"), agentName: "" },
      { ...row("agent-id", "/second"), agentName: "", workspaceId: "other" },
    ]);
    vi.mocked(api.listAgents).mockImplementation(async (params) => [
      { id: "agent-id", runtime_id: "runtime", workspace_id: params?.workspace_id, name: params?.workspace_id === "ws" ? "开发智能体" : "测试智能体" },
      { id: "second-agent", runtime_id: "runtime", workspace_id: params?.workspace_id, name: "另一个业务智能体" },
      { id: "no-local-worktree", runtime_id: "runtime", workspace_id: params?.workspace_id, name: "没有本地目录的智能体" },
    ] as Awaited<ReturnType<typeof api.listAgents>>);
    vi.mocked(api.listRuntimes).mockImplementation(async (params) => [
      { id: "runtime", name: "codex", custom_name: "本机 Codex", daemon_id: params?.workspace_id === "ws" ? "daemon" : "other-device" },
    ] as Awaited<ReturnType<typeof api.listRuntimes>>);
    mount();
    expect(await screen.findByText("开发智能体 · 1")).toBeInTheDocument();
    expect(await screen.findByText("另一个业务智能体 · 1")).toBeInTheDocument();
    expect(await screen.findByText("测试智能体 · 1")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "清理此智能体" })).toHaveLength(3);
    expect(screen.queryByText("本机 Codex · 2")).not.toBeInTheDocument();
    expect(screen.queryByText(/没有本地目录的智能体/)).not.toBeInTheDocument();
    expect(api.listAgents).toHaveBeenCalledWith({ workspace_id: "ws", include_archived: true });
    expect(api.listAgents).toHaveBeenCalledWith({ workspace_id: "other", include_archived: true });
  });

  it("groups by agent identity, previews exact paths, and waits for cleanup", async () => {
    const first = row("a", "/first");
    const second = row("b", "/second");
    listWorktrees.mockResolvedValue([first, second, { ...row("a", "/busy"), active: true }]);
    let resolveCleanup: (result: { removedPaths: string[]; retained: Record<string, string> }) => void = () => {};
    cleanupWorktrees.mockImplementation(() => new Promise((resolve) => { resolveCleanup = resolve; }));
    mount();
    const buttons = await screen.findAllByRole("button", { name: "清理此智能体" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("/first")).toBeInTheDocument();
    expect(within(dialog).queryByText("/busy")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("/second")).not.toBeInTheDocument();
    expect(cleanupWorktrees).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "清理" }));
    await waitFor(() => expect(cleanupWorktrees).toHaveBeenCalledWith(["/first"], false));
    expect(within(dialog).getByRole("button", { name: "取消" })).toBeDisabled();
    listWorktrees.mockResolvedValue([second]);
    await act(async () => resolveCleanup({ removedPaths: ["/first"], retained: {} }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps cleanup available while the inventory refreshes in the background", async () => {
    listWorktrees.mockResolvedValueOnce([row("a", "/clean")]);
    mount();
    await screen.findAllByTitle("/clean");
    const cleanupButton = screen.getByRole("button", { name: "清理可回收项" });
    expect(cleanupButton).toBeEnabled();

    listWorktrees.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(listWorktrees).toHaveBeenCalledTimes(2));

    expect(cleanupButton).toBeEnabled();
  });

  it("requires an explicit discard choice and shows inventory failures", async () => {
    listWorktrees.mockResolvedValue([{ ...row("a", "/dirty"), nextAction: "retained", protectionReason: "dirty" }]);
    cleanupWorktrees.mockResolvedValue({ removedPaths: ["/dirty"], retained: {} });
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "放弃工作副本" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "清理可回收项" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "放弃工作副本" }));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "清理" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(within(dialog).getByRole("button", { name: "清理" }));
    await waitFor(() => expect(cleanupWorktrees).toHaveBeenCalledWith(["/dirty"], true));
    listWorktrees.mockRejectedValue(new Error("Daemon unavailable"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("加载 worktree 失败");
  });
  it("keeps old daemon rows protected when no lifecycle decision is available", async () => {
    listWorktrees.mockResolvedValue(parseManagedWorktrees([{ workspace_id: "ws", task_short: "legacy", path: "/legacy", kind: "task", size_bytes: 0, active: false, protection_reason: "" }]));
    mount();
    await screen.findByText("/legacy");
    expect(screen.getByRole("button", { name: "清理可回收项" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清理" })).toBeDisabled();
    expect(cleanupWorktrees).not.toHaveBeenCalled();
  });
  it("shows issue state and lifecycle evidence with stale work first", async () => {
    listWorktrees.mockResolvedValue([
      { ...row("a", "/recent"), nextAction: "review", lastActivityAt: "2026-09-27T00:00:00Z" },
      { ...row("a", "/stale"), nextAction: "review", issueId: "issue-review", issueStatus: "in_review", stale: true, completedAt: "2026-09-01T00:00:00Z", lastActivityAt: "2026-09-02T00:00:00Z" },
    ]);
    mount();
    expect(await screen.findByText("任务 issue-review · 审核中")).toHaveAttribute("title", "in_review");
    expect(screen.getByText("长期未处理")).toBeInTheDocument();
    expect(document.querySelector('time[datetime="2026-09-01T00:00:00Z"]')).toBeInTheDocument();
    const paths = screen.getAllByTitle(/^\/(recent|stale)$/).filter((element) => element.classList.contains("font-mono"));
    expect(paths.map((element) => element.textContent)).toEqual(["/stale", "/recent"]);
  });
  it("keeps each retained path and recovery reason visible after cleanup", async () => {
    listWorktrees.mockResolvedValue([row("a", "/retained")]);
    cleanupWorktrees.mockResolvedValue({ removedPaths: [], retained: { "/retained": "dirty" } });
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "清理可回收项" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "清理可回收项" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "清理" }));
    const result = await screen.findByRole("status");
    expect(result).toHaveTextContent("/retained");
    expect(result).toHaveTextContent("未提交修改");
    await waitFor(() => expect(listWorktrees).toHaveBeenCalledTimes(2));
  });
});
