-- name: RecordGroupChatTransition :exec
INSERT INTO group_chat_transition (task_id, retry_pending)
VALUES (@task_id, @retry_pending)
ON CONFLICT (task_id) DO NOTHING;

-- name: FinishGroupChatRetryDecision :exec
UPDATE group_chat_transition SET retry_pending = false WHERE task_id = $1;

-- name: RetireGroupChatTransitions :exec
DELETE FROM group_chat_transition WHERE task_id = ANY(@task_ids::uuid[]) AND NOT retry_pending;

-- name: ClaimGroupChatTransitions :many
-- A short lease leaves no transaction open during policy checks and notification.
WITH candidates AS (
    SELECT task_id FROM group_chat_transition
    WHERE next_attempt_at <= now()
    ORDER BY next_attempt_at, task_id
    LIMIT @batch_size
    FOR UPDATE SKIP LOCKED
)
UPDATE group_chat_transition AS receipt
SET next_attempt_at = now() + interval '1 minute'
FROM candidates
WHERE receipt.task_id = candidates.task_id
RETURNING receipt.*;

-- name: HasGroupRetrySuccessor :one
-- This check runs under the session lock. A cancelled retry is a decision
-- too. Replaying a notification must not start it again.
SELECT EXISTS (
    SELECT 1 FROM agent_task_queue t
    WHERE t.chat_session_id = @chat_session_id
      AND t.chat_input_task_id = @chat_input_task_id
      AND (t.retry_of_task_id = @source_id OR
           (@stage::text = 'lead_plan' AND t.context->'group_collaboration'->>'phase' IN ('specialist', 'synthesis')) OR
           (@stage::text = 'specialist' AND t.context->'group_collaboration'->>'phase' = 'synthesis'))
);
