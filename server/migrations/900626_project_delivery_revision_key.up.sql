CREATE UNIQUE INDEX CONCURRENTLY project_delivery_revision_key ON project_delivery_revision(workspace_id, project_id, batch_id, revision DESC);
