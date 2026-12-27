package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
)

func (d *Daemon) sharedWorktreeReportNamespace() string {
	if d.terminalReports == nil {
		return ""
	}
	return d.terminalReports.dir
}

func (d *Daemon) replayPendingWorktreeDeliveries(parent context.Context, retry *reportRetrySchedule) (pending, delivered int) {
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	namespace := d.sharedWorktreeReportNamespace()

	var receipts []execenv.SharedWorktreeDelivery
	var err error
	if d.environmentProcessMode() {
		receipts, err = d.childWorktreeDeliveries(ctx, namespace)
	} else {
		receipts, err = execenv.PendingSharedWorktreeDeliveries(ctx, namespace)
	}
	if err != nil {
		d.logger.Warn("read shared worktree delivery receipts", "error", err)
		pending++
	} else {
		keys := make(map[string]struct{}, len(receipts))
		for _, receipt := range receipts {
			keys["worktree/"+receipt.TaskID] = struct{}{}
		}
		retry.retain("worktree/", keys)
	}
	for i, receipt := range receipts {
		if ctx.Err() != nil {
			// Unattempted receipts stay eligible on the next pass.
			pending += len(receipts) - i
			break
		}
		body := map[string]any{"branch_name": receipt.Branch, "worktree_commit": receipt.Commit, "work_dir": receipt.WorkDir, "no_work": receipt.NoWork}
		key := "worktree/" + receipt.TaskID
		payload, err := json.Marshal(body)
		if err != nil {
			pending++
			d.logger.Warn("encode shared worktree delivery", "task", receipt.TaskID, "error", err)
			continue
		}
		if !retry.ready(key, payload) {
			pending++
			continue
		}
		if err := d.client.postJSON(ctx, fmt.Sprintf("/api/daemon/tasks/%s/worktree-delivery", receipt.TaskID), body, nil); err != nil {
			retry.record(key, payload, true)
			pending++
			d.logger.Warn("shared worktree delivery remains queued", "task", receipt.TaskID, "error", err)
			continue
		}
		var ackErr error
		if d.environmentProcessMode() {
			ackErr = d.ackChildWorktreeDelivery(ctx, receipt)
		} else {
			ackErr = execenv.AcknowledgeSharedWorktreeDelivery(ctx, receipt)
		}
		if ackErr != nil {
			retry.record(key, payload, true)
			pending++
			d.logger.Warn("acknowledge shared worktree delivery", "task", receipt.TaskID, "error", ackErr)
		} else {
			retry.record(key, payload, false)
			delivered++
		}
	}
	return pending, delivered
}

// childWorktreeDeliveries reads settled shared-worktree delivery receipts from
// the environment service, which owns the shared directory cache state. The
// server report (and its auth) stays in the parent; only the receipt read and
// retirement move to the child so a single owner owns the shared directory.
func (d *Daemon) childWorktreeDeliveries(ctx context.Context, namespace string) ([]execenv.SharedWorktreeDelivery, error) {
	child, err := d.ensureEnvironmentProcess(ctx)
	if err != nil {
		return nil, err
	}
	raw, err := child.process.Client.Read(ctx, "worktree-delivery.receipts", marshalRaw(struct {
		Namespace string `json:"namespace"`
	}{namespace}))
	if err != nil {
		return nil, err
	}
	var receipts []execenv.SharedWorktreeDelivery
	if err := json.Unmarshal(raw, &receipts); err != nil {
		return nil, err
	}
	return receipts, nil
}

// ackChildWorktreeDelivery retires a server-accepted receipt through the
// environment service so the exact-generation comparison runs against the
// cache state the child owns.
func (d *Daemon) ackChildWorktreeDelivery(ctx context.Context, receipt execenv.SharedWorktreeDelivery) error {
	child, err := d.ensureEnvironmentProcess(ctx)
	if err != nil {
		return err
	}
	return child.mutation(ctx, "worktree-delivery.ack", receipt, nil)
}
