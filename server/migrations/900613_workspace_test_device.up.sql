CREATE TABLE IF NOT EXISTS workspace_test_device (
    id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    runtime_id UUID NOT NULL,
    fingerprint TEXT NOT NULL,
    backend TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos', 'android', 'ios', 'linux')),
    kind TEXT NOT NULL CHECK (kind IN ('desktop', 'physical', 'simulator', 'virtual_machine')),
    name TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    presence TEXT NOT NULL CHECK (presence IN ('online', 'offline', 'unauthorized', 'on_demand')),
    last_observed_at TIMESTAMPTZ NOT NULL,
    last_online_at TIMESTAMPTZ,
    registered_at TIMESTAMPTZ,
    policy JSONB NOT NULL DEFAULT '{}'::jsonb,
    policy_revision BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_test_device_lease (
    workspace_id UUID NOT NULL,
    device_id UUID NOT NULL,
    lease_id UUID NOT NULL,
    task_id UUID NOT NULL,
    agent_id UUID NOT NULL,
    policy_revision BIGINT NOT NULL,
    application TEXT NOT NULL,
    operations TEXT[] NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);
