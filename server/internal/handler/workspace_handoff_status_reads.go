package handler

import (
	"context"
	"sync"
	"time"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Below the clients' normal status cadence, so only nearby observers share a sample.
const handoffProgressReuseWindow = 500 * time.Millisecond
const maxHandoffProgressReuseEntries = 128

type workspaceHandoffStatusKey struct {
	db.GetWorkspaceHandoffParams
	session string
}

type workspaceHandoffStatusResult struct {
	row      db.WorkspaceHandoff
	progress protocol.WorkspaceTransferProgress
	err      error
}

type workspaceHandoffStatusFlight struct {
	done       chan struct{}
	cancel     context.CancelFunc
	waiters    int
	result     workspaceHandoffStatusResult
	reuseUntil time.Time
}

type workspaceHandoffStatusReads struct {
	mu      sync.Mutex
	flights map[workspaceHandoffStatusKey]*workspaceHandoffStatusFlight
}

func (r *workspaceHandoffStatusReads) read(ctx context.Context, key workspaceHandoffStatusKey, probe func(context.Context) workspaceHandoffStatusResult) workspaceHandoffStatusResult {
	if err := ctx.Err(); err != nil {
		return workspaceHandoffStatusResult{err: err}
	}
	r.mu.Lock()
	flight := r.flights[key]
	if flight != nil && !flight.reuseUntil.IsZero() {
		if time.Now().Before(flight.reuseUntil) {
			result := flight.result
			r.mu.Unlock()
			return result
		}
		flight = nil
	}
	if flight == nil {
		if r.flights == nil {
			r.flights = make(map[workspaceHandoffStatusKey]*workspaceHandoffStatusFlight)
		}
		// Any remaining caller can use the result after the first disconnects.
		run, cancel := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
		flight = &workspaceHandoffStatusFlight{done: make(chan struct{}), cancel: cancel}
		r.flights[key] = flight
		go func() {
			defer cancel()
			flight.result = probe(run)
			r.mu.Lock()
			if r.flights[key] == flight {
				if flight.result.reusableProgress() && len(r.flights) <= maxHandoffProgressReuseEntries {
					flight.reuseUntil = time.Now().Add(handoffProgressReuseWindow)
					time.AfterFunc(handoffProgressReuseWindow, func() {
						r.mu.Lock()
						defer r.mu.Unlock()
						if r.flights[key] == flight {
							delete(r.flights, key)
						}
					})
				} else {
					delete(r.flights, key)
				}
			}
			close(flight.done)
			r.mu.Unlock()
		}()
	}
	flight.waiters++
	r.mu.Unlock()

	select {
	case <-flight.done:
		return flight.result
	case <-ctx.Done():
		r.mu.Lock()
		flight.waiters--
		if flight.waiters == 0 && r.flights[key] == flight {
			delete(r.flights, key)
			flight.cancel()
		}
		r.mu.Unlock()
		return workspaceHandoffStatusResult{err: ctx.Err()}
	}
}

func (r workspaceHandoffStatusResult) reusableProgress() bool {
	return r.err == nil && r.row.State == workspaceHandoffReceiving && r.progress.Valid() &&
		r.progress.ReceivedBytes > 0 && r.progress.ReceivedBytes < r.progress.TotalBytes
}

func (h *Handler) syncHandoffStatus(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides, cancel bool,
	reconcile func(context.Context, db.WorkspaceHandoff, workspaceHandoffSync) (db.WorkspaceHandoff, error),
) workspaceHandoffStatusResult {
	probe := func(ctx context.Context) workspaceHandoffStatusResult {
		var result workspaceHandoffStatusResult
		result.row, result.err = reconcile(ctx, row, workspaceHandoffSync{sides: sides, cancel: cancel, progress: &result.progress})
		return result
	}
	if !cancel && !sides.destinationOffline && row.State == workspaceHandoffReceiving {
		key := workspaceHandoffStatusKey{
			GetWorkspaceHandoffParams: db.GetWorkspaceHandoffParams{WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID},
			session:                   row.DestinationSession,
		}
		return h.localReviewRelay.handoffStatusReads.read(ctx, key, probe)
	}
	return probe(ctx)
}
