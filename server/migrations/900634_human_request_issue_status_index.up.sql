CREATE INDEX CONCURRENTLY IF NOT EXISTS human_request_issue_status ON human_request (workspace_id, issue_id, status) WHERE issue_id IS NOT NULL;
