ALTER TABLE workspace_test_device_lease
    DROP COLUMN IF EXISTS bridge_claimed_at,
    DROP COLUMN IF EXISTS bridge_action,
    DROP COLUMN IF EXISTS bridge_digest,
    DROP COLUMN IF EXISTS member_user_id;
