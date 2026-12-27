CREATE OR REPLACE FUNCTION requirement_delivery_fingerprint(ws uuid, root uuid) RETURNS text
LANGUAGE sql STABLE AS $$
 SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(
   jsonb_build_array(i.id,i.project_id,i.status,i.description_revision,i.acceptance_criteria,
     latest.id,latest.status,latest.result,
     COALESCE((SELECT jsonb_agg(a.id ORDER BY a.id) FROM attachment a
       WHERE a.workspace_id=ws AND a.issue_id=i.id),'[]'::jsonb))
   ORDER BY i.id),'[]'::jsonb)::text,'UTF8')),'hex')
 FROM issue i
 LEFT JOIN LATERAL (
   SELECT r.id,r.status,r.result FROM agent_task_queue r
   WHERE r.issue_id=i.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1
 ) latest ON true
 WHERE i.workspace_id=ws AND i.parent_issue_id=root
$$;

DROP FUNCTION requirement_delivery_snapshot(uuid,uuid);
DROP FUNCTION requirement_delivery_ready(uuid,uuid);
DROP FUNCTION requirement_delivery_state(uuid,uuid);
DROP FUNCTION requirement_delivery_blocked(uuid,uuid);
DROP FUNCTION requirement_delivery_tree(uuid,uuid);
