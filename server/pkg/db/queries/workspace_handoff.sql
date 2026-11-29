-- name: AdmitWorkspaceHandoff :one
INSERT INTO workspace_handoff (workspace_id, actor_id, id, request_hash, source_binding, destination_binding, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (workspace_id, actor_id, id) DO NOTHING RETURNING *;

-- name: GetWorkspaceHandoff :one
SELECT * FROM workspace_handoff WHERE workspace_id = $1 AND actor_id = $2 AND id = $3;

-- name: GetWorkspaceHandoffForSettlement :one
SELECT * FROM workspace_handoff WHERE workspace_id = $1 AND actor_id = $2 AND id = $3 FOR UPDATE;

-- name: BindWorkspaceHandoffSessions :one
UPDATE workspace_handoff
SET source_session = $4, destination_session = $5, expires_at = $6, state = 'receiving'
WHERE workspace_id = $1 AND actor_id = $2 AND id = $3 AND state = 'starting' AND expires_at >= now()
RETURNING *;

-- name: BindWorkspaceFileHandoffSessions :one
UPDATE workspace_handoff
SET source_session = $4, destination_session = $5, expires_at = $6, state = 'receiving',
    destination_binding = jsonb_set(destination_binding, '{transfer_sha256}', to_jsonb(sqlc.arg(sha256)::text))
WHERE workspace_id = $1 AND actor_id = $2 AND id = $3 AND state = 'starting' AND expires_at >= now()
RETURNING *;

-- name: SetWorkspaceHandoffMoveOutcome :one
UPDATE workspace_handoff
SET destination_binding = jsonb_set(destination_binding, '{move_state}', to_jsonb(sqlc.arg(move_state)::text))
WHERE workspace_id = $1 AND actor_id = $2 AND id = $3 AND state = 'copied'
  AND destination_binding->>'move_state' IS DISTINCT FROM 'moved'
RETURNING *;

-- name: SettleWorkspaceHandoff :one
UPDATE workspace_handoff SET state = $4, error_code = $5
WHERE workspace_id = $1 AND actor_id = $2 AND id = $3 AND state = sqlc.arg('previous_state')
RETURNING *;

-- name: SettleWorkspaceLocalHandoff :one
UPDATE workspace_handoff
SET state = 'copied', error_code = '', destination_binding = jsonb_set(destination_binding, '{local_receipt}', sqlc.arg(receipt)::jsonb)
WHERE workspace_id = $1 AND actor_id = $2 AND id = $3
  AND source_session = '' AND destination_session = ''
  AND (state = 'starting' OR (state = 'unknown' AND error_code = sqlc.arg(unconfirmed_code)::text))
RETURNING *;
