-- name: UpsertWorkspaceTestDeviceObservation :exec
INSERT INTO workspace_test_device (
    id, workspace_id, runtime_id, fingerprint, backend, platform, kind, name, presence, driver_ready,
    last_observed_at, last_online_at
) SELECT
    sqlc.arg(id), sqlc.arg(workspace_id), sqlc.arg(runtime_id), sqlc.arg(fingerprint),
    sqlc.arg(backend), sqlc.arg(platform), sqlc.arg(kind), sqlc.arg(name), sqlc.arg(presence), sqlc.arg(driver_ready),
    sqlc.arg(observed_at)::timestamptz,
    CASE WHEN sqlc.arg(presence) = 'online' THEN sqlc.arg(observed_at)::timestamptz ELSE NULL END
FROM agent_runtime AS runtime
WHERE runtime.id = sqlc.arg(runtime_id) AND runtime.workspace_id = sqlc.arg(workspace_id)
FOR KEY SHARE OF runtime
ON CONFLICT (workspace_id, runtime_id, fingerprint) DO UPDATE SET
    name = EXCLUDED.name,
    presence = EXCLUDED.presence,
    driver_ready = EXCLUDED.driver_ready,
    last_observed_at = EXCLUDED.last_observed_at,
    last_online_at = COALESCE(EXCLUDED.last_online_at, workspace_test_device.last_online_at),
    updated_at = now()
WHERE workspace_test_device.last_observed_at <= EXCLUDED.last_observed_at;

-- name: MarkUnobservedWorkspaceTestDevicesOffline :exec
UPDATE workspace_test_device SET presence = 'offline', last_observed_at = sqlc.arg(observed_at), updated_at = now()
WHERE workspace_id = sqlc.arg(workspace_id) AND runtime_id = sqlc.arg(runtime_id)
    AND backend = ANY(sqlc.arg(backends)::text[])
    AND fingerprint <> ALL(sqlc.arg(seen)::text[])
    AND last_observed_at <= sqlc.arg(observed_at) AND presence <> 'offline';

-- name: ListWorkspaceTestDevices :many
SELECT d.*, l.task_id AS leased_task_id, l.expires_at AS lease_expires_at
FROM workspace_test_device d
JOIN agent_runtime host ON host.workspace_id = d.workspace_id AND host.id = d.runtime_id
LEFT JOIN LATERAL (
    SELECT lease.task_id, lease.expires_at
    FROM workspace_test_device_lease lease
    JOIN workspace_test_device target ON target.workspace_id = lease.workspace_id AND target.id = lease.device_id
    JOIN agent_runtime target_host ON target_host.workspace_id = target.workspace_id AND target_host.id = target.runtime_id
    WHERE lease.workspace_id = d.workspace_id AND lease.expires_at > now()
        AND (target.id = d.id OR (target.backend = d.backend AND target.fingerprint = d.fingerprint
            AND (d.backend IN ('apple_simulator', 'apple_device') OR
                (target_host.owner_id = host.owner_id AND target_host.daemon_id = NULLIF(host.daemon_id, '')))))
    ORDER BY lease.expires_at DESC
    LIMIT 1
) l ON true
WHERE d.workspace_id = $1
ORDER BY d.runtime_id, d.registered_at NULLS LAST, d.name, d.id;

-- name: GetWorkspaceTestDevice :one
SELECT * FROM workspace_test_device WHERE workspace_id = $1 AND id = $2;

-- name: SetWorkspaceTestDevicePolicy :one
UPDATE workspace_test_device SET
    display_name = sqlc.arg(display_name), policy = sqlc.arg(policy),
    registered_at = CASE WHEN sqlc.arg(registered)::boolean THEN COALESCE(registered_at, now()) ELSE NULL END,
    policy_revision = policy_revision + 1, updated_at = now()
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id)
    AND policy_revision = sqlc.arg(expected_revision)
RETURNING *;

-- name: LockWorkspaceTestDeviceAliases :exec
SELECT pg_advisory_xact_lock(hashtextextended(
    CASE WHEN d.backend IN ('apple_simulator', 'apple_device')
        THEN 'test-device:' || d.workspace_id::text || ':' || d.fingerprint
        ELSE 'test-device-host:' || d.workspace_id::text || ':' || host.owner_id::text || ':' ||
             COALESCE(NULLIF(host.daemon_id, ''), d.runtime_id::text) || ':' || d.backend || ':' || d.fingerprint
    END, 0))
FROM workspace_test_device d
JOIN agent_runtime host ON host.workspace_id = d.workspace_id AND host.id = d.runtime_id
WHERE d.workspace_id = sqlc.arg(workspace_id) AND d.id = sqlc.arg(device_id);

-- name: AcquireWorkspaceTestDeviceLease :one
INSERT INTO workspace_test_device_lease (workspace_id, device_id, lease_id, task_id, agent_id, member_user_id, policy_revision, application, operations, bridge_digest, bridge_action, expires_at)
SELECT d.workspace_id, d.id, sqlc.arg(lease_id), sqlc.arg(task_id), sqlc.arg(agent_id), sqlc.arg(member_user_id), d.policy_revision,
    sqlc.arg(application), sqlc.arg(operations), sqlc.arg(bridge_digest), sqlc.arg(bridge_action), sqlc.arg(expires_at)
FROM workspace_test_device d
JOIN agent_runtime host ON host.workspace_id = d.workspace_id AND host.id = d.runtime_id
WHERE d.workspace_id = sqlc.arg(workspace_id) AND d.id = sqlc.arg(device_id)
    AND d.policy_revision = sqlc.arg(policy_revision) AND d.registered_at IS NOT NULL
    AND d.presence IN ('online', 'on_demand') AND (d.driver_ready OR sqlc.arg(skip_e2e_driver_check)::boolean)
    AND d.last_observed_at >= sqlc.arg(fresh_after)
    AND NOT EXISTS (
        SELECT 1 FROM workspace_test_device alias
        JOIN agent_runtime alias_host ON alias_host.workspace_id = alias.workspace_id AND alias_host.id = alias.runtime_id
        JOIN workspace_test_device_lease lease ON lease.workspace_id = alias.workspace_id AND lease.device_id = alias.id
        WHERE alias.workspace_id = d.workspace_id AND alias.id <> d.id AND alias.backend = d.backend
            AND alias.fingerprint = d.fingerprint AND lease.expires_at > now()
            AND (d.backend IN ('apple_simulator', 'apple_device') OR
                (alias_host.owner_id = host.owner_id AND alias_host.daemon_id = NULLIF(host.daemon_id, '')))
    )
FOR SHARE OF d
ON CONFLICT (workspace_id, device_id) DO UPDATE SET
    lease_id = EXCLUDED.lease_id, task_id = EXCLUDED.task_id, agent_id = EXCLUDED.agent_id,
    member_user_id = EXCLUDED.member_user_id,
    policy_revision = EXCLUDED.policy_revision, application = EXCLUDED.application,
    operations = EXCLUDED.operations, expires_at = EXCLUDED.expires_at,
    bridge_digest = EXCLUDED.bridge_digest, bridge_action = EXCLUDED.bridge_action, bridge_claimed_at = NULL
WHERE workspace_test_device_lease.expires_at <= now()
RETURNING *;

-- name: ReleaseWorkspaceTestDeviceLease :execrows
DELETE FROM workspace_test_device_lease WHERE workspace_id = $1 AND device_id = $2 AND lease_id = $3 AND task_id = $4;

-- name: RevokeUnclaimedWorkspaceTestDeviceLease :exec
DELETE FROM workspace_test_device_lease WHERE workspace_id = $1 AND device_id = $2 AND bridge_claimed_at IS NULL;

-- name: ClaimWorkspaceTestDeviceBridge :one
UPDATE workspace_test_device_lease l SET bridge_claimed_at = now()
FROM workspace_test_device d, agent_task_queue t
WHERE l.workspace_id = sqlc.arg(workspace_id) AND l.device_id = sqlc.arg(device_id)
    AND l.lease_id = sqlc.arg(lease_id) AND l.bridge_digest = sqlc.arg(bridge_digest) AND l.bridge_claimed_at IS NULL
    AND l.expires_at > now() AND d.workspace_id = l.workspace_id AND d.id = l.device_id
    AND d.policy_revision = l.policy_revision AND d.registered_at IS NOT NULL
    AND d.presence IN ('online', 'on_demand') AND (d.driver_ready OR sqlc.arg(skip_e2e_driver_check)::boolean)
    AND d.last_observed_at >= sqlc.arg(fresh_after)
    AND t.id = l.task_id AND t.agent_id = l.agent_id AND t.status = 'running'
RETURNING l.*;

-- name: ConsumeWorkspaceTestDeviceApproval :execrows
INSERT INTO workspace_test_device_approval_use (workspace_id, request_id) VALUES ($1, $2)
ON CONFLICT (workspace_id, request_id) DO NOTHING;

-- name: PruneExpiredWorkspaceTestDeviceLeases :exec
DELETE FROM workspace_test_device_lease AS lease USING workspace_test_device AS device
WHERE device.workspace_id = $1 AND device.runtime_id = $2
    AND lease.workspace_id = device.workspace_id AND lease.device_id = device.id AND lease.expires_at <= now();

-- name: DeleteWorkspaceTestDevicesForRuntime :exec
WITH devices AS (
    DELETE FROM workspace_test_device AS device WHERE device.workspace_id = $1 AND device.runtime_id = $2
    RETURNING device.id
)
DELETE FROM workspace_test_device_lease AS lease WHERE lease.workspace_id = $1 AND lease.device_id IN (SELECT devices.id FROM devices);
