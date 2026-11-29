package daemon

import (
	"context"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"golang.org/x/sync/semaphore"
)

// The gate preserves operation/maintenance exclusion while letting disconnected
// readers leave the wait queue without spawning a goroutine or polling a mutex.
type reviewOperationGate struct {
	semaphore *semaphore.Weighted
}

var localReviewOperations = reviewOperationGate{semaphore: semaphore.NewWeighted(1)}

// Bound concurrent Git reads that do not use the review snapshot store.
var workspaceGitMetadataReads = reviewOperationGate{semaphore: semaphore.NewWeighted(4)}

func reviewRequestGate(action string, recursive *bool, snapshotID string) *reviewOperationGate {
	if protocol.IsBoundedWorkspaceFileRead(action, recursive, snapshotID) {
		return nil
	}
	if isSnapshotFreeGitRead(action) {
		return &workspaceGitMetadataReads
	}
	return &localReviewOperations
}

func isSnapshotFreeGitRead(action string) bool {
	switch action {
	case "git_history", "branches", "repositories":
		return true
	default:
		return false
	}
}

func (gate *reviewOperationGate) Lock(ctx context.Context) error {
	return gate.semaphore.Acquire(ctx, 1)
}

func (gate *reviewOperationGate) TryLock() bool {
	return gate.semaphore.TryAcquire(1)
}

func (gate *reviewOperationGate) Unlock() {
	gate.semaphore.Release(1)
}
