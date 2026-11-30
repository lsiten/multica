-- Requirement lifecycle (1:1 with a kind='requirement' issue).

-- name: GetRequirementByIssue :one
SELECT * FROM requirement WHERE issue_id = @issue_id AND workspace_id = @workspace_id;

-- name: LockRequirementAncestor :one
-- Child creation must observe a stable confirmed lifecycle. Walk the complete
-- parent chain so a nested task cannot bypass a pending root requirement.
WITH RECURSIVE ancestors AS (
    SELECT issue.id, issue.parent_issue_id
    FROM issue
    WHERE issue.id = @issue_id AND issue.workspace_id = @workspace_id
    UNION ALL
    SELECT parent.id, parent.parent_issue_id
    FROM issue parent
    JOIN ancestors child ON child.parent_issue_id = parent.id
    WHERE parent.workspace_id = @workspace_id
)
SELECT r.*
FROM requirement r
JOIN ancestors a ON a.id = r.issue_id
WHERE r.workspace_id = @workspace_id
FOR UPDATE;

-- name: CreateRequirement :one
INSERT INTO requirement (workspace_id, issue_id, lifecycle_status,
    confirmed_revision, confirmed_by, confirmed_at, unconfirmed_change)
VALUES (@workspace_id, @issue_id, @lifecycle_status,
    @confirmed_revision, @confirmed_by, @confirmed_at, @unconfirmed_change)
RETURNING *;

-- name: ConfirmRequirement :one
-- Confirmation pins the current document revision. Any workspace member may
-- confirm; the confirmed actor is recorded (see confirmed_by).
UPDATE requirement SET lifecycle_status = 'confirmed',
    confirmed_revision = @confirmed_revision, confirmed_by = @confirmed_by,
    confirmed_at = now(), unconfirmed_change = false, updated_at = now()
WHERE issue_id = @issue_id AND workspace_id = @workspace_id
RETURNING *;

-- name: SetRequirementLifecycle :one
UPDATE requirement SET lifecycle_status = @lifecycle_status, unconfirmed_change = @unconfirmed_change, updated_at = now()
WHERE issue_id = @issue_id AND workspace_id = @workspace_id
RETURNING *;

-- name: ListRequirementSubIssues :many
-- Every sub-issue under a requirement across all 7-states, for the change-impact review.
SELECT * FROM issue
WHERE parent_issue_id = @requirement_issue_id AND workspace_id = @workspace_id
ORDER BY position, created_at;

-- name: RequirementDeliveryFingerprint :one
SELECT requirement_delivery_fingerprint(sqlc.arg('workspace_id')::uuid,sqlc.arg('issue_id')::uuid)::text;

-- name: ListRequirementDeliveryEvidence :many
SELECT i.id AS issue_id, latest.id AS run_id, COALESCE(latest.status,'')::text AS status,
 (SELECT count(*) FROM attachment a WHERE a.workspace_id=i.workspace_id AND a.issue_id=i.id)::int AS attachments,
 encode(sha256(convert_to(jsonb_build_array(i.project_id,i.status,i.description_revision,i.acceptance_criteria,
   latest.id,latest.status,latest.result,
   COALESCE((SELECT jsonb_agg(a.id ORDER BY a.id) FROM attachment a WHERE a.workspace_id=i.workspace_id AND a.issue_id=i.id),'[]'::jsonb))::text,'UTF8')),'hex')::text AS fingerprint
FROM issue i
LEFT JOIN LATERAL (SELECT r.id,r.status,r.result FROM agent_task_queue r WHERE r.issue_id=i.id
 ORDER BY r.created_at DESC,r.id DESC LIMIT 1) latest ON true
WHERE i.workspace_id = sqlc.arg('workspace_id')::uuid AND i.parent_issue_id = sqlc.arg('issue_id')::uuid
ORDER BY i.id;
