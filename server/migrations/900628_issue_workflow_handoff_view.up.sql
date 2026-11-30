CREATE OR REPLACE VIEW current_issue_workflow_handoff AS
SELECT i.workspace_id, i.project_id, i.id AS issue_id, i.number, i.title,
    (i.workflow_handoff->>'id')::uuid AS handoff_id,
    COALESCE(i.workflow_handoff->>'target_type',i.assignee_type) AS assignee_type,
    (CASE WHEN i.workflow_handoff ? 'unavailable' THEN (i.workflow_handoff->>'target_id')::uuid ELSE i.assignee_id END)::uuid AS assignee_id,
    (i.workflow_handoff->>'sent_at')::timestamptz AS sent_at,
    (i.workflow_handoff->>'accepted_at')::timestamptz AS member_accepted_at,
    CASE
      WHEN i.workflow_handoff ? 'unavailable' THEN 'unavailable'
      WHEN i.assignee_type='member' THEN
        CASE WHEN i.workflow_handoff ? 'accepted_at' THEN 'accepted'
             WHEN NOT EXISTS (SELECT 1 FROM member m WHERE m.workspace_id=i.workspace_id AND m.user_id=i.assignee_id AND m.role IN ('owner','admin','member')) THEN 'unavailable'
             ELSE 'sent' END
      WHEN latest.took THEN 'accepted'
      WHEN target.id IS NULL OR target.archived_at IS NOT NULL OR squad.archived_at IS NOT NULL
        OR runtime.id IS NULL OR runtime.status<>'online'
        OR latest.status IN ('failed','cancelled') THEN 'unavailable'
      ELSE 'sent'
    END::text AS state,
    latest.id AS current_run_id, previous.id AS previous_run_id,
    (SELECT count(*) FROM attachment a WHERE a.workspace_id=i.workspace_id AND a.issue_id=i.id)::int AS attachment_count
FROM issue i
LEFT JOIN squad ON i.assignee_type='squad' AND squad.id=i.assignee_id AND squad.workspace_id=i.workspace_id
LEFT JOIN agent target ON target.id=CASE WHEN i.assignee_type='agent' THEN i.assignee_id ELSE squad.leader_id END
    AND target.workspace_id=i.workspace_id
LEFT JOIN agent_runtime runtime ON runtime.id=target.runtime_id AND runtime.workspace_id=i.workspace_id
LEFT JOIN LATERAL (
    SELECT t.id,t.status, bool_or(t.started_at IS NOT NULL OR t.status='completed') OVER () AS took
    FROM agent_task_queue t
    WHERE NOT (i.workflow_handoff ? 'unavailable') AND t.issue_id=i.id AND t.agent_id=target.id
      AND (
        t.id=(i.workflow_handoff->>'coalesced_run_id')::uuid
        OR (t.created_at >= (i.workflow_handoff->>'sent_at')::timestamptz
          AND ((i.assignee_type='agent' AND t.squad_id IS NULL) OR (i.assignee_type='squad' AND t.squad_id=i.assignee_id AND t.is_leader_task)))
      )
    ORDER BY t.created_at DESC,t.id DESC LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
    SELECT t.id FROM agent_task_queue t
    WHERE t.issue_id=i.id AND t.status='completed' AND t.completed_at < (i.workflow_handoff->>'sent_at')::timestamptz
    ORDER BY t.completed_at DESC,t.id DESC LIMIT 1
) previous ON true
WHERE i.workflow_handoff IS NOT NULL;
