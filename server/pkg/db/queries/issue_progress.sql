-- name: ListProgressIssues :many
WITH RECURSIVE descendants AS (
    SELECT i.id FROM issue i
    WHERE i.workspace_id = @workspace_id
      AND (i.id = sqlc.narg('root_id')::uuid OR i.project_id = sqlc.narg('project_id')::uuid)
    UNION
    SELECT child.id FROM issue child JOIN descendants parent ON child.parent_issue_id = parent.id
    WHERE child.workspace_id = @workspace_id
), scope AS (
    SELECT i.id FROM issue i
    WHERE i.workspace_id = @workspace_id AND i.project_id = sqlc.narg('project_id')::uuid
    UNION SELECT id FROM descendants WHERE sqlc.narg('root_id')::uuid IS NOT NULL
), reachable AS (
    SELECT id FROM descendants
    UNION
    SELECT next_issue.id FROM reachable r
    JOIN issue current_issue ON current_issue.id = r.id AND current_issue.workspace_id = @workspace_id
    CROSS JOIN LATERAL (
        SELECT current_issue.parent_issue_id AS id
        UNION
        SELECT m.blocker_issue_id FROM issue_blocker m
        WHERE m.workspace_id = @workspace_id AND m.issue_id = r.id
        UNION
        SELECT CASE WHEN d.type = 'blocked_by' THEN d.depends_on_issue_id ELSE d.issue_id END
        FROM issue_dependency d
        WHERE (d.issue_id = r.id AND d.type = 'blocked_by')
           OR (d.depends_on_issue_id = r.id AND d.type = 'blocks')
    ) linked
    JOIN issue next_issue ON next_issue.id = linked.id AND next_issue.workspace_id = @workspace_id
)
SELECT i.id, i.number, i.title, i.status, i.priority, i.revision,
    i.assignee_type, i.assignee_id, i.parent_issue_id, i.project_id, i.stage,
    (CASE WHEN i.assignee_type='member' THEN i.assignee_id
      WHEN p.lead_type='member' THEN p.lead_id
      ELSE i.requester_user_id END)::uuid AS decision_owner_id,
    i.created_at, i.updated_at, i.due_date, i.kind,
    COALESCE(req.confirmed_revision,0)::bigint AS requirement_revision,
    (req.confirmed_revision IS NOT NULL AND (baseline.revision IS NULL OR COALESCE(baseline.content,'') <> COALESCE(i.description,'')))::boolean AS requirement_has_draft,
    (CASE WHEN i.kind='requirement' AND req.confirmed_revision IS NOT NULL
      THEN requirement_delivery_ready(i.workspace_id,i.id) ELSE false END)::boolean AS requirement_delivery_ready,
    EXISTS(SELECT 1 FROM human_request receipt WHERE receipt.workspace_id = i.workspace_id AND receipt.issue_id = i.id
      AND receipt.request_key='requirement-acceptance' AND receipt.status='answered'
      AND receipt.payload->'requirement_review'->>'revision'=req.confirmed_revision::text
      AND receipt.payload->'requirement_review'->>'delivery_fingerprint'=requirement_delivery_fingerprint(i.workspace_id,i.id))::boolean AS requirement_accepted,
    COALESCE(s.category, '')::text AS status_category,
    COALESCE(s.name, '')::text AS status_name,
    COALESCE(p.title, '')::text AS project_title,
    EXISTS(SELECT 1 FROM scope WHERE scope.id = i.id)::boolean AS in_scope,
    latest.id AS latest_run_id, COALESCE(latest.status, '')::text AS latest_run_status,
    latest.context AS latest_run_context, latest.result AS latest_run_result,
    CASE WHEN latest.context ? 'next_step' THEN md5((to_jsonb(i) - ARRAY['revision','created_at','updated_at','last_activity_at','position'])::text) ELSE '' END::text AS next_step_scope,
    COALESCE(latest.handoff_note, '')::text AS latest_handoff,
    latest.agent_id AS latest_run_agent_id,
    COALESCE(latest.completed_at, latest.started_at, latest.created_at) AS latest_run_at,
    active.id AS active_run_id, COALESCE(active.status, '')::text AS active_run_status,
    active.created_at AS active_run_at,
    COALESCE(a.archived_at IS NOT NULL OR (i.assignee_type = 'squad' AND sq.archived_at IS NOT NULL), false)::boolean AS assignee_archived,
    COALESCE(i.assignee_type IN ('agent','squad') AND i.assignee_id IS NOT NULL AND a.id IS NULL, false)::boolean AS assignee_missing,
    COALESCE(a.id IS NOT NULL AND (a.runtime_id IS NULL OR runtime.id IS NULL), false)::boolean AS runtime_missing,
    COALESCE(runtime.status, '')::text AS runtime_status,
    COALESCE((SELECT max(activity.created_at) FROM activity_log activity
        WHERE activity.workspace_id = i.workspace_id AND activity.issue_id = i.id AND activity.action = 'status_changed'), i.created_at)::timestamptz AS status_changed_at
FROM reachable JOIN issue i ON i.id = reachable.id AND i.workspace_id = @workspace_id
LEFT JOIN requirement req ON req.issue_id=i.id AND req.workspace_id=i.workspace_id
LEFT JOIN document_content_version baseline ON baseline.workspace_id=i.workspace_id AND baseline.owner_type='issue'
    AND baseline.owner_id=i.id AND baseline.revision=req.confirmed_revision
LEFT JOIN issue_status s ON s.workspace_id = i.workspace_id AND s.key = i.status
LEFT JOIN project p ON p.id = i.project_id AND p.workspace_id = i.workspace_id
LEFT JOIN squad sq ON i.assignee_type = 'squad' AND sq.id = i.assignee_id AND sq.workspace_id = i.workspace_id
LEFT JOIN agent a ON a.id = CASE WHEN i.assignee_type = 'agent' THEN i.assignee_id ELSE sq.leader_id END AND a.workspace_id = i.workspace_id
LEFT JOIN agent_runtime runtime ON runtime.id = a.runtime_id AND runtime.workspace_id = i.workspace_id
LEFT JOIN LATERAL (SELECT t.id,t.status,t.created_at,t.started_at,t.completed_at,t.context,t.result,t.handoff_note,t.agent_id FROM agent_task_queue t
    WHERE t.issue_id = i.id ORDER BY t.created_at DESC,t.id DESC LIMIT 1) latest ON true
LEFT JOIN LATERAL (SELECT t.id,t.status,t.created_at FROM agent_task_queue t WHERE t.issue_id = i.id
    AND t.status IN ('queued','deferred','dispatched','running','waiting_local_directory')
    ORDER BY t.created_at DESC,t.id DESC LIMIT 1) active ON true
ORDER BY i.id LIMIT 10001;

-- name: ListProgressDependencies :many
SELECT d.id, d.issue_id, d.depends_on_issue_id, d.type
FROM issue_dependency d
WHERE (d.issue_id = ANY(@issue_ids::uuid[]) OR d.depends_on_issue_id = ANY(@issue_ids::uuid[]))
AND EXISTS(SELECT 1 FROM issue own WHERE own.workspace_id = @workspace_id
  AND (own.id = d.issue_id OR own.id = d.depends_on_issue_id))
ORDER BY d.id LIMIT 20001;

-- name: ListProgressManualBlockers :many
SELECT * FROM issue_blocker
WHERE workspace_id = @workspace_id
AND (issue_id = ANY(@issue_ids::uuid[]) OR blocker_issue_id = ANY(@issue_ids::uuid[]))
ORDER BY issue_id, blocker_issue_id
LIMIT 20001;

-- name: ListProgressHumanRequests :many
SELECT hr.* FROM human_request hr
WHERE hr.workspace_id = @workspace_id AND hr.status = 'pending' AND hr.expires_at > now()
AND (hr.issue_id = ANY(@issue_ids::uuid[])
    OR (hr.project_id = sqlc.narg('project_id')::uuid AND hr.recipient_id = @member_id))
ORDER BY hr.id LIMIT 1001;

-- name: ReportIssueNextStep :one
UPDATE agent_task_queue AS task SET context = COALESCE(context,'{}'::jsonb) || jsonb_build_object('next_step',sqlc.arg('next_step')::jsonb)
WHERE task.id = @task_id AND task.agent_id = @agent_id AND task.issue_id = @issue_id AND task.status = 'running'
AND EXISTS(SELECT 1 FROM issue WHERE issue.id = @issue_id AND issue.revision = @issue_revision)
RETURNING *;

-- name: GetLatestProgressTask :one
SELECT * FROM agent_task_queue WHERE issue_id= @issue_id ORDER BY created_at DESC,id DESC LIMIT 1;

-- name: FindProgressActionTask :one
SELECT * FROM agent_task_queue WHERE issue_id= @issue_id AND originator_user_id= @member_id
AND context->>'progress_action_key'= @action_key::text
ORDER BY created_at DESC,id DESC LIMIT 1;

-- name: HasPendingProgressHumanRequest :one
SELECT EXISTS(SELECT 1 FROM human_request WHERE workspace_id = @workspace_id AND issue_id = @issue_id
AND status = 'pending' AND expires_at > now())::boolean;

-- name: GetIssueNextStepScope :one
SELECT md5((to_jsonb(i) - ARRAY['revision','created_at','updated_at','last_activity_at','position'])::text)::text FROM issue i WHERE i.id = @issue_id AND i.workspace_id = @workspace_id;
