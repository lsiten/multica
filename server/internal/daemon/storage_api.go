package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/internal/util"
)

const storageReportCacheTTL = 15 * time.Second

type storageReportCache struct {
	mu          sync.Mutex
	report      DiskUsageReport
	withGit     bool
	generatedAt time.Time
}

// StorageReportOptions controls how BuildStorageReport computes the report.
type StorageReportOptions struct {
	IncludeGit bool
	Refresh    bool
}

// StorageCleanRequest defines a targeted or batch storage cleanup action
// invoked by the Desktop Storage management panel over localhost.
type StorageCleanRequest struct {
	// Mode selects the cleanup operation:
	//   - "safe_gc": run safe GC (reuses RunManualGC; supports dry_run preview)
	//   - "artifacts": remove regenerable build artifacts inside TargetPaths
	//   - "delete": remove whole task directories in TargetPaths (refuses active
	//     or dirty/unpushed dirs unless Force is true for dirty/unpushed)
	//   - "repo_cache": remove unreferenced bare repo caches in TargetPaths
	//   - "trash": drain `.gc-trash/` and prune eligible orphan Claude sessions
	Mode        string   `json:"mode"`
	TargetPaths []string `json:"target_paths,omitempty"`
	Force       bool     `json:"force,omitempty"`
	DryRun      bool     `json:"dry_run,omitempty"`
}

// StorageCleanItemResult reports the outcome for a single targeted path.
type StorageCleanItemResult struct {
	Path           string `json:"path"`
	Action         string `json:"action"`
	Reason         string `json:"reason,omitempty"`
	BytesReclaimed int64  `json:"bytes_reclaimed"`
	Removed        bool   `json:"removed"`
	Error          string `json:"error,omitempty"`
}

// StorageCleanResponse is returned by POST /storage/clean.
type StorageCleanResponse struct {
	Mode                string                   `json:"mode"`
	DryRun              bool                     `json:"dry_run"`
	Items               []StorageCleanItemResult `json:"items"`
	TotalItems          int                      `json:"total_items"`
	TotalBytesReclaimed int64                    `json:"total_bytes_reclaimed"`
	Skipped             int                      `json:"skipped"`
	Errors              []string                 `json:"errors,omitempty"`
}

// BuildStorageReport scans local workspace storage and enriches each task with
// active-task protection and (optionally) Git working-tree state.
func (d *Daemon) BuildStorageReport(ctx context.Context, opts StorageReportOptions) (DiskUsageReport, error) {
	if !opts.Refresh {
		d.storageCache.mu.Lock()
		fresh := !d.storageCache.generatedAt.IsZero() &&
			time.Since(d.storageCache.generatedAt) < storageReportCacheTTL &&
			(!opts.IncludeGit || d.storageCache.withGit)
		if fresh {
			cached := d.storageCache.report
			d.storageCache.mu.Unlock()
			return cached, nil
		}
		d.storageCache.mu.Unlock()
	}

	report, err := ScanDiskUsage(d.cfg.WorkspacesRoot, d.cfg.GCArtifactPatterns)
	if err != nil {
		return report, err
	}
	report.MaxBytes = d.cfg.GCMaxBytes

	activeRoots := d.activeEnvRootsSnapshot()

	var safeReclaimable int64
	for i := range report.Tasks {
		t := &report.Tasks[i]
		if d.isActiveEnvRoot(t.Path) {
			t.IsActive = true
			t.GitState = "running"
			t.ProtectionReason = "running_task"
			t.SafeToDelete = false
			continue
		}
		if d.environments != nil && d.environments.servesFrom(t.Path) {
			t.IsActive = true
			t.GitState = "running"
			t.ProtectionReason = "active_env"
			t.SafeToDelete = false
			continue
		}

		if _, ownerErr := d.gcTaskDirOwner(t.Path); ownerErr != nil {
			t.ProtectionReason = "unowned_directory"
			t.GitState = "unknown"
			t.SafeToDelete = false
			continue
		}
		if reason, _ := sharedTaskStorageProtection(ctx, t.Path, true); reason != "" {
			t.ProtectionReason = reason
			t.GitState = "unknown"
			t.IsActive = reason == "active_task_protected"
			t.SafeToDelete = false
			continue
		}

		if opts.IncludeGit {
			t.GitState, t.ProtectionReason, t.SafeToDelete = classifyTaskStorageSafety(ctx, t.Path)
		} else {
			t.GitState = "unknown"
			t.SafeToDelete = false
		}

		if t.SafeToDelete {
			safeReclaimable += t.ReclaimableBytes
		} else {
			safeReclaimable += t.ArtifactReclaimableBytes
		}
	}

	// Include unreferenced repo caches, pending trash, and eligible orphan
	// Claude transcripts in SafeReclaimableBytes.
	if opts.IncludeGit {
		report.VerifyRepoCaches(ctx)
	}
	for _, rc := range report.RepoCaches {
		if rc.SafeToRemove {
			safeReclaimable += rc.PhysicalBytes
		}
	}
	claudeDir := resolveDefaultClaudeConfigDir()
	if claudeDir != "" && d.cfg.GCClaudeSessionTTL > 0 {
		report.OrphanSessionCount, report.OrphanSessionBytes = MeasureClaudeOrphanSessions(
			ctx,
			claudeDir,
			d.cfg.WorkspacesRoot,
			activeRoots,
			d.cfg.GCClaudeSessionTTL,
			DefaultGCClaudeSessionGrace,
			time.Now(),
		)
	}
	report.SafeReclaimableBytes = safeReclaimable + report.TrashSizeBytes + report.OrphanSessionBytes

	d.storageCache.mu.Lock()
	d.storageCache.report = report
	d.storageCache.withGit = opts.IncludeGit
	d.storageCache.generatedAt = time.Now()
	d.storageCache.mu.Unlock()

	return report, nil
}

func (d *Daemon) invalidateStorageCache() {
	d.storageCache.mu.Lock()
	d.storageCache.generatedAt = time.Time{}
	d.storageCache.mu.Unlock()
}

func sharedTaskStorageProtection(ctx context.Context, taskDir string, dryRun bool) (reason, message string) {
	if reserved, err := execenv.PhysicalRootReserved(taskDir); err != nil {
		return "shared_state_unavailable", "cannot verify physical root reservation"
	} else if reserved {
		return "pending_finish", "physical root handoff is pending"
	}
	if dryRun {
		if busy, err := execenv.EnvRootInUse(taskDir); err != nil {
			return "shared_state_unavailable", "cannot verify task directory lock"
		} else if busy {
			return "active_task_protected", "task directory is in use"
		}
	}
	state, err := execenv.SharedDirectoryCleanupState(ctx, filepath.Join(taskDir, "worktree"), dryRun)
	if err != nil {
		return "shared_state_unavailable", "cannot verify shared worktree state"
	}
	switch state {
	case execenv.SharedDirectoryIdle:
		return "", ""
	case execenv.SharedDirectoryPendingDelivery:
		return "pending_delivery", "shared worktree has a pending delivery"
	case execenv.SharedDirectoryPendingFinish:
		return "pending_finish", "shared worktree is awaiting finish reconciliation"
	default:
		return "active_task_protected", "shared worktree is still in use"
	}
}

func classifyTaskStorageSafety(ctx context.Context, taskDir string) (gitState string, protectionReason string, safeToDelete bool) {
	repos := inspectTaskWorkdir(ctx, taskDir)
	checkouts := append(repos.checkouts, repos.others...)
	if repos.incomplete {
		checkouts = append(checkouts, workdirCheckoutInfo{State: checkoutStateUnknown})
	}
	// Also inspect local_directory worktree if present.
	wtPath := filepath.Join(taskDir, "worktree")
	if info, err := os.Lstat(wtPath); err == nil && info.Mode()&linkedDirModes == 0 && info.IsDir() {
		if _, gitErr := os.Lstat(filepath.Join(wtPath, ".git")); gitErr == nil {
			checkouts = append(checkouts, workdirCheckoutInfo{
				Path:  wtPath,
				State: inspectCheckoutGitState(ctx, wtPath),
			})
		}
	}

	if len(checkouts) == 0 {
		return "no_repo", "", true
	}

	worst := checkoutStateUnchanged
	for _, c := range checkouts {
		switch c.State {
		case checkoutStateDirty:
			return "dirty", "uncommitted_changes", false
		case checkoutStateUnpushed:
			if worst != checkoutStateDirty {
				worst = checkoutStateUnpushed
			}
		case checkoutStateUnknown:
			if worst != checkoutStateDirty && worst != checkoutStateUnpushed {
				worst = checkoutStateUnknown
			}
		case checkoutStatePushedUnmerged:
			if worst == checkoutStateUnchanged || worst == checkoutStateMerged {
				worst = checkoutStatePushedUnmerged
			}
		case checkoutStateMerged:
			if worst == checkoutStateUnchanged {
				worst = checkoutStateMerged
			}
		}
	}

	switch worst {
	case checkoutStateUnpushed:
		return "unpushed", "unpushed_commits", false
	case checkoutStateUnknown:
		return "unknown", "git_state_unknown", false
	case checkoutStatePushedUnmerged:
		return "pushed_unmerged", "", true
	case checkoutStateMerged:
		return "merged", "", true
	default:
		return "unchanged", "", true
	}
}

// CleanStorage executes targeted or batch storage cleanup requests safely.
func (d *Daemon) CleanStorage(ctx context.Context, req StorageCleanRequest) (StorageCleanResponse, error) {
	resp := StorageCleanResponse{
		Mode:   req.Mode,
		DryRun: req.DryRun,
		Items:  []StorageCleanItemResult{},
	}

	switch req.Mode {
	case "safe_gc":
		gcReport := d.RunManualGC(ctx, ManualGCOptions{DryRun: req.DryRun})
		resp.TotalItems = gcReport.TotalItems
		resp.TotalBytesReclaimed = gcReport.TotalBytesReclaimed
		resp.Skipped = gcReport.SkippedActive
		resp.Errors = gcReport.Errors
		for _, item := range gcReport.Items {
			resp.Items = append(resp.Items, StorageCleanItemResult{
				Path:           item.Path,
				Action:         item.Action,
				Reason:         item.Reason,
				BytesReclaimed: item.Bytes,
				Removed:        !req.DryRun,
			})
		}
		if !req.DryRun {
			d.invalidateStorageCache()
		}
		return resp, nil

	case "artifacts", "delete":
		d.gcMu.Lock()
		defer d.gcMu.Unlock()
		for _, rawPath := range req.TargetPaths {
			item := d.cleanSingleTaskPath(ctx, rawPath, req.Mode, req.Force, req.DryRun)
			resp.Items = append(resp.Items, item)
			if item.Error != "" {
				resp.Errors = append(resp.Errors, item.Error)
				resp.Skipped++
				continue
			}
			if item.Removed || req.DryRun {
				resp.TotalItems++
				resp.TotalBytesReclaimed += item.BytesReclaimed
			} else {
				resp.Skipped++
			}
		}
		if !req.DryRun {
			d.invalidateStorageCache()
		}
		return resp, nil

	case "repo_cache":
		d.gcMu.Lock()
		defer d.gcMu.Unlock()
		for _, rawPath := range req.TargetPaths {
			item := d.cleanSingleRepoCache(ctx, rawPath, req.DryRun)
			resp.Items = append(resp.Items, item)
			if item.Error != "" {
				resp.Errors = append(resp.Errors, item.Error)
				resp.Skipped++
				continue
			}
			if item.Removed || req.DryRun {
				resp.TotalItems++
				resp.TotalBytesReclaimed += item.BytesReclaimed
			} else {
				resp.Skipped++
			}
		}
		if !req.DryRun {
			d.invalidateStorageCache()
		}
		return resp, nil

	case "trash":
		d.gcMu.Lock()
		defer d.gcMu.Unlock()
		if d.trash != nil {
			trashCount, trashBytes := d.trash.Stats()
			if !req.DryRun && trashCount > 0 {
				removed, _ := d.trash.DrainOnce(ctx)
				if removed > 0 {
					resp.Items = append(resp.Items, StorageCleanItemResult{
						Path:           d.trash.trashDir(),
						Action:         "drain_trash",
						BytesReclaimed: trashBytes,
						Removed:        true,
					})
					resp.TotalItems += removed
					resp.TotalBytesReclaimed += trashBytes
				}
			} else if req.DryRun && trashCount > 0 {
				resp.Items = append(resp.Items, StorageCleanItemResult{
					Path:           d.trash.trashDir(),
					Action:         "drain_trash",
					BytesReclaimed: trashBytes,
				})
				resp.TotalItems += trashCount
				resp.TotalBytesReclaimed += trashBytes
			}
		}
		claudeDir := resolveDefaultClaudeConfigDir()
		if claudeDir != "" && d.cfg.GCClaudeSessionTTL > 0 {
			if req.DryRun {
				c, b := MeasureClaudeOrphanSessions(ctx, claudeDir, d.cfg.WorkspacesRoot, d.activeEnvRootsSnapshot(), d.cfg.GCClaudeSessionTTL, DefaultGCClaudeSessionGrace, time.Now())
				if c > 0 {
					resp.Items = append(resp.Items, StorageCleanItemResult{
						Path:           filepath.Join(claudeDir, "projects"),
						Action:         "prune_claude_sessions",
						BytesReclaimed: b,
					})
					resp.TotalItems += c
					resp.TotalBytesReclaimed += b
				}
			} else {
				c, b := PruneClaudeOrphanSessions(ctx, claudeDir, d.cfg.WorkspacesRoot, d.activeEnvRootsSnapshot(), d.cfg.GCClaudeSessionTTL, DefaultGCClaudeSessionGrace, time.Now(), claudeOrphanSweepMaxPerCycle, d.logger)
				if c > 0 {
					resp.Items = append(resp.Items, StorageCleanItemResult{
						Path:           filepath.Join(claudeDir, "projects"),
						Action:         "prune_claude_sessions",
						BytesReclaimed: b,
						Removed:        true,
					})
					resp.TotalItems += c
					resp.TotalBytesReclaimed += b
				}
			}
		}
		if !req.DryRun {
			d.invalidateStorageCache()
		}
		return resp, nil

	default:
		return resp, fmt.Errorf("unsupported clean mode %q", req.Mode)
	}
}

// reserveStorageCleanup gives manual and quota cleanup the same cross-process
// exclusion as scheduled GC. A preview checks existing locks without claiming
// the directory or recovering an interrupted writer.
func (d *Daemon) reserveStorageCleanup(ctx context.Context, taskDir string, dryRun bool) (release func(), reason, message string) {
	if d.isActiveEnvRoot(taskDir) || (d.environments != nil && d.environments.servesFrom(taskDir)) {
		return nil, "active_task_protected", "task or local environment is still running"
	}
	if _, err := d.gcTaskDirOwner(taskDir); err != nil {
		return nil, "unowned_directory", "cannot verify task directory ownership: " + err.Error()
	}
	if reason, message := sharedTaskStorageProtection(ctx, taskDir, dryRun); reason != "" {
		return nil, reason, message
	}
	if dryRun {
		return func() {}, "", ""
	}
	unreserve, ok := d.reserveEnvRootForGC(taskDir)
	if !ok {
		return nil, "active_task_protected", "task directory is busy"
	}
	unlock, err := d.lockGCTaskDirectory(taskDir)
	if err != nil {
		unreserve()
		return nil, "active_task_protected", err.Error()
	}
	release = func() { unlock(); unreserve() }
	if d.environments != nil && d.environments.servesFrom(taskDir) {
		release()
		return nil, "active_task_protected", "local environment started serving from directory"
	}
	if _, err := d.gcTaskDirOwner(taskDir); err != nil {
		release()
		return nil, "unowned_directory", "cannot verify task directory ownership: " + err.Error()
	}
	return release, "", ""
}

func (d *Daemon) cleanSingleTaskPath(ctx context.Context, rawPath, mode string, force, dryRun bool) StorageCleanItemResult {
	res := StorageCleanItemResult{Path: rawPath, Action: mode}
	taskDir, err := validateContainedDir(d.cfg.WorkspacesRoot, rawPath, 2)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	res.Path = taskDir

	release, reason, message := d.reserveStorageCleanup(ctx, taskDir, dryRun)
	if release == nil {
		res.Reason, res.Error = reason, message
		return res
	}
	defer release()
	if mode == "artifacts" {
		patterns := d.cfg.GCArtifactPatterns
		if meta, err := execenv.ReadGCMeta(taskDir); err == nil && meta.LocalDirectory {
			patterns = nil
		}
		matcher := newArtifactMatcher(patterns, execenv.ManagedReclaimableArtifactSubpaths())
		removed, bytes, _, _, _ := d.sweepTaskArtifactsWithMode(ctx, taskDir, matcher, dryRun)
		res.BytesReclaimed = bytes
		res.Removed = !dryRun && removed > 0
		return res
	}

	gitState, protReason, safe := classifyTaskStorageSafety(ctx, taskDir)
	canOverride := gitState == "dirty" || gitState == "unpushed"
	if !safe && !canOverride {
		res.Reason = protReason
		res.Error = "cannot verify the Git state of this task directory"
		return res
	}
	if !safe && !force {
		res.Reason = protReason
		res.Error = fmt.Sprintf("refusing to delete task directory with git state %q without force=true", gitState)
		return res
	}
	if dryRun {
		res.BytesReclaimed = physicalReclaimableDirBytes(taskDir)
		res.Reason = gitState
		return res
	}
	clean := d.cleanTaskDir
	if force && !safe {
		clean = d.removeTaskDir
	}
	bytesReclaimed, removed := clean(taskDir)
	res.BytesReclaimed = bytesReclaimed
	res.Removed = removed
	res.Reason = gitState
	if !removed {
		res.Error = "failed to remove task directory"
	}
	return res
}

// VerifyRepoCaches keeps the fast filesystem scan Git-free. A cache with no
// checkouts can still hold the last copy of a branch or tag.
func (report *DiskUsageReport) VerifyRepoCaches(ctx context.Context) {
	for i := range report.RepoCaches {
		item := &report.RepoCaches[i]
		item.SafeToRemove = item.WorktreeCount == 0 && repoCacheProtection(ctx, item.Path) == ""
	}
}

func repoCacheProtection(ctx context.Context, path string) string {
	if strings.HasSuffix(filepath.Base(path), ".shared") || !isBareRepo(path) {
		return "not_bare_repo"
	}
	count, err := linkedWorktreeCountContext(ctx, path)
	if err != nil {
		return "git_state_unknown"
	}
	if count > 0 {
		return "active_worktrees"
	}
	published, err := repoCachePublished(ctx, path)
	if err != nil {
		return "git_state_unknown"
	}
	if !published {
		return "unpublished_refs"
	}
	return ""
}

// Use the same spelling as Sync and CreateWorktree for the cache lock. The
// controller may name the service's canonical root through a platform alias.
func storageRepoPath(workspacesRoot, target string) (string, error) {
	if !filepath.IsAbs(workspacesRoot) {
		return "", errors.New("absolute workspaces root required")
	}
	path, err := validateContainedDir(filepath.Join(workspacesRoot, reposDirName), target, 2)
	if err != nil {
		return "", err
	}
	root, err := filepath.EvalSymlinks(workspacesRoot)
	if err != nil {
		return "", err
	}
	rel := filepath.Join(reposDirName, filepath.Base(filepath.Dir(path)), filepath.Base(path))
	if actual, err := filepath.EvalSymlinks(path); err != nil || actual != filepath.Join(root, rel) {
		return "", errors.New("unexpected repository cache location")
	}
	return filepath.Join(workspacesRoot, rel), nil
}

func (d *Daemon) cleanSingleRepoCache(ctx context.Context, rawPath string, dryRun bool) StorageCleanItemResult {
	res := StorageCleanItemResult{Path: rawPath, Action: "repo_cache"}
	repoPath, err := storageRepoPath(d.cfg.WorkspacesRoot, rawPath)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	if !dryRun && d.environmentProcessMode() {
		// The controller cannot lock the service's cache. Send the path
		// through the same receipt-tracked channel as sync and checkout.
		result, err := d.removeEnvironmentRepoCache(ctx, rawPath)
		if err != nil {
			res.Error = err.Error()
			return res
		}
		return result
	}

	clean := func() error {
		if _, err := storageRepoPath(d.cfg.WorkspacesRoot, repoPath); err != nil {
			return err
		}
		if strings.HasSuffix(filepath.Base(repoPath), ".shared") || !isBareRepo(repoPath) {
			res.Reason = "not_bare_repo"
			return errors.New("target is not a bare repository cache")
		}
		// The scan can take longer than a checkout. Check the live Git
		// references immediately before removal, after measuring the tree.
		size := physicalReclaimableDirBytes(repoPath)
		if reason := repoCacheProtection(ctx, repoPath); reason != "" {
			res.Reason = reason
			return fmt.Errorf("cannot remove repository cache: %s", reason)
		}
		if !dryRun {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := d.removeDirAsyncOrSync(repoPath); err != nil {
				return err
			}
			res.Removed = true
		}
		res.BytesReclaimed = size
		return nil
	}
	if dryRun || d.repoCache == nil {
		err = clean()
	} else {
		err = d.repoCache.WithRepoLock(repoPath, clean)
	}
	if err != nil {
		res.Error = err.Error()
	}
	return res
}

// validateContainedDir resolves root and target and verifies target sits at the
// exact expected depth strictly inside root without symlink escape.
func validateContainedDir(root, rawTarget string, expectedDepth int) (string, error) {
	if root == "" || strings.TrimSpace(rawTarget) == "" {
		return "", errors.New("target path is required")
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	resolvedRoot := filepath.Clean(absRoot)
	if r, err := util.ResolveSymlinks(absRoot); err == nil && r != "" {
		resolvedRoot = filepath.Clean(r)
	}

	absTarget, err := filepath.Abs(rawTarget)
	if err != nil {
		return "", err
	}
	info, err := os.Lstat(absTarget)
	if err != nil {
		return "", err
	}
	if info.Mode()&linkedDirModes != 0 || !info.IsDir() {
		return "", errors.New("target must be a real directory")
	}
	resolvedTarget := filepath.Clean(absTarget)
	if r, err := util.ResolveSymlinks(absTarget); err == nil && r != "" {
		resolvedTarget = filepath.Clean(r)
	}

	rel, err := filepath.Rel(resolvedRoot, resolvedTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errors.New("target path escapes workspaces root")
	}
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if expectedDepth > 0 && len(parts) != expectedDepth {
		return "", fmt.Errorf("unexpected target path depth %d (want %d)", len(parts), expectedDepth)
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") {
			return "", errors.New("invalid path segment in target")
		}
	}
	return absTarget, nil
}

// diskUsageHandler handles GET /disk-usage on the localhost daemon health server.
func (d *Daemon) diskUsageHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		q := r.URL.Query()
		includeGit := q.Get("include_git") != "false"
		refresh := q.Get("refresh") == "true" || q.Get("refresh") == "1"

		report, err := d.BuildStorageReport(r.Context(), StorageReportOptions{
			IncludeGit: includeGit,
			Refresh:    refresh,
		})
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(report)
	}
}

// storageCleanHandler handles POST /storage/clean on the localhost daemon health server.
func (d *Daemon) storageCleanHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req StorageCleanRequest
		if r.Body != nil {
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
				http.Error(w, "invalid request body: "+err.Error(), http.StatusBadRequest)
				return
			}
		}
		if req.Mode == "" {
			req.Mode = "safe_gc"
		}
		resp, err := d.CleanStorage(r.Context(), req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}
}
