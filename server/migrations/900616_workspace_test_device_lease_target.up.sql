CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS workspace_test_device_lease_target
    ON workspace_test_device_lease (workspace_id, device_id);
