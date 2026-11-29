CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_test_device_id
    ON workspace_test_device (workspace_id, id);
