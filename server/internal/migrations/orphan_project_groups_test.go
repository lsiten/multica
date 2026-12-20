package migrations

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestRetireOrphanProjectGroupsPreservesLiveScopes(t *testing.T) {
	if os.Getenv("DATABASE_URL") == "" {
		t.Skip("requires a PostgreSQL database")
	}
	ctx := t.Context()
	conn, err := pgx.Connect(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	_, err = conn.Exec(ctx, `
CREATE TEMP TABLE project(id text,workspace_id text);
CREATE TEMP TABLE agent_project_binding(project_id text);
CREATE TEMP TABLE squad_project_binding(project_id text);
CREATE TEMP TABLE chat_session(
 id text,workspace_id text,kind text,is_project_default boolean, status text, project_id text,
 selected_project_id text,session_id text,work_dir text,runtime_id text,updated_at timestamptz);
CREATE TEMP TABLE human_request(chat_session_id text,workspace_id text,status text,updated_at timestamptz);
CREATE TEMP TABLE chat_wakeup(chat_session_id text,status text,end_reason text,ended_at timestamptz,updated_at timestamptz);
CREATE TEMP TABLE agent_task_queue(
 id text,chat_session_id text,status text,completed_at timestamptz,prepare_lease_expires_at timestamptz,
 cancelled_by_type text,cancelled_by_id text,cancelled_by_name text);
CREATE TEMP TABLE chat_task_supplement(task_id text,status text);
CREATE TEMP TABLE task_supplement(task_id text,status text,failure_reason text,updated_at timestamptz);

INSERT INTO project VALUES ('kept','ws');
INSERT INTO agent_project_binding VALUES ('gone'),('kept');
INSERT INTO squad_project_binding VALUES ('gone'),('kept');
INSERT INTO chat_session VALUES
 ('orphan','ws','group',true,'active',NULL,NULL,'session','dir','host',now()),
 ('removed','ws','group',true,'active','gone','gone','session','dir','host',now()),
 ('live','ws','group',true,'active','kept','kept','session','dir','host',now()),
 ('manual','ws','group',false,'active',NULL,NULL,'session','dir','host',now());
INSERT INTO human_request SELECT id,workspace_id,'pending',now() FROM chat_session;
INSERT INTO chat_wakeup SELECT id,'active',NULL,NULL,now() FROM chat_session;
INSERT INTO agent_task_queue SELECT id,id,'running',NULL,NULL,NULL,NULL,NULL FROM chat_session;
INSERT INTO chat_task_supplement SELECT id,'pending' FROM chat_session;
INSERT INTO task_supplement SELECT id,'delivering',NULL,now() FROM chat_session;
`)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		applyMigrationFile(t, ctx, conn, "900632_retire_orphan_project_groups.up.sql")
		var correct bool
		err = conn.QueryRow(ctx, `SELECT
		    (SELECT array_agg(project_id) FROM agent_project_binding) = ARRAY['kept'] AND
		    (SELECT array_agg(project_id) FROM squad_project_binding) = ARRAY['kept'] AND
		    (SELECT count(*) FROM chat_session WHERE id IN ('orphan','removed') AND status='archived'
		     AND NOT is_project_default AND project_id IS NULL AND selected_project_id IS NULL
		     AND session_id IS NULL AND work_dir IS NULL AND runtime_id IS NULL)=2 AND
		    (SELECT count(*) FROM chat_session WHERE id IN ('live','manual') AND status='active' AND runtime_id='host')=2 AND
		    (SELECT count(*) FROM agent_task_queue WHERE status='cancelled' AND id IN ('orphan','removed'))=2 AND
		    (SELECT count(*) FROM agent_task_queue WHERE status='running' AND id IN ('live','manual'))=2 AND
		    (SELECT count(*) FROM human_request WHERE status='cancelled')=2 AND
		    (SELECT count(*) FROM chat_wakeup WHERE status='cancelled')=2 AND
		    (SELECT count(*) FROM chat_task_supplement WHERE status='withdrawn')=2 AND
		    (SELECT count(*) FROM task_supplement WHERE status='failed' AND failure_reason='turn_ended')=2`).Scan(&correct)
		if err != nil || !correct {
			t.Fatalf("orphan cleanup or preservation failed: %v", err)
		}
	}
}
