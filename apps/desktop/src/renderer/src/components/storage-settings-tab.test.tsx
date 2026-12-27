import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { StorageSettingsTab } from "./storage-settings-tab";
import type { StorageReport } from "../../../shared/daemon-types";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("@multica/views/i18n", () => ({
  useT: () => ({
    t: (selector: (s: Record<string, unknown>) => unknown, vars?: Record<string, unknown>) => {
      const proxy = (prefix = ""): unknown =>
        new Proxy(() => prefix, {
          get: (_target, prop) => {
            if (prop === Symbol.toPrimitive || prop === "toString" || prop === "valueOf") {
              return () => prefix;
            }
            return proxy(prefix ? `${prefix}.${String(prop)}` : String(prop));
          },
        });
      const key = String(selector(proxy() as Record<string, unknown>));
      return vars ? `${key}:${JSON.stringify(vars)}` : key;
    },
  }),
}));

const sampleReport: StorageReport = {
  workspaces_root: "/Users/dev/multica_workspaces",
  generated_at: "2026-12-09T12:00:00Z",
  tasks: [
    {
      workspace_id: "ws-1",
      workspace_short: "multica-ai",
      task_short: "mul-10884-11111111",
      display_label: "MUL-10884",
      path: "/Users/dev/multica_workspaces/ws-1/mul-10884-11111111",
      kind: "issue",
      parent_status: "in_progress",
      age_seconds: 120,
      size_bytes: 5 * 1024 ** 3,
      artifact_size_bytes: 4 * 1024 ** 3,
      physical_bytes: 5 * 1024 ** 3,
      reclaimable_bytes: 4 * 1024 ** 3,
      artifact_reclaimable_bytes: 3 * 1024 ** 3,
      git_state: "running",
      is_active: true,
      safe_to_delete: false,
    },
    {
      workspace_id: "ws-1",
      workspace_short: "multica-ai",
      task_short: "mul-10841-22222222",
      display_label: "MUL-10841",
      path: "/Users/dev/multica_workspaces/ws-1/mul-10841-22222222",
      kind: "issue",
      parent_status: "done",
      age_seconds: 3 * 86400,
      size_bytes: 7 * 1024 ** 3,
      artifact_size_bytes: 5 * 1024 ** 3,
      physical_bytes: 4 * 1024 ** 3,
      reclaimable_bytes: 4 * 1024 ** 3,
      artifact_reclaimable_bytes: 3 * 1024 ** 3,
      dedup_saved_bytes: 3 * 1024 ** 3,
      has_pnpm_virtual_store: true,
      git_state: "merged",
      is_active: false,
      safe_to_delete: true,
    },
    {
      workspace_id: "ws-1",
      workspace_short: "multica-ai",
      task_short: "chat-33333333",
      display_label: "chat-33333333",
      path: "/Users/dev/multica_workspaces/ws-1/chat-33333333",
      kind: "chat",
      parent_status: "",
      age_seconds: 2 * 86400,
      size_bytes: 3 * 1024 ** 3,
      artifact_size_bytes: 2 * 1024 ** 3,
      physical_bytes: 3 * 1024 ** 3,
      reclaimable_bytes: 3 * 1024 ** 3,
      artifact_reclaimable_bytes: 2 * 1024 ** 3,
      git_state: "dirty",
      is_active: false,
      protection_reason: "uncommitted_changes",
      safe_to_delete: false,
    },
  ],
  workspaces: [],
  repo_caches: [
    {
      workspace_id: "ws-1",
      name: "legacy-demo",
      path: "/Users/dev/multica_workspaces/.repos/ws-1/legacy-demo.git",
      size_bytes: 1024 ** 3,
      physical_bytes: 1024 ** 3,
      worktree_count: 0,
      safe_to_remove: true,
    },
  ],
  total_task_count: 3,
  total_workspace_count: 1,
  total_size_bytes: 15 * 1024 ** 3,
  total_artifact_size_bytes: 11 * 1024 ** 3,
  total_physical_bytes: 12 * 1024 ** 3,
  total_reclaimable_bytes: 11 * 1024 ** 3,
  total_artifact_reclaimable_bytes: 8 * 1024 ** 3,
  total_artifact_ratio: 0.73,
  repo_cache_size_bytes: 1024 ** 3,
  repo_cache_physical_bytes: 1024 ** 3,
  repo_cache_count: 1,
  max_bytes: 50 * 1024 ** 3,
  safe_reclaimable_bytes: 5 * 1024 ** 3,
};

describe("StorageSettingsTab", () => {
  const getStorage = vi.fn();
  const cleanStorage = vi.fn();
  const revealStoragePath = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getStorage.mockResolvedValue({ ok: true, report: sampleReport, source: "daemon" });
    cleanStorage.mockResolvedValue({
      ok: true,
      result: {
        mode: "safe_gc",
        dry_run: true,
        items: [
          {
            path: "/Users/dev/multica_workspaces/ws-1/mul-10841-22222222",
            action: "clean",
            bytes_reclaimed: 4 * 1024 ** 3,
            removed: false,
          },
        ],
        total_items: 1,
        total_bytes_reclaimed: 4 * 1024 ** 3,
        skipped: 0,
      },
    });
    revealStoragePath.mockResolvedValue({ ok: true });

    (window as unknown as { daemonAPI: unknown }).daemonAPI = {
      getStorage,
      cleanStorage,
      revealStoragePath,
    };
  });

  it("renders simplified workspaces without exposing internal bare repo caches and filters to cleanable items", async () => {
    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10884")).toBeTruthy());
    expect(screen.getByText("MUL-10841")).toBeTruthy();
    expect(screen.getByText("chat-33333333")).toBeTruthy();
    // Internal `.repos` bare cache rows are intentionally hidden from end users.
    expect(screen.queryByText("legacy-demo")).toBeNull();

    const cleanableTab = screen.getByRole("tab", { name: /desktop\.storage\.filter_cleanable/ });
    fireEvent.click(cleanableTab);
    expect(screen.getByText("MUL-10841")).toBeTruthy();
    expect(screen.queryByText("MUL-10884")).toBeNull();
    expect(screen.queryByText("chat-33333333")).toBeNull();
  });

  it("checks reclaimable space via dry-run and shows a concise confirmation without raw internal paths", async () => {
    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10841")).toBeTruthy());

    const cleanBtn = screen.getByRole("button", { name: /desktop\.storage\.clean_space/ });
    fireEvent.click(cleanBtn);

    await waitFor(() =>
      expect(cleanStorage).toHaveBeenCalledWith({ mode: "safe_gc", dry_run: true }),
    );
    expect(await screen.findByText("desktop.storage.cleanup_title")).toBeTruthy();
    expect(screen.queryByText(/ws-1\/mul-10841/)).toBeNull();
  });

  it.each(["dirty", "unpushed"] as const)("requires explicit confirmation for %s work", async (state) => {
    const task = {
      ...sampleReport.tasks[2]!,
      git_state: state,
      protection_reason: state === "dirty" ? "uncommitted_changes" : "unpushed_commits",
    };
    getStorage.mockResolvedValue({ ok: true, report: { ...sampleReport, tasks: [task] }, source: "daemon" });
    render(<StorageSettingsTab />);

    fireEvent.click(await screen.findByRole("button", { name: "desktop.storage.action_delete" }));
    expect(await screen.findByText("desktop.storage.delete_dirty_warning")).toBeTruthy();
    expect(cleanStorage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "desktop.storage.confirm_force_delete" }));
    expect(cleanStorage).toHaveBeenCalledWith({ mode: "delete", target_paths: [task.path], force: true });
  });

  it.each([
    ["pending_delivery", "status_pending_delivery"],
    ["pending_finish", "status_pending_finish"],
    ["unowned_directory", "status_unverified"],
    ["shared_state_unavailable", "status_unverified"],
    ["git_state_unknown", "status_unverified"],
    ["future_protection", "status_unverified"],
  ])("keeps %s folders inspectable and out of cleanup", async (reason, label) => {
    // A protection reason must win even if an older report also says safe.
    const task = { ...sampleReport.tasks[1]!, protection_reason: reason };
    getStorage.mockResolvedValue({ ok: true, report: { ...sampleReport, tasks: [task] }, source: "daemon" });
    render(<StorageSettingsTab />);

    expect(await screen.findByText("desktop.storage." + label)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "desktop.storage.action_delete" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "desktop.storage.action_reveal" }));
    expect(revealStoragePath).toHaveBeenCalledWith(task.path);
    fireEvent.click(screen.getByRole("tab", { name: /desktop\.storage\.filter_cleanable/ }));
    expect(screen.queryByText("MUL-10841")).toBeNull();
    expect(cleanStorage).not.toHaveBeenCalled();
  });

  it("waits for the full scan and refuses incomplete Git states even without a reason", async () => {
    const summary = { ...sampleReport, tasks: [sampleReport.tasks[1]!] };
    let finish!: () => void;
    getStorage
      .mockResolvedValueOnce({ ok: true, report: summary, source: "daemon" })
      .mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({
          ok: true,
          source: "daemon",
          report: {
            ...sampleReport,
            tasks: [
              { ...sampleReport.tasks[1]!, git_state: "unknown" },
              { ...sampleReport.tasks[2]!, git_state: undefined, protection_reason: undefined },
            ],
          },
        });
      }));
    render(<StorageSettingsTab />);
    expect(await screen.findByText("desktop.storage.status_checking")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "desktop.storage.action_delete" })).toBeNull();
    expect(screen.getByRole("button", { name: /desktop\.storage\.clean_space/ })).toBeDisabled();
    finish();
    expect(await screen.findAllByText("desktop.storage.status_unverified")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "desktop.storage.action_delete" })).toBeNull();
    expect(cleanStorage).not.toHaveBeenCalled();
  });

  it("shows error toast instead of success toast when deletion fails with zero items cleaned", async () => {
    cleanStorage.mockResolvedValueOnce({
      ok: true,
      result: {
        mode: "delete",
        dry_run: false,
        items: [],
        total_items: 0,
        total_bytes_reclaimed: 0,
        skipped: 1,
        errors: ["task became active before deletion"],
      },
    });

    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10841")).toBeTruthy());

    const deleteButtons = screen.getAllByRole("button", { name: "desktop.storage.action_delete" });
    fireEvent.click(deleteButtons[0]!);
    const confirmBtn = await screen.findByRole("button", { name: "desktop.storage.confirm_delete" });
    fireEvent.click(confirmBtn);

    expect(cleanStorage).toHaveBeenCalledWith({
      mode: "delete",
      target_paths: [sampleReport.tasks[1]!.path],
      force: false,
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows warning toast when safe cleanup partially succeeds with errors", async () => {
    cleanStorage
      .mockResolvedValueOnce({
        ok: true,
        result: {
          mode: "safe_gc",
          dry_run: true,
          items: [],
          total_items: 2,
          total_bytes_reclaimed: 4 * 1024 ** 3,
          skipped: 0,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: {
          mode: "safe_gc",
          dry_run: false,
          items: [],
          total_items: 1,
          total_bytes_reclaimed: 2 * 1024 ** 3,
          skipped: 1,
          errors: ["active task protected"],
        },
      });

    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10841")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /desktop\.storage\.clean_space/ }));
    const confirmBtn = await screen.findByRole("button", {
      name: "desktop.storage.confirm_cleanup",
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("localizes the expected load failure and keeps raw detail for unexpected ones", async () => {
    getStorage.mockResolvedValue({
      ok: false,
      code: "daemon_unavailable",
      error: "Local daemon is not running and CLI is unavailable.",
    });
    const { unmount } = render(<StorageSettingsTab />);
    expect(await screen.findByText("desktop.storage.error_daemon_unavailable")).toBeTruthy();
    expect(screen.queryByText(/CLI is unavailable/)).toBeNull();
    unmount();

    getStorage.mockResolvedValue({ ok: false, error: "HTTP 500" });
    render(<StorageSettingsTab />);
    expect(await screen.findByText("HTTP 500")).toBeTruthy();
  });

  it("localizes cleanup and reveal errors reported by the main process", async () => {
    cleanStorage.mockResolvedValueOnce({
      ok: false,
      code: "daemon_stopped",
      error: "Start the local daemon to clean workspace directories.",
    });
    revealStoragePath.mockResolvedValueOnce({
      ok: false,
      code: "reveal_rejected",
      error: "Path is outside managed workspaces root",
    });

    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10841")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /desktop\.storage\.clean_space/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'desktop.storage.toast_clean_failed:{"error":"desktop.storage.offline_notice"}',
      ),
    );

    fireEvent.click(screen.getAllByRole("button", { name: "desktop.storage.action_reveal" })[0]!);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("desktop.storage.error_reveal_failed"),
    );
  });

  it("avoids duplicate CLI scan when daemon is offline on initial progressive load", async () => {
    getStorage.mockResolvedValue({ ok: true, report: sampleReport, source: "cli" });

    render(<StorageSettingsTab />);
    await waitFor(() => expect(screen.getByText("MUL-10841")).toBeTruthy());

    expect(getStorage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "desktop.storage.action_delete" })).toBeNull();
    expect(screen.getByRole("button", { name: /desktop\.storage\.clean_space/ })).toBeDisabled();
  });
});
