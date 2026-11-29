ALTER TABLE workspace_test_device_lease
    ADD COLUMN IF NOT EXISTS member_user_id UUID,
    ADD COLUMN IF NOT EXISTS bridge_digest TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS bridge_action JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS bridge_claimed_at TIMESTAMPTZ;
