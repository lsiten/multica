// All Electron fixtures run without access to real workspace storage.
const root = "/fixture/workspaces";
const task = (label, reason) => ({
  workspace_id: "ws",
  workspace_short: "ws",
  task_short: label,
  display_label: label,
  path: `${root}/ws/${label}`,
  kind: "issue",
  age_seconds: 86400,
  parent_status: "done",
  size_bytes: 4096,
  physical_bytes: 4096,
  reclaimable_bytes: 4096,
  artifact_size_bytes: 0,
  artifact_reclaimable_bytes: 0,
  safe_to_delete: !reason,
  git_state: reason ? "unknown" : "merged",
  protection_reason: reason,
});
const idle = task("Finished draft");
const tasks = [
  idle,
  task("Delivery in progress", "pending_delivery"),
  task("Unverified checkout", "git_state_unknown"),
];

exports.get = () => ({
  ok: true,
  source: "daemon",
  report: {
    workspaces_root: root,
    generated_at: new Date().toISOString(),
    tasks,
    workspaces: [],
    total_task_count: tasks.length,
    total_workspace_count: 1,
    total_size_bytes: 4096 * tasks.length,
    total_physical_bytes: 4096 * tasks.length,
    total_reclaimable_bytes: 4096 * tasks.length,
    total_artifact_size_bytes: 0,
    total_artifact_reclaimable_bytes: 0,
    total_artifact_ratio: 0,
    repo_cache_size_bytes: 0,
    repo_cache_physical_bytes: 0,
    repo_cache_count: 0,
    safe_reclaimable_bytes: tasks.includes(idle) ? 4096 : 0,
  },
});

exports.reveal = (_event, path) => {
  if (!tasks.some((item) => item.path === path)) throw new Error("Unexpected workspace path");
  return { ok: true };
};

exports.clean = (_event, request) => {
  if (request.mode !== "delete" || request.force !== false || request.dry_run ||
    request.target_paths?.length !== 1 || request.target_paths[0] !== idle.path || tasks[0] !== idle) {
    throw new Error("Unexpected storage mutation");
  }
  tasks.shift();
  return {
    ok: true,
    result: {
      mode: "delete",
      dry_run: false,
      total_items: 1,
      total_bytes_reclaimed: 4096,
      skipped: 0,
      items: [{ action: "delete", path: idle.path, removed: true, bytes_reclaimed: 4096 }],
    },
  };
};
