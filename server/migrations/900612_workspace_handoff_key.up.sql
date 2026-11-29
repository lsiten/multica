CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_handoff_key
    ON workspace_handoff (workspace_id, actor_id, id);
