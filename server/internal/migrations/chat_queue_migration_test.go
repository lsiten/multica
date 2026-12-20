package migrations

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// Isolate the trigger function as well as the rows. A failed migration or
// assertion rolls the whole schema back without touching a shared table.
func chatMigrationTx(t *testing.T) pgx.Tx {
	t.Helper()
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		t.Skip("integration test requires Postgres at DATABASE_URL")
	}
	ctx := t.Context()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(context.Background()) })
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	name := fmt.Sprintf("chat_migration_%d", time.Now().UnixNano())
	if _, err := tx.Exec(ctx, "CREATE SCHEMA "+name+"; SET LOCAL search_path TO "+name); err != nil {
		t.Fatal(err)
	}
	return tx
}

func TestProjectDefaultChatVisibilityMigration(t *testing.T) {
	tx, ctx := chatMigrationTx(t), t.Context()
	if _, err := tx.Exec(ctx, `
        CREATE TABLE project (id int, workspace_id int, status text);
        CREATE TABLE chat_session (id int, project_id int, workspace_id int DEFAULT 1, kind text DEFAULT 'group',
            is_project_default bool DEFAULT true, status text DEFAULT 'active', created_at timestamptz DEFAULT now(),
            updated_at timestamptz, explicitly_created_at timestamptz);
        CREATE TABLE channel_chat_session_binding (chat_session_id int);
        CREATE TABLE chat_message (chat_session_id int);
        INSERT INTO project VALUES (1,1,'in_progress'),(2,1,'completed'),(3,1,'cancelled');
        INSERT INTO chat_session (id,project_id) VALUES (1,1),(2,2),(3,3),(4,1),(5,1),(6,1),(7,NULL),(8,1);
        INSERT INTO channel_chat_session_binding VALUES(4);
        INSERT INTO chat_message VALUES(5);
        UPDATE chat_session SET is_project_default=false WHERE id=6;
        UPDATE chat_session SET explicitly_created_at='2025-01-01T00:00:00Z' WHERE id=8;
    `); err != nil {
		t.Fatal(err)
	}
	const file = "900629_project_default_chat_visibility"
	applyMigrationFile(t, ctx, tx, file+".up.sql")
	applyMigrationFile(t, ctx, tx, file+".up.sql")
	applyMigrationFile(t, ctx, tx, file+".down.sql")
	var marked, archived string
	err := tx.QueryRow(ctx, `SELECT
        string_agg(id::text, ',' ORDER BY id) FILTER (WHERE explicitly_created_at = created_at),
        string_agg(id::text, ',' ORDER BY id) FILTER (WHERE status='archived')
        FROM chat_session`).Scan(&marked, &archived)
	if err != nil || marked != "1,2,3" || archived != "2,3" {
		t.Fatalf("marked=%q archived=%q err=%v", marked, archived, err)
	}
	var unchanged int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM chat_session WHERE
        (id IN (4,5,6,7) AND explicitly_created_at IS NULL) OR
        (id=8 AND explicitly_created_at='2025-01-01T00:00:00Z')`).Scan(&unchanged); err != nil || unchanged != 5 {
		t.Fatalf("changed unrelated chat markers: kept %d, err=%v", unchanged, err)
	}
}

func TestTaskJevSnapshotMigrationReplayAndRollback(t *testing.T) {
	tx, ctx := chatMigrationTx(t), t.Context()
	if _, err := tx.Exec(ctx, `
        CREATE TABLE agent (id int, workspace_id int);
        CREATE TABLE workspace_jev_config (workspace_id int, revision int, config jsonb);
        CREATE TABLE agent_task_queue (id int, agent_id int, status text, context jsonb);
        INSERT INTO agent VALUES(1,1),(2,2);
        INSERT INTO workspace_jev_config VALUES(1,3,'{"source":"agent_context","timeout_seconds":60}');
        INSERT INTO agent_task_queue VALUES(1,1,'queued',NULL);
    `); err != nil {
		t.Fatal(err)
	}
	const file = "900630_task_jev_snapshot"
	applyMigrationFile(t, ctx, tx, file+".up.sql")
	applyMigrationFile(t, ctx, tx, file+".up.sql")
	if _, err := tx.Exec(ctx, `
        INSERT INTO agent_task_queue VALUES
          (2,1,'queued','{"kept":true}'),(3,1,'deferred',NULL),(4,2,'queued','null'),
          (5,1,'queued','{"workspace_jev":{"revision":1}}'),(6,1,'completed',NULL);
        UPDATE workspace_jev_config SET revision=4;
        INSERT INTO agent_task_queue VALUES(7,1,'queued',NULL);
    `); err != nil {
		t.Fatal(err)
	}
	applyMigrationFile(t, ctx, tx, file+".down.sql")
	if _, err := tx.Exec(ctx, `INSERT INTO agent_task_queue VALUES(8,1,'queued',NULL)`); err != nil {
		t.Fatal(err)
	}
	var revisions string
	var kept, fallback bool
	err := tx.QueryRow(ctx, `SELECT
        string_agg(coalesce(context#>>'{workspace_jev,revision}','-'), ',' ORDER BY id),
        bool_or(id=2 AND context->>'kept'='true' AND context#>>'{workspace_jev,timeout_seconds}'='60'),
        bool_or(id=4 AND context#>>'{workspace_jev,source}'='agent_context' AND context#>>'{workspace_jev,timeout_seconds}'='45')
        FROM agent_task_queue`).Scan(&revisions, &kept, &fallback)
	if err != nil || revisions != "-,3,3,0,1,-,4,-" || !kept || !fallback {
		t.Fatalf("revisions=%q kept=%t fallback=%t err=%v", revisions, kept, fallback, err)
	}
}
