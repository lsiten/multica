-- Keep each direct child's identity as the review-card anchor. UNION and the
-- root guard terminate even when legacy parent links form a cycle.
CREATE FUNCTION requirement_delivery_tree(ws uuid, root uuid)
RETURNS TABLE(issue_id uuid, branch_id uuid) LANGUAGE sql STABLE AS $$
 WITH RECURSIVE tree(id, branch) AS (
   SELECT i.id, i.id FROM issue i WHERE i.workspace_id=ws AND i.parent_issue_id=root
   UNION
   SELECT i.id, t.branch FROM tree t
   JOIN issue i ON i.workspace_id=ws AND i.parent_issue_id=t.id
   WHERE t.id<>root
 )
 SELECT id, branch FROM tree
$$;

-- Both directed dependencies and manual/stage blockers constrain delivery.
-- Keep the same cancellation policy as project delivery's blocker list.
CREATE FUNCTION requirement_delivery_blocked(ws uuid, target uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT issue_has_open_blockers(ws,target) OR EXISTS (
   SELECT 1 FROM issue_dependency d
   JOIN issue b ON b.workspace_id=ws AND b.id=CASE WHEN d.type='blocked_by' THEN d.depends_on_issue_id ELSE d.issue_id END
   LEFT JOIN issue_status s ON s.workspace_id=ws AND s.key=b.status
   WHERE ((d.type='blocked_by' AND d.issue_id=target) OR (d.type='blocks' AND d.depends_on_issue_id=target))
     AND (b.status='cancelled' OR (b.status<>'done' AND COALESCE(s.category,'') NOT IN ('done','closed')))
 )
$$;

CREATE FUNCTION requirement_delivery_state(ws uuid, root uuid)
RETURNS TABLE(children int, unfinished int, has_delivery boolean, same_project boolean)
LANGUAGE sql STABLE AS $$
 SELECT count(*) FILTER (WHERE t.issue_id=t.branch_id)::int,
   count(*) FILTER (WHERE issue_blocker_is_open(ws,i.status,false)
     OR EXISTS (SELECT 1 FROM agent_task_queue a WHERE a.issue_id=i.id
       AND a.status IN ('queued','deferred','dispatched','running','waiting_local_directory'))
     OR (NOT issue_blocker_is_open(ws,i.status,true) AND requirement_delivery_blocked(ws,i.id))
     OR (t.issue_id=t.branch_id AND requirement_delivery_blocked(ws,root)))::int,
   COALESCE(bool_or(t.issue_id=t.branch_id AND NOT issue_blocker_is_open(ws,i.status,true)),false),
   COALESCE(bool_and(i.id<>root AND i.project_id IS NOT DISTINCT FROM owner.project_id),true)
 FROM requirement_delivery_tree(ws,root) t
 JOIN issue i ON i.workspace_id=ws AND i.id=t.issue_id
 JOIN issue owner ON owner.workspace_id=ws AND owner.id=root
$$;

CREATE FUNCTION requirement_delivery_ready(ws uuid, root uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT s.same_project AND s.unfinished=0 AND s.has_delivery
 FROM requirement_delivery_state(ws,root) s
$$;

-- Preserve the old JSON arrays for flat deliveries. Nested evidence binds the
-- parent link as well, so moving a task also reopens the affected checks.
CREATE FUNCTION requirement_delivery_snapshot(ws uuid, root uuid)
RETURNS TABLE(issue_id uuid, run_id uuid, run_status text, attachments int, fingerprint text, delivery_fingerprint text)
LANGUAGE sql STABLE AS $$
 WITH evidence AS MATERIALIZED (
   SELECT i.id, t.branch_id, latest.id AS task_id, latest.status AS task_status,
     jsonb_array_length(files.ids) AS file_count,
     jsonb_build_array(i.id,i.project_id,i.status,i.description_revision,i.acceptance_criteria,
       latest.id,latest.status,latest.result,files.ids)
       || CASE WHEN i.id=t.branch_id THEN '[]'::jsonb ELSE jsonb_build_array(i.parent_issue_id) END AS item
   FROM requirement_delivery_tree(ws,root) t
   JOIN issue i ON i.workspace_id=ws AND i.id=t.issue_id
   LEFT JOIN LATERAL (
     SELECT r.id,r.status,r.result FROM agent_task_queue r WHERE r.issue_id=i.id
     ORDER BY r.created_at DESC,r.id DESC LIMIT 1
   ) latest ON true
   CROSS JOIN LATERAL (
     SELECT COALESCE(jsonb_agg(a.id ORDER BY a.id),'[]'::jsonb) AS ids
     FROM attachment a WHERE a.workspace_id=ws AND a.issue_id=i.id
   ) files
   WHERE requirement_delivery_ready(ws,root)
 ), branches AS (
   SELECT e.branch_id, jsonb_agg(e.item ORDER BY e.id) AS items FROM evidence e GROUP BY e.branch_id
 ), receipt AS (
   SELECT encode(sha256(convert_to(jsonb_agg(e.item ORDER BY e.id)::text,'UTF8')),'hex') AS digest FROM evidence e
 )
 SELECT e.id,e.task_id,COALESCE(e.task_status,'')::text,e.file_count,
   encode(sha256(convert_to((CASE WHEN jsonb_array_length(b.items)=1 THEN e.item-0 ELSE b.items END)::text,'UTF8')),'hex'),
   receipt.digest
 FROM evidence e JOIN branches b ON b.branch_id=e.id CROSS JOIN receipt
$$;

CREATE OR REPLACE FUNCTION requirement_delivery_fingerprint(ws uuid, root uuid)
RETURNS text LANGUAGE sql STABLE AS $$
 SELECT s.delivery_fingerprint FROM requirement_delivery_snapshot(ws,root) s LIMIT 1
$$;
