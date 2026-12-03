# Read a native Multica requirement and plan delivery

## Read the requirement

Read the named issue first. For `kind=requirement`, use the returned issue UUID
to read the requirement lifecycle, and read its delivery tasks when the request
needs them. Use the same workspace and profile for each command.

```bash
multica --workspace-id <workspace-uuid> issue get <id-or-key> --output json
multica --workspace-id <workspace-uuid> issue requirement <requirement-uuid> --output json
multica --workspace-id <workspace-uuid> issue children <requirement-uuid> --output json
```

For a positive `confirmed_revision`, read the approved Markdown when evaluating
scope or preparing delivery. If the installed CLI lacks `--confirmed-document`,
report that limitation and request the approved copy when you need its content.
The current issue description is a draft when `unconfirmed_change` is true or
no revision has been approved. Report document approval, task progress, and
delivery acceptance separately. Get design and acceptance criteria from the
approved document or its references. Read a linked Project only when its shared
resources or instructions are relevant.

```bash
multica --workspace-id <workspace-uuid> issue requirement <requirement-uuid> --confirmed-document
```

## Plan delivery tasks

Before creating tasks for a requirement, check its confirmed revision and its
existing children. If the requirement is ambiguous, resolve which requirement
the tasks belong to. If it has no approved revision, clarify the draft or route
it for review before creating delivery tasks.

Use work categories to find missing deliverables: product clarification, UI or
design, technical design, implementation (split frontend and backend when they
have distinct deliverables), and verification. Keep clarification needed for
initial approval in the draft. Create a task only for work with its own outcome.
For example, propose a technical design task ahead of implementation if the
implementation needs that decision. Link the dependency and leave independent
work eligible to proceed in parallel.

Prefer the requirement's **Request breakdown** flow for a new set of delivery
tasks. Propose each task with an owner or unassigned state, a deliverable,
observable acceptance criteria, and any prerequisite task. The member selects
which tasks to create and which agent tasks may start. Use the native requirement
as the parent and reuse or link existing tasks for the same outcome. After an
approved breakdown or an explicitly requested manual creation, reread the
children and report the created or reused issue identifiers. On retry, reconcile
against the current children before creating missing work.
