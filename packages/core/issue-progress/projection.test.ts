// @vitest-environment node
import { describe, expect, it } from "vitest";
import { IssueProgressViewSchema } from "../api/issue-progress";
import { progressActionCurrent, progressActionScope, progressGroups } from "./projection";

const ref = (id: string) => ({ id, identifier: id, title: id, status: "todo" });
function page(id: string) {
  return IssueProgressViewSchema.parse({
    workspace_id: "ws",
    scope: { type: "project", id: "project" },
    version: "v1",
    as_of: "now",
    summary: {
      total: 1,
      done: 0,
      closed: 0,
      open: 1,
      open_leaf: 1,
      open_parent: 0,
      attention: 1,
      pending_decisions: 0,
    },
    filtered_total: 1,
    items: [
      {
        issue: ref(id),
        group: ref("root"),
        revision: 9,
        run: { id: "run", status: "completed", since: "now" },
        actions: [{ kind: "continue", actor_type: "member", actor_id: "a", enabled: true }],
      },
    ],
  });
}

describe("work progress pages", () => {
  it("groups only matching snapshots of the same workspace and scope, without duplicate issues", () => {
    const view = progressGroups([
      page("a"),
      page("a"),
      page("b"),
      { ...page("wrong"), workspace_id: "different" },
      { ...page("moved"), scope: { type: "issue", id: "project" } },
      { ...page("stale"), version: "v2" },
    ]);
    expect(view.entries.map((entry) => entry.issue.id)).toEqual(["a", "b"]);
    expect(view.groups).toHaveLength(1);
    expect(progressGroups([])).toEqual({ entries: [], groups: [] });
  });

  it("invalidates an action if work, actor, run or permission changes", () => {
    const entry = page("item").items[0]!;
    const action = entry.actions![0]!;
    const key = progressActionScope(entry, action);
    expect(progressActionCurrent(entry, key)).toBe(true);
    for (const change of [
      { revision: 10 },
      { run: null },
      { actions: [{ ...action, actor_id: "b" }] },
      { actions: [{ ...action, enabled: false }] },
      { actions: [{ ...action, request_id: "new" }] },
    ])
      expect(progressActionCurrent({ ...entry, ...change }, key)).toBe(false);
  });
});
