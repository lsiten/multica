CREATE TABLE IF NOT EXISTS workspace_e2e_run (
    id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    task_id UUID NOT NULL,
    agent_id UUID NOT NULL,
    runtime_id UUID NOT NULL,
    device_id UUID,
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'error')),
    result JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
