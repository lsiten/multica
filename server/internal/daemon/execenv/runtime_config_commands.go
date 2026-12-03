package execenv

import "strings"

// writeTaskCommands advertises the command examples relevant to the run.
// Capability and authorization are still enforced by the CLI and server.
func writeTaskCommands(b *strings.Builder, kind taskKind, ctx TaskContextForEnv) {
	b.WriteString("## Available Commands\n\n")
	switch kind {
	case kindIssue:
		writeIssueCommands(b, ctx)
	case kindQuickCreate:
		writeQuickCreateCommands(b)
	case kindChat:
		b.WriteString("- `multica issue list --output json` or `multica issue get <id> --output json` — inspect issues.\n")
		b.WriteString("- `multica workspace get --output json` — inspect the current workspace.\n")
		b.WriteString("For requested changes, use the relevant platform Skill reference and command help within your role and permissions.\n\n")
	case kindDocComment:
		b.WriteString("Read the named document with `multica doc get <id> --output json` and use the discussion command in the per-turn message. Refer to the document Skill reference for authorized edits.\n\n")
	case kindAutopilotRunOnly:
		b.WriteString("Use the relevant platform Skill reference and command help for the operations requested by this autopilot.\n\n")
	case kindHumanFollowup:
		b.WriteString("Use the relevant platform Skill reference and command help for the verified action in this follow-up.\n\n")
	case kindProjectSupervision:
		b.WriteString("This is a coordination-only run in a daemon-owned scratch directory. Delegate implementation through bounded supervision actions. Use `multica project supervision get <project-id> --output json` for backlog and checked version. Read task, issue, agent and squad evidence as needed. Use `multica project supervision apply <project-id> --body-file actions.json` for one bounded batch. If a member must act, use `multica human-request create` before reporting needs_human. Use `multica project supervision report <project-id> --body-file report.json` with the current task ID, then end; never poll or sleep. See command help and the platform projects reference for JSON contracts.\n\n")
	}
}

// Keep the core issue workflow at the call site. Less common operations live
// in the platform Skill references.
func writeIssueCommands(b *strings.Builder, ctx TaskContextForEnv) {
	b.WriteString("Prefer `--output json` for structured data. The default brief lists only the core agent loop and common issue create/update tasks; for everything else run `multica --help` or `multica <command> --help`.\n\n")
	b.WriteString("`--output json` writes JSON to stdout; confirmations and warnings go to stderr. Do not merge them (`2>&1`) into anything that parses the output — that makes a write that SUCCEEDED look like it failed and invites a duplicate retry.\n\n")
	b.WriteString("### Core\n")
	b.WriteString("- `multica issue get <id> --output json` — full issue.\n")
	b.WriteString("- `multica issue comment list <issue-id> [--roots-only] [--summary] [--thread <comment-id> [--tail N] | --recent N] [--since <RFC3339>] [--compact] --output json` — thread-aware comment reads. Read in two bounded steps: scan with `--roots-only --summary`, then expand one thread with `--thread <id> --tail N`. Careful with `--recent N`: it caps THREADS, not comments, and can return the whole history on a small issue. Resolved-thread folding, paging cursors, and full flag semantics: `--help`.\n")
	b.WriteString("- `multica issue create --title \"...\" [--description-file <path>] [--priority X] [--status X] [--assignee X | --assignee-id <uuid>] [--parent <issue-id>] [--stage N] [--project <project-id>] [--due-date <YYYY-MM-DD>] [--attachment <path>]` — create an issue. Put agent-authored long descriptions in `--description-file <path>` (heredoc stdin can swallow trailing flags, #4182); write that file inside your working directory, never `/tmp` or shared paths.\n")
	b.WriteString("- `multica issue update <id> [--title X] [--description-file <path> [--description-base-revision N]] [--priority X] [--status X] [--assignee X] [--parent <issue-id>] [--stage N] [--project <project-id>] [--due-date <YYYY-MM-DD>]` — update fields; pass `--parent \"\"` to clear parent.\n")
	b.WriteString("- `multica issue edit-description <id> --old <exact text> --new <text>` (`--old-file` / `--new-file` for multi-line text or anything with code or quotes) — change part of a description with this, so the rest, including what people are typing live, is kept; a whole new `--description-file` on `issue update` should carry `--description-base-revision <description_revision from issue get>`, so edits made since are merged in or the write is refused — never silently overwritten.\n")
	b.WriteString("- `multica issue assign <id> (--to X | --to-id <uuid> | --unassign)` — change ownership; assigning to an agent can start a run.\n")
	writeIssueStatusCommand(b, ctx)
	b.WriteString(duplicateOfCommandLine)
	b.WriteString("- `multica issue wakeup <create|list|get|update|disable|trigger|delete|runs|events>` — persist an event, condition or time wakeup on this issue, then finish the current run. When the platform can check the fact itself, use one `--until-*` condition so no run starts before it holds; check the rule's `last_error` for missing PR links or snapshots, which are retried automatically. Conditions, PR rules and actor filters: `multica issue wakeup create --help` and the multica-platform issues reference.\n")
	b.WriteString("- `multica issue children <id> [--output json]` — list a parent's sub-issues grouped by stage.\n")
	if ctx.DocsEnabled {
		b.WriteString("- `multica doc list|search|get|create|edit|update|move|history|restore|comment|folder` — workspace docs and folders (`doc folder list|create|update|move`); `doc search <query>` matches titles and content; people may be editing a doc live, so change part of it with `doc edit <id> --old <exact text> --new <text>` (`--old-file` / `--new-file` for multi-line text or anything with code or quotes); `doc update` rewrites the whole doc and needs `--base-revision` from `multica doc get`; `doc comment list <id>` shows the open review threads on a doc and `doc comment add <id> --parent <comment-id>` replies in one; `doc history` / `doc restore` read and roll back versions (details: `multica doc update --help`, `multica doc edit --help`).\n")
	}
	b.WriteString("- `multica issue comment add <issue-id> [--content \"...\" | --content-file <path> | --content-stdin] [--parent <comment-id>] [--attachment <path>]` — post a comment. Agent-authored bodies MUST use `--content-file` with a file inside your working directory; full flags: `multica issue comment add --help`.\n")
	if ctx.showsExecutionResources() {
		b.WriteString("- `multica repo checkout <url> [--ref <branch-or-sha>] [--fresh]` — repository checkout on a dedicated branch; re-running it keeps a checkout that has uncommitted or unpushed work, or is already on this task's branch, and only fetches; a clean, fully pushed checkout on another branch starts over on a new branch. `--fresh` discards uncommitted and untracked files for a new branch; commits stay on the old branch, so push any you still need first.\n\n")
		b.WriteString("Commits use the user's configured Git identity; keep it unless asked. For a requested override in a managed checkout use `git config --worktree user.name` / `user.email` — plain or `--local` config can leak into a shared cache; never change the global identity.\n\n")
		// refs/stash belongs to the shared repository cache, not to a worktree, so
		// every agent checkout of one repo pushes and pops the same list (MUL-8989:
		// a `git stash pop` applied another agent's edits).
		b.WriteString(sharedStashRule)
	}
	// Squad maintenance is squad-leader surface: an agent that leads no squad
	// has no squad to change roles in, so this shipped to every run as dead
	// weight (MUL-5442). IsSquadLeader is a PER-TASK role (the daemon derives
	// it from the claim's is_leader_task / squad_id), so gating brief content
	// on it does cost byte-stability across runs of one session whenever the
	// role flips. That is an owner-accepted tradeoff, not an open action item;
	// the decision is recorded in MUL-5811.
	if ctx.IsSquadLeader {
		b.WriteString("### Squad maintenance\n")
		b.WriteString("- `multica squad member set-role <squad-id> --member-id <id> --member-type <agent|member> --role <role> [--output json]` — change role in place (use this instead of remove+add).\n\n")
	}
}

func writeQuickCreateCommands(b *strings.Builder) {
	b.WriteString("Use `--output json` for the issue creation result. Consult `multica --help` for syntax only.\n\n")
	b.WriteString("`--output json` writes JSON to stdout; confirmations and warnings go to stderr. Do not merge them (`2>&1`) into anything that parses the output — that makes a write that SUCCEEDED look like it failed and invites a duplicate retry.\n\n")
	b.WriteString("### Core\n")
	b.WriteString("- `multica issue create --title \"...\" [--description \"...\" | --description-file <path> | --description-stdin] [--priority X] [--status X] [--assignee X | --assignee-id <uuid> | --assignee-picker] [--parent <issue-id>] [--stage N] [--project <project-id>] [--due-date <YYYY-MM-DD>] [--attachment <path>]` — Create a new issue; `--attachment` may be repeated. Inline `--description \"...\"` is only for a short single-line body with no code, quotes, backticks or `$()`. Anything multi-line, or carrying code snippets / file paths / quotes / backticks / `$()` — which quick-create descriptions usually are — MUST go to a file, because the shell rewrites or truncates rich text passed inline (MUL-2904). Prefer `--description-file <path>` over `--description-stdin` (flags after a HEREDOC terminator can be silently swallowed, #4182). Write that file inside your working directory (e.g. `./description.md`), never `/tmp` or shared paths, and treat a failed write as fatal — never run `--description-file` against a file whose write did not succeed. The CLI rejects a path outside the workdir so a stale file from another run can't leak in (MUL-4252).\n\n")
}
