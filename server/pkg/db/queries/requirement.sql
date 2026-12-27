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
    UNION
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
SELECT COALESCE(requirement_delivery_fingerprint(sqlc.arg('workspace_id')::uuid,sqlc.arg('issue_id')::uuid),'')::text AS fingerprint;

-- name: RequirementDeliveryReady :one
SELECT requirement_delivery_ready(sqlc.arg('workspace_id')::uuid,sqlc.arg('issue_id')::uuid)::boolean AS ready;

-- name: LockRequirementDeliveryTree :exec
-- Lock the same-project descendants in stable order before re-reading the
-- snapshot. A moved branch invalidates readiness and is never an edit target.
SELECT child.id
FROM requirement_delivery_tree(sqlc.arg('workspace_id')::uuid,sqlc.arg('issue_id')::uuid) t
JOIN issue child ON child.workspace_id=sqlc.arg('workspace_id')::uuid AND child.id=t.issue_id
JOIN issue parent ON parent.workspace_id=child.workspace_id AND parent.id=sqlc.arg('issue_id')::uuid
WHERE child.project_id IS NOT DISTINCT FROM parent.project_id
ORDER BY child.id FOR UPDATE OF child;

-- name: ListRequirementDeliveryEvidence :many
SELECT i.id AS issue_id, i.number, i.title, i.status AS issue_status,
 s.run_id::uuid AS run_id, s.run_status::text AS status, s.attachments::int AS attachments,
 s.fingerprint::text AS fingerprint, s.delivery_fingerprint::text AS delivery_fingerprint
FROM requirement_delivery_snapshot(sqlc.arg('workspace_id')::uuid,sqlc.arg('issue_id')::uuid) s
JOIN issue i ON i.workspace_id=sqlc.arg('workspace_id')::uuid AND i.id=s.issue_id
ORDER BY i.id;
