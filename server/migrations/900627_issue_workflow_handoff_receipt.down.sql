DROP TRIGGER clear_issue_workflow_handoff_on_move ON issue;
DROP FUNCTION clear_issue_workflow_handoff();
ALTER TABLE issue DROP COLUMN workflow_handoff;
