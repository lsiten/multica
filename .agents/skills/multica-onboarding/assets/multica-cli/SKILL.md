---
name: multica-cli
description: "Operate Multica through the authenticated CLI from a local coding agent. Use for Multica issue or requirement URLs, reading workspace records, or requested updates to issues, comments, projects, agents, skills, runtimes, and automation."
---

# Multica CLI

Work in the user's authorized profile and workspace. Verify the installed CLI with
`multica version` and a scoped read before writes. For a named workspace, resolve
its slug with `multica workspace get <slug> --output json` and use the returned UUID
in `--workspace-id`. Keep the selected profile and workspace explicit across
related commands. A pasted URL authorizes reading the named resource.

- **Read or investigate issues, comments, PR links, and other workspace resources** — [Read workflow](references/read.md).
- **Read a native requirement, find the approved revision, or plan delivery tasks** — [Requirements](references/requirements.md).
- **Create, edit, assign, mention, post, or trigger work** — [Write workflow](references/write.md) before taking action. For requirement writes, also read the requirement workflow.
- **Connect or recover a local login** — [Authentication](references/authentication.md).

Use supported CLI commands and prefer `--output json` for structured reads.
Keep stderr separate from JSON. Verify the target and the requested action before
a write. Keep credentials and unfiltered account configuration out of output.
