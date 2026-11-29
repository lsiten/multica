package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/multica-ai/multica/server/internal/runtimeproc"
)

func (d *Daemon) reconcileManagedRuntime(ctx context.Context, root string, scope runtimeproc.Scope) error {
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := runtimeproc.WaitForOwnerRelease(wait, root, scope); err != nil {
		return err
	}
	if err := d.crashDetectAndReconcile(ctx, root, scope, scope.Service); err != nil {
		d.logger.Warn("runtime crash reconciliation skipped; start proceeds", "service", scope.Service, "error", err)
	}
	return nil
}

// crashDetectAndReconcile retires a prior owner with unresolved state that is provably
// dead, so a crashed service's record does not permanently block the split
// process (which would otherwise stay permanently unavailable).
//
// It never retires a live owner. Safety is layered:
//   - a liveness pre-check avoids attempting Reconcile when the prior owner is
//     reachable (Tier 1: the prior instance's own loopback control endpoint);
//   - runtimeproc.Reconcile's owner.lock is the final gate: a live prior owner
//     holds it for its whole lifetime, so Reconcile cannot acquire it and fails
//     instead of retiring a live owner, even if the liveness pre-check is wrong.
//
// Returns nil if the prior owner was retired (or there is no prior record / it
// is already replaceable), or a non-nil error when the prior owner is live or
// its liveness is uncertain.
func (d *Daemon) crashDetectAndReconcile(ctx context.Context, root string, scope runtimeproc.Scope, service string) error {
	previous, err := runtimeproc.InspectRecord(root, scope)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	// A stopped owner is replaceable only if every receipt completed. Shutdown
	// can persist stopped while an interrupted operation still has no result.
	// Preserve those uncertain receipts through the same recovery as a crash.
	if !previous.NeedsReconciliation() {
		return nil
	}
	// Never retire a prior owner while it is reachable:
	// a reachable prior owner is live (or was just confirmed live) and must
	// keep its record. Only an unreachable prior owner may be retired.
	if alive, aerr := runtimeprocLive(ctx, root, previous.Identity); aerr == nil && alive {
		return errors.New("runtime prior owner is live")
	}
	// Unreachable prior owner: attempt to retire it. runtimeproc.Reconcile
	// re-checks via the owner.lock, which a live owner still holds, so a wrong
	// liveness pre-check cannot retire a live owner.
	return runtimeproc.Reconcile(ctx, root, previous.Identity, func(ctx context.Context, _ runtimeproc.Record) (runtimeproc.Reconciliation, error) {
		// Re-verify liveness while holding the reconcile domain lock so a prior
		// owner that came back online cannot be retired mid-reconcile. A live
		// owner still holds the owner.lock, so Reconcile cannot reach here, but
		// this keeps the domain proof real and not a no-op.
		if alive, aerr := runtimeprocLive(ctx, root, previous.Identity); aerr == nil && alive {
			return runtimeproc.Reconciliation{}, errors.New("runtime prior owner became live during reconciliation")
		}
		lock, err := lockMirrorProcessDomain(filepath.Join(root, "reconcile.lock"))
		if err != nil {
			return runtimeproc.Reconciliation{}, err
		}
		inventory, err := json.Marshal(map[string]string{
			"service":     service,
			"instance_id": previous.Identity.InstanceID,
			"reason":      "unreachable_prior_owner",
		})
		if err != nil {
			lock.Close()
			return runtimeproc.Reconciliation{}, err
		}
		return runtimeproc.Reconciliation{Inventory: inventory, Release: lock.Close}, nil
	})
}

// runtimeprocLive reports whether the prior owner named by identity is reachable
// on its own loopback control endpoint. A reachable owner is live; an
// unreachable owner may be dead, but reachability is only a pre-check: the
// owner.lock held by runtimeproc.Reconcile is the final authority.
func runtimeprocLive(ctx context.Context, root string, identity runtimeproc.Identity) (bool, error) {
	// Open authenticates readiness against the prior owner's own record/token;
	// a reachable owner answers, an unreachable one cannot.
	if _, err := runtimeproc.Open(ctx, root, identity); err != nil {
		return false, nil
	}
	return true, nil
}
