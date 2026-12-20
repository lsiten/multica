-- All enqueue paths, including deferred deliveries and wakeups, use this
-- table. Preserve an inherited snapshot for a group turn or an existing retry.
CREATE OR REPLACE FUNCTION snapshot_task_jev_at_enqueue() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    snapshot jsonb;
BEGIN
    IF NEW.status NOT IN ('queued','deferred') OR NEW.context ? 'workspace_jev' THEN
        RETURN NEW;
    END IF;
    SELECT j.config || jsonb_build_object('revision', j.revision)
    INTO snapshot
    FROM agent AS a JOIN workspace_jev_config AS j ON j.workspace_id = a.workspace_id
    WHERE a.id = NEW.agent_id;
    NEW.context := COALESCE(NULLIF(NEW.context, 'null'::jsonb), '{}'::jsonb)
        || jsonb_build_object('workspace_jev', COALESCE(snapshot, '{"source":"agent_context","timeout_seconds":45,"revision":0}'::jsonb));
    RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER task_jev_snapshot BEFORE INSERT ON agent_task_queue
FOR EACH ROW EXECUTE FUNCTION snapshot_task_jev_at_enqueue();
