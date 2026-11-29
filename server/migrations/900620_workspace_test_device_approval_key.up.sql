CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_test_device_approval_key
    ON workspace_test_device_approval_use (workspace_id, request_id);
