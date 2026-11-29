package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const maxWorkspaceHandoffReceiptBytes = 4096

type workspaceHandoffReceipts struct {
	root      string
	mu        sync.Mutex
	nextPrune time.Time
	keepFor   time.Duration
	maxBytes  int64
}

func (s workspaceReceiveScope) receiptName(sessionID string) string {
	return workspaceHandoffReceiptName("file", sessionID, s.workspace, s.runtime, s.actor, s.task, s.resource,
		s.root, s.path, s.relative, s.kind, strconv.FormatBool(s.folder))
}

func (s workspaceGitHandoffScope) receiptName(sessionID string) string {
	b, g := s.binding, s.selection
	return workspaceHandoffReceiptName("git-target", sessionID, b.workspace, b.runtime, b.actor, b.task, b.resource,
		b.root, b.path, b.kind, g.TransferID, g.ProjectID, g.RepositoryID, g.RepoURL, g.BaseOID, g.HeadOID)
}

func workspaceHandoffReceiptName(binding ...string) string {
	// JSON preserves field boundaries, and only the digest is used as a path.
	data, _ := json.Marshal(binding)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]) + ".json"
}

func (d *Daemon) persistWorkspaceHandoffReceipt(name string, receipt any) {
	if d.workspaceHandoffReceipts.root == "" {
		return
	}
	if err := d.workspaceHandoffReceipts.save(name, receipt); err != nil && d.logger != nil {
		d.logger.Warn("workspace handoff receipt storage failed", "error", err)
	}
}

func (s *workspaceHandoffReceipts) save(name string, receipt any) error {
	data, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	if int64(len(data)) > s.sizeLimit() {
		return errors.New("workspace handoff receipt exceeds size limit")
	}
	if err := runtimeproc.PrepareRoot(s.root); err != nil {
		return err
	}
	if err := runtimeproc.PublishReviewArtifact(s.root, name, data); err != nil {
		return err
	}
	if s.keepFor >= 0 {
		return s.prune(time.Now())
	}
	return nil
}

func (s *workspaceHandoffReceipts) sizeLimit() int64 {
	if s.maxBytes > 0 {
		return s.maxBytes
	}
	return maxWorkspaceHandoffReceiptBytes
}

func (s *workspaceHandoffReceipts) read(name string, receipt any) bool {
	if s.root == "" {
		return false
	}
	if info, err := os.Lstat(s.root); err != nil || !info.IsDir() || runtimeproc.PrepareRoot(s.root) != nil {
		return false
	}
	path := filepath.Join(s.root, name)
	before, err := os.Lstat(path)
	limit := s.sizeLimit()
	if err != nil || !before.Mode().IsRegular() || before.Size() > limit {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !os.SameFile(before, info) || runtimeproc.ValidatePrivateArtifact(file) != nil {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	return err == nil && int64(len(data)) <= limit && json.Unmarshal(data, receipt) == nil
}

func (s *workspaceHandoffReceipts) absent(name string) bool {
	_, err := os.Lstat(filepath.Join(s.root, name))
	return errors.Is(err, os.ErrNotExist)
}

func (s *workspaceHandoffReceipts) prune(now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now.Before(s.nextPrune) {
		return nil
	}
	s.nextPrune = now.Add(5 * time.Minute)
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return err
	}
	keep := s.keepFor
	if keep == 0 {
		keep = max(workspaceReceiveTTL, workspaceGitHandoffLifetime) + protocol.WorkspaceHandoffReceiptGrace
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || (!strings.HasSuffix(entry.Name(), ".json") && !strings.HasPrefix(entry.Name(), ".review-artifact-")) {
			continue
		}
		info, err := entry.Info()
		if err == nil && !now.Before(info.ModTime().Add(keep)) {
			err = os.Remove(filepath.Join(s.root, entry.Name()))
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
