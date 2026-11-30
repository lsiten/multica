-- name: RecordIssueWorkflowHandoff :one
UPDATE issue SET workflow_handoff = jsonb_strip_nulls(jsonb_build_object(
    'id', sqlc.arg('handoff_id')::uuid, 'sent_at', clock_timestamp(),
    'unavailable', CASE WHEN sqlc.arg('unavailable')::boolean THEN true ELSE NULL END,
    'target_type', sqlc.narg('target_type')::text, 'target_id', sqlc.narg('target_id')::uuid
))
WHERE id=sqlc.arg('issue_id')::uuid AND workspace_id=sqlc.arg('workspace_id')::uuid
RETURNING *;

-- name: GetIssueWorkflowHandoff :one
SELECT * FROM current_issue_workflow_handoff
WHERE issue_id=sqlc.arg('issue_id')::uuid AND workspace_id=sqlc.arg('workspace_id')::uuid;

-- name: ListProjectWorkflowHandoffs :many
SELECT * FROM current_issue_workflow_handoff
WHERE project_id=sqlc.arg('project_id')::uuid AND workspace_id=sqlc.arg('workspace_id')::uuid
AND state IN ('sent','unavailable')
ORDER BY (state='unavailable') DESC, sent_at, issue_id LIMIT 100;

-- name: AcceptIssueWorkflowHandoff :execrows
UPDATE issue SET workflow_handoff=workflow_handoff || jsonb_build_object('accepted_at',clock_timestamp()),
    revision=revision+1
WHERE id=sqlc.arg('issue_id')::uuid AND workspace_id=sqlc.arg('workspace_id')::uuid
    AND assignee_type='member' AND assignee_id=sqlc.arg('member_id')::uuid
    AND workflow_handoff->>'id'=(sqlc.arg('handoff_id')::uuid)::text AND NOT (workflow_handoff ?| ARRAY['accepted_at','unavailable'])
    AND EXISTS (SELECT 1 FROM member m WHERE m.workspace_id=issue.workspace_id AND m.user_id=issue.assignee_id AND m.role IN ('owner','admin','member'));

-- name: FindPendingIssueTriggerRun :one
SELECT id FROM agent_task_queue
WHERE issue_id = @issue_id AND agent_id = @agent_id AND context->>'wakeup_id' IS NULL
  AND (status IN ('queued','dispatched') OR (status='deferred' AND context->>'channel_issue_media_pending'='true'))
  AND (COALESCE(sqlc.narg('head_sha')::text,'')='' OR context->>'head_sha'=sqlc.narg('head_sha')::text)
ORDER BY created_at,id LIMIT 1;

-- name: LinkCoalescedWorkflowHandoffRun :exec
UPDATE issue SET workflow_handoff=workflow_handoff || jsonb_build_object('coalesced_run_id',sqlc.arg('run_id')::uuid)
WHERE id=sqlc.arg('issue_id')::uuid AND workspace_id=sqlc.arg('workspace_id')::uuid
  AND workflow_handoff->>'id'=(sqlc.arg('handoff_id')::uuid)::text;
