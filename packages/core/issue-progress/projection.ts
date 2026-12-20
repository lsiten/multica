import type {
  IssueProgressView,
  ProgressAction,
  ProgressEntry,
  ProgressFilter,
} from "../types/issue-progress";

export const progressFilters: ProgressFilter[] = [
  "all",
  "blocked",
  "review",
  "follow_up",
  "ready",
  "awaiting_agent",
  "other_member",
  "prerequisites",
  "requirements",
];

export function progressGroups(pages: readonly IssueProgressView[]) {
  const unique = new Map<string, ProgressEntry>();
  const first = pages[0];
  for (const page of pages) {
    if (
      !first ||
      page.workspace_id !== first.workspace_id ||
      page.scope.type !== first.scope.type ||
      page.scope.id !== first.scope.id ||
      page.version !== first.version
    )
      continue;
    for (const entry of page.items) unique.set(entry.issue.id, entry);
  }
  const groups = new Map<string, ProgressEntry[]>();
  for (const entry of unique.values()) {
    const key = entry.group?.id ?? entry.issue.id;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return { entries: [...unique.values()], groups: [...groups.values()] };
}

export function progressActionScope(entry: ProgressEntry, action: ProgressAction) {
  return JSON.stringify([
    entry.issue.id,
    entry.revision,
    entry.run?.id,
    entry.next_step?.missing,
    action.kind,
    action.actor_type,
    action.actor_id,
    action.target_issue_id,
    action.request_id,
  ]);
}

export function progressActionCurrent(entry: ProgressEntry, scope: string) {
  return (
    !!entry.revision &&
    !!entry.actions?.some((action) => action.enabled && progressActionScope(entry, action) === scope)
  );
}
