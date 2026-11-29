package handler

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const localReviewRelayCapacity = 64

var errLocalReviewRelayBusy = errors.New("local review relay is busy")

// localReviewRelay retains only active HTTP exchanges. It has no durable queue:
// disconnects remove unclaimed operations and late results are discarded.
// Mutating operations must recover from receipts on the owning runtime.
type localReviewRelay struct {
	handoffStatusReads workspaceHandoffStatusReads
	mu                 sync.Mutex
	sequence           uint64
	pending            map[string]*localReviewExchange
	testDeviceWaits    map[string]int
	deviceReleases     map[pgtype.UUID]*deviceReleaseWaiters
	mobilePreviews     map[mobilePreviewScope]*taskOperationPreview
	signals            *localReviewSignals
}

func (relay *localReviewRelay) beginTestDeviceWait(taskID string) func() {
	relay.mu.Lock()
	if relay.testDeviceWaits == nil {
		relay.testDeviceWaits = make(map[string]int)
	}
	relay.testDeviceWaits[taskID]++
	relay.mu.Unlock()
	return func() {
		relay.mu.Lock()
		defer relay.mu.Unlock()
		if relay.testDeviceWaits[taskID] <= 1 {
			delete(relay.testDeviceWaits, taskID)
		} else {
			relay.testDeviceWaits[taskID]--
		}
	}
}

type localReviewExchange struct {
	command       protocol.LocalReviewCommand
	sequence      uint64
	claimed       bool
	completed     bool
	response      chan protocol.LocalReviewResult
	signal        *localReviewSignalExchange
	preview       *protocol.E2EPreviewFrame
	previewStep   *protocol.E2EActiveStep
	previewUntil  time.Time
	previewDevice *testDevicePreviewPermission
}

func (h *Handler) enqueueLocalReview(ctx context.Context, command protocol.LocalReviewCommand) (*localReviewExchange, error) {
	relay := h.localReviewRelay
	var exchange *localReviewExchange
	var err error
	if relay.signals != nil && isSharedWorkspaceRelayCommand(command) {
		exchange, err = relay.signals.enqueue(ctx, command)
	} else {
		exchange, err = relay.enqueue(command)
	}
	if err != nil {
		return nil, err
	}
	h.requestDaemonPendingWork(command.RuntimeID, protocol.PendingWorkKindLocalReview)
	return exchange, nil
}

func (relay *localReviewRelay) enqueue(command protocol.LocalReviewCommand) (*localReviewExchange, error) {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	if len(relay.pending) >= localReviewRelayCapacity {
		return nil, errLocalReviewRelayBusy
	}
	if relay.pending == nil {
		relay.pending = make(map[string]*localReviewExchange)
	}
	stampLocalReviewClaim(&command)
	if relay.pending[command.ID] != nil {
		return nil, errLocalReviewRelayBusy
	}
	command.CancellationSupported = true
	relay.sequence++
	exchange := &localReviewExchange{command: command, sequence: relay.sequence, response: make(chan protocol.LocalReviewResult, 1)}
	relay.pending[command.ID] = exchange
	return exchange, nil
}

func stampLocalReviewClaim(command *protocol.LocalReviewCommand) {
	// A durable atomic move has an expected receipt claim in its admission.
	if command.Action == protocol.WorkspaceLocalHandoffCopy && command.WorkspaceLocalHandoff != nil &&
		command.WorkspaceLocalHandoff.AttemptAtomicMove && command.ID != "" && command.ClaimToken != "" {
		return
	}
	command.ID, command.ClaimToken = randomID(), randomID()
}

func (relay *localReviewRelay) wait(ctx context.Context, exchange *localReviewExchange) (protocol.LocalReviewResult, error) {
	if exchange.signal != nil {
		return exchange.signal.wait(ctx, exchange.command)
	}
	defer func() {
		relay.mu.Lock()
		defer relay.mu.Unlock()
		delete(relay.pending, exchange.command.ID)
	}()
	select {
	case <-ctx.Done():
		return protocol.LocalReviewResult{}, ctx.Err()
	case result := <-exchange.response:
		return result, nil
	}
}

func (relay *localReviewRelay) claim(workspaceID, runtimeID string) protocol.LocalReviewClaim {
	return relay.claimNext(workspaceID, runtimeID, "", false)
}

func (relay *localReviewRelay) claimNext(workspaceID, runtimeID, instance string, fileReadsOnly bool) protocol.LocalReviewClaim {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	var oldest *localReviewExchange
	pending := 0
	for _, exchange := range relay.pending {
		if exchange.claimed || exchange.command.WorkspaceID != workspaceID || exchange.command.RuntimeID != runtimeID {
			continue
		}
		if owner := exchange.command.RelayInstance(); owner != "" && owner != instance {
			continue
		}
		if instance == "" && exchange.command.RequiresRelayInstance() {
			continue
		}
		pending++
		if oldest == nil || exchange.sequence < oldest.sequence {
			oldest = exchange
		}
	}
	if oldest == nil {
		return protocol.LocalReviewClaim{}
	}
	if fileReadsOnly && !oldest.command.IsWorkspaceFileRelayRead() {
		return protocol.LocalReviewClaim{HasMore: true}
	}
	oldest.claimed = true
	command := oldest.command
	return protocol.LocalReviewClaim{Command: &command, HasMore: pending > 1}
}

func (relay *localReviewRelay) complete(workspaceID, runtimeID, commandID string, result protocol.LocalReviewResult) bool {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	exchange := relay.pending[commandID]
	if exchange == nil || !exchange.claimed || exchange.command.WorkspaceID != workspaceID || exchange.command.RuntimeID != runtimeID || exchange.command.ClaimToken != result.ClaimToken {
		return false
	}
	if !exchange.completed {
		exchange.completed = true
		exchange.response <- result
	}
	return true
}
