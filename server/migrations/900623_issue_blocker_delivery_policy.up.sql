ALTER TABLE issue_blocker ADD COLUMN requires_delivery boolean NOT NULL DEFAULT false;

CREATE FUNCTION issue_blocker_is_open(ws uuid, status_key text, requires_delivery boolean) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN status_key='done' THEN false
 WHEN status_key='cancelled' THEN requires_delivery
 ELSE NOT EXISTS(
  SELECT 1 FROM issue_status s WHERE s.workspace_id=ws AND s.key=status_key
  AND (s.category='done' OR (NOT requires_delivery AND s.category='closed'))
 )
 END
$$;

CREATE OR REPLACE FUNCTION issue_has_open_blockers(ws uuid, target uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM effective_issue_blocker b
 JOIN issue i ON i.id=b.blocker_issue_id AND i.workspace_id=b.workspace_id
 LEFT JOIN issue_blocker m ON m.workspace_id=b.workspace_id AND m.issue_id=b.issue_id AND m.blocker_issue_id=b.blocker_issue_id
 WHERE b.workspace_id=ws AND b.issue_id=target
 AND issue_blocker_is_open(ws,i.status,COALESCE(m.requires_delivery,false)))
$$;
