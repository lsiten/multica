# Read Multica issues and workspace resources

## Deployment URL Routing

Treat a pasted URL under the deployment's App base as a request to use the
authenticated local CLI, not as a reason to scrape the signed-in Web UI.
Resolve `<APP_URL>` from `multica config show` (the `app_url` field) so the
Skill targets the user's deployment rather than a hardcoded host:

```text
<APP_URL>/<workspace-slug>/...
```

For these Issue routes:

```text
<APP_URL>/<workspace-slug>/issues
<APP_URL>/<workspace-slug>/issues/<issue-identifier-or-uuid>
```

extract the Workspace slug, strip query/fragment data, and resolve the slug to
its UUID:

```bash
multica workspace get <workspace-slug> --output json
```

Use the returned `id` explicitly. Do not pass the slug directly to
`--workspace-id`; current CLI versions reject it.

For a list URL, read:

```bash
multica --workspace-id <resolved-workspace-uuid> issue list --output json
```

For a detail URL, read:

```bash
multica --workspace-id <resolved-workspace-uuid> issue get <issue-identifier-or-uuid> --output json
```

Example:

```text
<APP_URL>/some-workspace/issues
```

This resolves the `some-workspace` Workspace live, then lists its Issues. If an
issue detail returns `kind=requirement`, use the [requirement workflow](requirements.md)
for questions about its approval or delivery. If the URL points at another
resource namespace, resolve the same Workspace first and inspect the matching
CLI namespace with `--help`. A URL alone authorizes reading the named resource,
not comments, status changes, assignments, reruns, or any other write.

## Read Workflow

Use read commands first, then decide whether a write is needed.

```bash
multica issue get <issue-id-or-key> --output json
multica issue comment list <issue-id-or-key> --recent 10 --output json
multica issue metadata list <issue-id-or-key> --output json
multica issue pull-requests <issue-id-or-key> --output json
```

For large comment histories, prefer focused reads:

```bash
multica issue comment list <issue-id> --thread <comment-id> --tail 30 --output json
multica issue comment list <issue-id> --recent 10 --output json
```

For other resources, inspect the relevant namespace:

```bash
multica project --help
multica agent --help
multica squad --help
multica runtime --help
multica repo --help
multica skill --help
multica autopilot --help
multica attachment --help
```

## Issue read commands

```bash
# Read
multica issue get <id> --output json
multica issue list [--status <s>] [--assignee <name> | --assignee-id <uuid>] [--project <id>] [--priority <p>] [--limit N] [--metadata key=value] --output json
multica issue children <id> --output json
multica issue pull-requests <id> --output json
multica issue metadata list <id> --output json

# Comments (read)
multica issue comment list <id> --recent N --output json                    # N most active threads
multica issue comment list <id> --thread <comment-id> [--tail N] --output json  # one thread (root + replies)
multica issue comment list <id> --roots-only [--summary] --output json       # triage top-level threads
#   also: --since <RFC3339>, --before/--before-id <cursor> for pagination
```

## Pull Requests

When code changes are made for a Multica issue, include the routable issue key
in the PR title, body, or branch so Multica can link it.

```text
MUL-123: fix login redirect
```

Use close intent only when merging the PR should close the issue:

```text
Closes MUL-123
Fixes MUL-123
Resolves MUL-123
```

Read linked PR state from Multica rather than guessing from GitHub search or
metadata:

```bash
multica issue pull-requests <issue-id> --output json
```
