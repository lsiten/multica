-- Repair soft references left behind by project deletion on older servers.
DELETE FROM agent_project_binding b
WHERE NOT EXISTS (SELECT 1 FROM project p WHERE p.id=b.project_id);
DELETE FROM squad_project_binding b
WHERE NOT EXISTS (SELECT 1 FROM project p WHERE p.id=b.project_id);

WITH retired AS (
    UPDATE chat_session c
    SET is_project_default=false, status='archived', project_id=NULL,
        selected_project_id=CASE WHEN selected_project_id=project_id THEN NULL ELSE selected_project_id END,
        session_id=NULL, work_dir=NULL, runtime_id=NULL, updated_at=now()
    WHERE kind='group' AND is_project_default
      AND NOT EXISTS (SELECT 1 FROM project p WHERE p.id=c.project_id AND p.workspace_id=c.workspace_id)
    RETURNING id, workspace_id
), requests AS (
    UPDATE human_request r SET status='cancelled', updated_at=now()
    FROM retired c WHERE r.chat_session_id=c.id AND r.workspace_id=c.workspace_id AND r.status='pending'
), wakeups AS (
    UPDATE chat_wakeup w SET status='cancelled', end_reason='session_archived', ended_at=now(), updated_at=now()
    FROM retired c WHERE w.chat_session_id=c.id AND w.status='active'
), stopped AS (
    UPDATE agent_task_queue t
    SET status='cancelled', completed_at=now(), prepare_lease_expires_at=NULL,
        cancelled_by_type='system', cancelled_by_id=NULL, cancelled_by_name=NULL
    FROM retired c WHERE t.chat_session_id=c.id
      AND t.status IN ('queued','dispatched','running','waiting_local_directory','deferred')
    RETURNING t.id
), withdrawn AS (
    UPDATE chat_task_supplement s SET status='withdrawn'
    FROM stopped t WHERE s.task_id=t.id AND s.status IN ('pending','delivering')
)
UPDATE task_supplement s SET status='failed',failure_reason='turn_ended',updated_at=now()
FROM stopped t WHERE s.task_id=t.id AND s.status IN ('pending','delivering');
