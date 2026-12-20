-- First-party empty project groups can predate explicit creation markers.
-- Do not expose channel sessions or sessions with any historic messages.
UPDATE chat_session AS cs
SET explicitly_created_at = cs.created_at
WHERE cs.kind = 'group' AND cs.is_project_default
  AND cs.project_id IS NOT NULL AND cs.explicitly_created_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM channel_chat_session_binding AS b WHERE b.chat_session_id = cs.id)
  AND NOT EXISTS (SELECT 1 FROM chat_message AS m WHERE m.chat_session_id = cs.id);

UPDATE chat_session AS cs SET status = 'archived', updated_at = now()
FROM project AS p
WHERE cs.project_id = p.id AND cs.workspace_id = p.workspace_id
  AND cs.kind = 'group' AND cs.is_project_default AND cs.status = 'active'
  AND p.status IN ('completed','cancelled');
