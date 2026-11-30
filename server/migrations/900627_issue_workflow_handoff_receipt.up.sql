ALTER TABLE issue ADD COLUMN workflow_handoff jsonb;

CREATE FUNCTION clear_issue_workflow_handoff() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.workflow_handoff := NULL;
    RETURN NEW;
END $$;

CREATE TRIGGER clear_issue_workflow_handoff_on_move
BEFORE UPDATE OF status, assignee_id, assignee_type, project_id ON issue
FOR EACH ROW WHEN (
    OLD.status IS DISTINCT FROM NEW.status OR OLD.assignee_id IS DISTINCT FROM NEW.assignee_id
    OR OLD.assignee_type IS DISTINCT FROM NEW.assignee_type OR OLD.project_id IS DISTINCT FROM NEW.project_id
)
EXECUTE FUNCTION clear_issue_workflow_handoff();
