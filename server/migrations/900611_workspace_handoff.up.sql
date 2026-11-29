CREATE TABLE IF NOT EXISTS workspace_handoff (
    workspace_id UUID NOT NULL,
    actor_id UUID NOT NULL,
    id UUID NOT NULL,
    request_hash TEXT NOT NULL,
    source_binding JSONB NOT NULL,
    destination_binding JSONB NOT NULL,
    source_session TEXT NOT NULL DEFAULT '',
    destination_session TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'starting' CHECK (state IN ('starting', 'receiving', 'copied', 'failed', 'canceled', 'unknown')),
    error_code TEXT NOT NULL DEFAULT '',
    expires_at TIMESTAMPTZ NOT NULL
);
