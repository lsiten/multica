-- name: ListProjectDeliveryBatches :many
SELECT * FROM (
 SELECT DISTINCT ON (batch_id) * FROM project_delivery_revision
 WHERE workspace_id = sqlc.arg('workspace_id')::uuid AND project_id = sqlc.arg('project_id')::uuid
 ORDER BY batch_id, revision DESC
) latest ORDER BY (state = 'closed'), due_date, batch_id;

-- name: GetProjectDeliveryBatch :one
SELECT * FROM project_delivery_revision
WHERE workspace_id = sqlc.arg('workspace_id')::uuid AND project_id = sqlc.arg('project_id')::uuid
 AND batch_id = sqlc.arg('batch_id')::uuid ORDER BY revision DESC LIMIT 1;

-- name: ListProjectDeliveryHistory :many
SELECT * FROM project_delivery_revision
WHERE workspace_id = sqlc.arg('workspace_id')::uuid AND project_id = sqlc.arg('project_id')::uuid
 AND batch_id = sqlc.arg('batch_id')::uuid AND revision < sqlc.arg('before_revision')::bigint
ORDER BY revision DESC LIMIT 21;

-- name: InsertProjectDeliveryRevision :one
INSERT INTO project_delivery_revision (workspace_id, project_id, batch_id, revision, title, due_date, state, scope, reason, changed_by)
VALUES (@workspace_id,@project_id,@batch_id,@revision,@title,@due_date,@state,@scope,@reason,@changed_by)
RETURNING *;

-- name: DeleteProjectDeliveryBatches :exec
DELETE FROM project_delivery_revision WHERE workspace_id = @workspace_id AND project_id = @project_id;

-- name: DeleteWorkspaceDeliveryBatches :exec
DELETE FROM project_delivery_revision WHERE workspace_id = @workspace_id;

-- name: ListProjectDeliveryRequirements :many
SELECT i.id, i.number, i.title, i.status, i.assignee_type, i.assignee_id, i.due_date,
 COALESCE(r.confirmed_revision,0)::bigint AS confirmed_revision,
 (r.confirmed_revision IS NOT NULL AND (approved.revision IS NULL OR COALESCE(approved.content,'') <> COALESCE(i.description,'')))::boolean AS has_draft,
 EXISTS (SELECT 1 FROM human_request receipt
   WHERE receipt.workspace_id=i.workspace_id AND receipt.issue_id=i.id
   AND receipt.request_key='requirement-acceptance' AND receipt.status='answered'
   AND receipt.payload->'requirement_review'->>'revision'=r.confirmed_revision::text
   AND receipt.payload->'requirement_review'->>'delivery_fingerprint'=requirement_delivery_fingerprint(i.workspace_id,i.id)
 )::boolean AS accepted,
 delivery.children::int AS children,
 delivery.unfinished::int AS unfinished,
 COALESCE(delivery.has_delivery,false)::boolean AS has_delivery,
 COALESCE(delivery.same_project,true)::boolean AS same_project,
 COALESCE(s.category,'')::text AS status_category, COALESCE(pending.id::text,'')::text AS review_id, COALESCE(pending.recipient_id::text,'')::text AS reviewer_id,
 COALESCE(pending.request_key='requirement-acceptance',false)::boolean AS acceptance_requested
FROM issue i
JOIN requirement r ON r.workspace_id=i.workspace_id AND r.issue_id=i.id
LEFT JOIN document_content_version approved ON approved.workspace_id=i.workspace_id AND approved.owner_type='issue'
  AND approved.owner_id=i.id AND approved.revision=r.confirmed_revision
LEFT JOIN issue_status s ON s.workspace_id=i.workspace_id AND s.key=i.status
CROSS JOIN LATERAL requirement_delivery_state(i.workspace_id,i.id) delivery
LEFT JOIN LATERAL (
 SELECT h.id, h.recipient_id, h.request_key
 FROM human_request h
 JOIN agent_task_queue source ON source.id=h.source_task_id AND source.issue_id=i.id
  AND source.agent_id=h.agent_id AND source.status NOT IN ('cancelled','failed')
 JOIN document_content_version v ON v.workspace_id=i.workspace_id AND v.owner_type='issue' AND v.owner_id=i.id
  AND v.revision::text=h.payload->'requirement_review'->>'revision' AND COALESCE(v.content,'')=COALESCE(i.description,'')
 JOIN member m ON m.workspace_id=i.workspace_id AND m.user_id=h.recipient_id AND m.role IN ('owner','admin','member')
 WHERE h.workspace_id=i.workspace_id AND h.issue_id=i.id AND h.status='pending' AND h.expires_at>now()
  AND COALESCE(h.payload->'requirement_review'->>'base_revision','0')=COALESCE(r.confirmed_revision,0)::text
  AND (h.request_key='requirement-confirm' AND r.confirmed_revision IS NULL
    OR h.request_key='requirement-breakdown' AND r.confirmed_revision IS NOT NULL AND v.revision=r.confirmed_revision
    OR h.request_key='requirement-change-review' AND r.confirmed_revision IS NOT NULL AND i.description IS DISTINCT FROM approved.content
    OR h.request_key='requirement-acceptance' AND v.revision=r.confirmed_revision
      AND h.payload->'requirement_review'->>'delivery_fingerprint'=requirement_delivery_fingerprint(i.workspace_id,i.id))
 ORDER BY (h.request_key='requirement-acceptance') DESC,h.updated_at DESC,h.id DESC LIMIT 1
) pending ON true
WHERE i.workspace_id = sqlc.arg('workspace_id')::uuid AND i.project_id = sqlc.arg('project_id')::uuid
ORDER BY i.number, i.id;

-- name: ListProjectDeliveryRequirementsForUpdate :many
SELECT id, number FROM issue
WHERE workspace_id = sqlc.arg('workspace_id')::uuid AND project_id = sqlc.arg('project_id')::uuid
 AND kind = 'requirement' AND id = ANY(sqlc.arg('issue_ids')::uuid[])
ORDER BY id FOR NO KEY UPDATE;

-- name: ListProjectDeliveryBlockers :many
WITH RECURSIVE work(requirement_id, issue_id) AS (
 SELECT id,id FROM issue WHERE workspace_id=sqlc.arg('workspace_id')::uuid
  AND project_id=sqlc.arg('project_id')::uuid AND id=ANY(sqlc.arg('requirement_ids')::uuid[])
 UNION
 SELECT w.requirement_id,i.id FROM work w
 JOIN issue i ON i.workspace_id=sqlc.arg('workspace_id')::uuid AND i.parent_issue_id=w.issue_id
 WHERE issue_blocker_is_open(i.workspace_id,i.status,false)
), open_edges(issue_id, blocker_id) AS NOT MATERIALIZED (
 SELECT e.issue_id, e.blocker_issue_id
 FROM effective_issue_blocker e
 JOIN issue b ON b.workspace_id=e.workspace_id AND b.id=e.blocker_issue_id
 LEFT JOIN issue_blocker m ON m.workspace_id=e.workspace_id AND m.issue_id=e.issue_id AND m.blocker_issue_id=e.blocker_issue_id
 WHERE e.workspace_id=sqlc.arg('workspace_id')::uuid
 AND issue_blocker_is_open(b.workspace_id,b.status,COALESCE(m.requires_delivery,false))
 UNION ALL
 SELECT CASE WHEN d.type='blocked_by' THEN d.issue_id ELSE d.depends_on_issue_id END, b.id
 FROM issue_dependency d
 JOIN issue b ON b.id=CASE WHEN d.type='blocked_by' THEN d.depends_on_issue_id ELSE d.issue_id END
 LEFT JOIN issue_status s ON s.workspace_id=b.workspace_id AND s.key=b.status
 WHERE d.type IN ('blocked_by','blocks') AND b.workspace_id=sqlc.arg('workspace_id')::uuid
 AND (b.status='cancelled' OR (b.status<>'done' AND COALESCE(s.category,'') NOT IN ('done','closed')))
), waiting(requirement_id, blocker_id) AS (
 SELECT w.requirement_id, e.blocker_id FROM work w JOIN open_edges e ON e.issue_id=w.issue_id
 UNION
 SELECT w.requirement_id, e.blocker_id FROM waiting w JOIN open_edges e ON e.issue_id=w.blocker_id
)
SELECT w.requirement_id,
 CASE WHEN i.project_id=sqlc.arg('project_id')::uuid THEN i.id ELSE NULL::uuid END AS blocker_id,
 CASE WHEN i.project_id=sqlc.arg('project_id')::uuid THEN i.number ELSE 0 END::int AS blocker_number,
 CASE WHEN i.project_id=sqlc.arg('project_id')::uuid THEN i.title ELSE '' END::text AS title
FROM waiting w JOIN issue i ON i.workspace_id=sqlc.arg('workspace_id')::uuid AND i.id=w.blocker_id
ORDER BY w.requirement_id, blocker_number, blocker_id;

-- name: ListProjectDeliveryBaselines :many
SELECT * FROM project_delivery_revision
WHERE workspace_id = sqlc.arg('workspace_id')::uuid AND project_id = sqlc.arg('project_id')::uuid AND revision = 1;
