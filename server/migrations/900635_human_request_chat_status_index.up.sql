CREATE INDEX CONCURRENTLY IF NOT EXISTS human_request_chat_status ON human_request (workspace_id, chat_session_id, status) WHERE chat_session_id IS NOT NULL;
