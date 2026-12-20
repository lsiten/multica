-- Terminal group work can commit just before the process exits. A receipt
-- belongs to one attempt and is retired after its successor decision.
CREATE TABLE IF NOT EXISTS group_chat_transition (
    task_id uuid PRIMARY KEY,
    retry_pending boolean NOT NULL,
    next_attempt_at timestamptz NOT NULL DEFAULT (now() + interval '30 seconds')
);
