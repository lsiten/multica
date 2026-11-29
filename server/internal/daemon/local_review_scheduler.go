package daemon

import (
	"context"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	localReviewPollInterval       = 5 * time.Second
	localReviewClaimBatch         = 8
	localReviewConcurrentRuntimes = 4
)

func (d *Daemon) wakeLocalReview(runtimeID string) {
	if d.localReviewWake == nil {
		return
	}
	d.localReviewWakeRuntimes.Store(runtimeID, struct{}{})
	select {
	case d.localReviewWake <- struct{}{}:
	default:
	}
}

func (d *Daemon) localReviewLoop(ctx context.Context) {
	ticker := time.NewTicker(localReviewPollInterval)
	defer ticker.Stop()
	var workers sync.WaitGroup
	defer workers.Wait()

	// A stalled claim or result report occupies only its own runtime slot.
	// The buffer can receive every active worker's completion during shutdown.
	active := make(map[string]chan struct{}, localReviewConcurrentRuntimes)
	completed := make(chan string, localReviewConcurrentRuntimes)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			for _, runtimeID := range d.allRuntimeIDs() {
				d.localReviewWakeRuntimes.Store(runtimeID, struct{}{})
			}
		case <-d.localReviewWake:
		case runtimeID := <-completed:
			delete(active, runtimeID)
		}
		d.localReviewWakeRuntimes.Range(func(key, _ any) bool {
			if ctx.Err() != nil {
				return false
			}
			runtimeID, ok := key.(string)
			if !ok {
				return true
			}
			if wake, running := active[runtimeID]; running {
				select {
				case wake <- struct{}{}:
				default:
				}
				return true
			}
			if len(active) >= localReviewConcurrentRuntimes {
				return true
			}
			if _, pending := d.localReviewWakeRuntimes.LoadAndDelete(runtimeID); !pending {
				return true
			}
			wake := make(chan struct{}, 1)
			active[runtimeID] = wake
			workers.Go(func() {
				d.claimLocalReviews(ctx, runtimeID, wake)
				completed <- runtimeID
			})
			return true
		})
	}
}

func (d *Daemon) claimLocalReviews(ctx context.Context, runtimeID string, wake <-chan struct{}) {
	var gitDone <-chan struct{}
	defer func() {
		if gitDone != nil {
			<-gitDone
		}
	}()
	for {
		var retryAfterGit bool
		gitDone, retryAfterGit = d.claimLocalReviewBatch(ctx, runtimeID, gitDone)
		if gitDone == nil || !d.waitForReviewWake(ctx, runtimeID, wake, gitDone, retryAfterGit) {
			return
		}
	}
}

func (d *Daemon) waitForReviewWake(ctx context.Context, runtimeID string, wake, gitDone <-chan struct{}, retryAfterGit bool) bool {
	for {
		select {
		case <-ctx.Done():
			return false
		case <-gitDone:
			return retryAfterGit
		case <-wake:
			// Retain the marker until the worker consumes it, so a wake
			// racing with worker exit is available to the next worker.
			if _, pending := d.localReviewWakeRuntimes.LoadAndDelete(runtimeID); pending {
				return true
			}
		}
	}
}

func (d *Daemon) claimLocalReviewBatch(ctx context.Context, runtimeID string, gitDone <-chan struct{}) (<-chan struct{}, bool) {
	base := "/api/daemon/runtimes/" + runtimeID + "/local-reviews/relay"
	for range localReviewClaimBatch {
		if ctx.Err() != nil {
			return gitDone, false
		}
		var claim protocol.LocalReviewClaim
		endpoint := base + "/claim"
		if gitDone != nil {
			select {
			case <-gitDone:
				gitDone = nil
			default:
				endpoint = base + "/claim-file-reads"
			}
		}
		request := protocol.LocalReviewClaimRequest{InstanceToken: d.client.localReviewInstanceToken}
		if err := d.client.postJSON(ctx, endpoint, request, &claim); err != nil || claim.Command == nil {
			return gitDone, gitDone != nil
		}
		command := *claim.Command
		if command.RuntimeID != runtimeID {
			d.logger.Warn("local review command runtime mismatch")
			return gitDone, false
		}
		if gitDone != nil && !command.IsWorkspaceFileRelayRead() {
			d.logger.Warn("non-file command returned for workspace file read claim")
			return gitDone, false
		}
		switch {
		case command.Environment != nil && isSandboxExecutionCommand(command.Environment.Action):
			go d.runSandboxReviewCommand(ctx, base, command)
		case isLocalReviewGitRead(command):
			done := make(chan struct{})
			gitDone = done
			go func() {
				defer close(done)
				d.executeClaimedReview(ctx, base, command)
			}()
		default:
			d.executeClaimedReview(ctx, base, command)
		}
		if !claim.HasMore {
			return gitDone, false
		}
	}
	d.wakeLocalReview(runtimeID)
	return gitDone, false
}

func isLocalReviewGitRead(command protocol.LocalReviewCommand) bool {
	if command.Environment != nil {
		return false
	}
	switch command.Action {
	case "git_history", "git_manifest", "branches", "repositories", "index":
		return true
	default:
		return false
	}
}

func (d *Daemon) executeClaimedReview(ctx context.Context, base string, command protocol.LocalReviewCommand) {
	result, report := d.runClaimedReview(ctx, command)
	if report {
		d.reportLocalReview(ctx, base+"/"+command.ID+"/result", command.ID, result)
	}
}
