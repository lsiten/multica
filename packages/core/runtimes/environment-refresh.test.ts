// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import type { EnvironmentOperationStatus } from "../types/environment-operations";
import { EnvironmentRefresh, pendingEnvironmentTerminals } from "./environment-refresh";

const row = (status: EnvironmentOperationStatus["status"]): EnvironmentOperationStatus => ({
  workspaceId: "w", runtimeId: "host", daemonId: "daemon", profile: "test", id: status,
  status, action: "cleanup", automatic: true, completed: 0, total: 1, results: [],
  startedAt: "2026-01-01", updatedAt: "2026-01-01", error: "",
});

it("deduplicates matching terminal history and detail without accepting unknown or foreign rows", () => {
  const seen = new Set<string>();
  const pending = (...rows: EnvironmentOperationStatus[]) => pendingEnvironmentTerminals(rows, "w", "host", seen);
  expect(pending(row("running"), row("cancelling"), row("unknown"),
    { ...row("completed"), workspaceId: "other" }, { ...row("completed"), runtimeId: "other" })).toEqual([]);
  for (const status of ["failed", "cancelled", "interrupted", "completed"] as const) {
    const terminal = row(status);
    expect(pending(terminal, terminal)).toEqual([terminal]);
    seen.add(terminal.id);
    expect(pending(terminal)).toEqual([]);
  }
});

it("replaces an in-flight first read and retries failed resource refreshes before acknowledging a job", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const prefix = ["environment", "w", "host"];
  const tracker = new EnvironmentRefresh("w", "host");
  const done = row("completed");
  const detail = [...prefix, "operation", done.id];
  client.setQueryData(detail, { ...done, status: "running" });
  const keys = ["inventory", "archives"].map((name) => [...prefix, name]);
  let complete!: (value: string[]) => void;
  const obsolete = new Promise<string[]>((resolve) => { complete = resolve; });
  const reads = keys.map(() => vi.fn<() => Promise<string[]>>()
    .mockReturnValueOnce(obsolete).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]));
  const unsubscribe = keys.map((queryKey, index) =>
    new QueryObserver(client, { queryKey, queryFn: reads[index] }).subscribe(() => {}));
  try {
    const attempt = tracker.observe(client, prefix, [done]);
    expect(tracker.observe(client, prefix, [done])).toBeUndefined();
    expect(await attempt).toBe(false);
    expect(tracker.has(done.id)).toBe(false);
    expect(await tracker.observe(client, prefix, [done])).toBe(true);
    expect(tracker.has(done.id)).toBe(true);
    expect(tracker.observe(client, prefix, [done])).toBeUndefined();
    complete(["obsolete"]);
    await obsolete;
    expect(client.getQueryData(detail)).toEqual(done);
    for (const key of keys) expect(client.getQueryData(key)).toEqual([]);
    for (const query of reads) expect(query).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe.forEach((off) => off());
    client.clear();
  }
});
