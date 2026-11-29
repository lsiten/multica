CREATE TABLE IF NOT EXISTS workspace_test_device_approval_use (
    workspace_id UUID NOT NULL,
    request_id UUID NOT NULL,
    used_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
