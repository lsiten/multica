CREATE INDEX CONCURRENTLY IF NOT EXISTS workspace_e2e_run_task
    ON workspace_e2e_run (workspace_id, task_id, created_at DESC, id);
