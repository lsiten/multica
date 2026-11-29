package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceReceiveJournal struct {
	staging, publication workspaceHandoffReceipts
}

type workspaceReceiveStageRecord struct {
	workspaceReceiveStaging
	SessionID string
	Binding   workspaceReceiveJournalBinding
}

type workspaceReceiveJournalBinding struct {
	Workspace, Runtime, Actor, Task, Resource string
	Root, Path, Relative, Kind                string
	Folder                                    bool
}

func (s workspaceReceiveScope) journalBinding() workspaceReceiveJournalBinding {
	return workspaceReceiveJournalBinding{
		Workspace: s.workspace, Runtime: s.runtime, Actor: s.actor, Task: s.task, Resource: s.resource,
		Root: s.root, Path: s.path, Relative: s.relative, Kind: s.kind, Folder: s.folder,
	}
}

func (b workspaceReceiveJournalBinding) scope() workspaceReceiveScope {
	return workspaceReceiveScope{
		workspace: b.Workspace, runtime: b.Runtime, actor: b.Actor, task: b.Task, resource: b.Resource,
		root: b.Root, path: b.Path, relative: b.Relative, kind: b.Kind, folder: b.Folder,
	}
}

func (j *workspaceReceiveJournal) forgetStage(name string) {
	if j.staging.root != "" {
		_ = os.Remove(filepath.Join(j.staging.root, name))
	}
}

func (d *Daemon) workspaceReceiveReclaimLoop(ctx context.Context) {
	d.reclaimWorkspaceReceiveJournal(ctx)
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			d.reclaimWorkspaceReceiveJournal(ctx)
		}
	}
}

func (d *Daemon) reclaimWorkspaceReceiveJournal(ctx context.Context) {
	journal := &d.workspaceReceiveJournal
	scanWorkspaceReceiveJournal(ctx, &journal.staging, func(name string) {
		var entry workspaceReceiveStageRecord
		if !journal.staging.read(name, &entry) || !d.workspaceReceivePreviousOwner(entry.Owner) {
			return
		}
		scope := entry.Binding.scope()
		if entry.SessionID == "" || scope.receiptName(entry.SessionID) != name ||
			!d.environmentRuntimeOwnedHere(scope.runtimeScope()) {
			return
		}
		check, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		d.recoverWorkspaceReceive(check, scope, entry.SessionID, workspaceReceiveRecoverBackground)
	})
	scanWorkspaceReceiveJournal(ctx, &journal.publication, func(name string) {
		var entry workspaceReceivePublication
		if journal.staging.absent(name) && journal.publication.read(name, &entry) && !time.Now().Before(entry.ExpiresAt) {
			_ = os.Remove(filepath.Join(journal.publication.root, name))
		}
	})
}

func scanWorkspaceReceiveJournal(ctx context.Context, records *workspaceHandoffReceipts, visit func(string)) {
	if records.root == "" {
		return
	}
	info, err := os.Lstat(records.root)
	if err != nil || !info.IsDir() || runtimeproc.PrepareRoot(records.root) != nil {
		return
	}
	dir, err := os.Open(records.root)
	if err != nil {
		return
	}
	defer dir.Close()
	for ctx.Err() == nil {
		entries, readErr := dir.ReadDir(64)
		for _, entry := range entries {
			if ctx.Err() != nil {
				return
			}
			key, ok := strings.CutSuffix(entry.Name(), ".json")
			if entry.Type().IsRegular() && ok && len(key) == 64 &&
				protocol.ValidLocalReviewRoutingKey(key[:32]) && protocol.ValidLocalReviewRoutingKey(key[32:]) {
				visit(entry.Name())
			}
		}
		if readErr != nil || len(entries) == 0 {
			return
		}
	}
}
