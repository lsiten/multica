-- name: InsertWorkspaceE2ERun :exec
INSERT INTO workspace_e2e_run (id, workspace_id, task_id, agent_id, runtime_id, device_id, status, result)
SELECT sqlc.arg(id), workspace.id, sqlc.arg(task_id), sqlc.arg(agent_id), sqlc.arg(runtime_id),
    sqlc.narg(device_id), sqlc.arg(status), sqlc.arg(result)
FROM workspace WHERE workspace.id = sqlc.arg(workspace_id)
FOR KEY SHARE OF workspace;

-- name: ListWorkspaceE2ERunSummariesForTask :many
SELECT id, device_id, status, created_at,
       coalesce(result->>'error', '')::text AS error
FROM workspace_e2e_run
WHERE workspace_id = $1 AND task_id = $2
ORDER BY created_at DESC, id DESC
LIMIT 50;

-- name: GetWorkspaceE2ERunForTask :one
SELECT result FROM workspace_e2e_run
WHERE workspace_id = $1 AND task_id = $2 AND id = $3;
