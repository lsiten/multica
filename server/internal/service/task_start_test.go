package service

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type startReplayDB struct {
	mockDBTX
	startErr error
	calls    int
}

func (m *startReplayDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.HasPrefix(sql, "-- name: LockChatSessionForTask "):
		return &mockRow{err: pgx.ErrNoRows} // non-chat task
	case strings.HasPrefix(sql, "-- name: LockTaskForExecution "):
		return &mockRow{task: &db.AgentTaskQueue{Status: "dispatched"}}
	case strings.HasPrefix(sql, "-- name: StartAgentTaskWithSupplement "):
		m.calls++
		return &mockRow{err: m.startErr}
	default:
		return &mockRow{err: errors.New("unexpected start query")}
	}
}

func TestStartTaskLegacyDoesNotAcknowledgeReplayOrDatabaseFailure(t *testing.T) {
	for _, want := range []error{pgx.ErrNoRows, errors.New("database unavailable")} {
		store := &startReplayDB{startErr: want}
		svc := &TaskService{Queries: db.New(store)}
		got, err := svc.StartTask(context.Background(), testUUID(1))
		if got != nil || !errors.Is(err, want) || store.calls != 1 {
			t.Fatalf("legacy start: task=%v err=%v transition attempts=%d", got, err, store.calls)
		}
	}
}
