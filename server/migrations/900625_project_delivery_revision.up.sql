CREATE TABLE project_delivery_revision (
    workspace_id uuid NOT NULL,
    project_id uuid NOT NULL,
    batch_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
    due_date date NOT NULL,
    state text NOT NULL CHECK (state IN ('open', 'closed')),
    scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'array'),
    reason text NOT NULL CHECK (length(reason) <= 500),
    changed_by uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
