// @vitest-environment node
import { describe, expect, it } from "vitest";
import { managedWorktreeSchema } from "@multica/core/types/managed-worktree";
import { archiveSummarySchema } from "@multica/core/types/worktree-archives";
import {
  environmentRequest,
  restoreRequest,
  type PreviewRow,
} from "./environment-plan";

const environmentId = "a".repeat(64);
const revision = "b".repeat(64);
const selected = new Set([environmentId]);
const row = managedWorktreeSchema.parse({
  workspace_id: "workspace",
  runtime_id: "runtime",
  environment_id: environmentId,
  task_id: "task",
  task_short: "Test",
  path: "/work/fixture",
  kind: "worktree",
  size_bytes: 125,
  active: false,
  protection_reason: "",
});
const preview = {
  workspaceId: "workspace",
  runtimeId: "runtime",
  taskId: "task",
  environmentId,
  revision,
  reason: "",
  candidates: [{ path: "cache", sizeBytes: 50 }],
  sizeBytes: 50,
  removedBytes: 0,
  removedCount: 0,
};
const request = (rows: PreviewRow[]) =>
  environmentRequest("workspace", "runtime", "clean_cache", [row], rows, selected);

describe("native environment previews", () => {
  it("sends only the confirmed environment identity and immutable revision", () => {
    const result = request([preview]);
    expect(result).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
      action: "clean_cache",
      selections: [{ environment_id: environmentId, revision }],
    });
    expect(request([preview]).id).not.toBe(result.id);
  });

  it("refuses missing, stale, protected, foreign and duplicated selections", () => {
    for (const patch of [
      { workspaceId: "other" },
      { runtimeId: "other" },
      { environmentId: "c".repeat(64) },
      { revision: "changed" },
      { reason: "active" },
      { candidates: [] },
    ]) {
      expect(() => request([{ ...preview, ...patch }])).toThrow("Preview changed");
    }
    expect(() => request([])).toThrow("Preview changed");
    expect(() => request([preview, preview])).toThrow("Preview changed");
    expect(() => environmentRequest("workspace", "runtime", "cleanup", [row], [preview], selected)).toThrow(
      "Preview changed",
    );
    expect(() => environmentRequest("workspace", "runtime", "archive", [row], [preview], selected)).toThrow(
      "Preview changed",
    );
    expect(() =>
      environmentRequest(
        "workspace",
        "runtime",
        "clean_cache",
        [{ ...row, runtimeId: "previous" }],
        [preview],
        selected,
      ),
    ).toThrow();
  });

  it("restores only an unblocked archive from this runtime and workspace", () => {
    const archive = archiveSummarySchema.parse({
      archive_id: environmentId,
      workspace_id: "workspace",
      runtime_id: "runtime",
      task_id: "task",
      task_name: "Test",
      agent_id: "a",
      agent_name: "A",
      project_id: "p",
      project_name: "P",
      squad_id: "",
      squad_name: "",
      kind: "worktree",
      original_path: "/work/fixture",
      created_at: "2026-12-01T00:00:00Z",
      archive_bytes: 10,
      logical_bytes: 12,
      restore_reason: "",
    });
    expect(restoreRequest("workspace", "runtime", archive)).toMatchObject({
      action: "restore",
      archive_id: environmentId,
      selections: [],
    });
    for (const change of [
      { workspaceId: "another" },
      { runtimeId: "elsewhere" },
      { runtimeId: "" },
      { restoreReason: "in_use" },
    ]) {
      expect(() => restoreRequest("workspace", "runtime", { ...archive, ...change })).toThrow(
        "Archive unavailable",
      );
    }
  });
});
