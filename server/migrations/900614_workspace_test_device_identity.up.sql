CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_test_device_identity
    ON workspace_test_device (workspace_id, runtime_id, fingerprint);
