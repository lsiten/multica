package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkspaceDirectoryCacheDoesNotBlockIndependentDirectories(t *testing.T) {
	warmRoot, coldRoot := t.TempDir(), t.TempDir()
	workspacePagingWrite(t, warmRoot, "cached.txt", "")
	workspacePagingWrite(t, coldRoot, "uncached.txt", "")
	open := func(root string) *os.File {
		t.Helper()
		file, err := os.Open(root)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = file.Close() })
		return file
	}
	var cache workspaceDirectoryCache
	location := workspaceDirectoryLocation{
		caller:    workspaceDirectoryCaller{actorID: "actor", runtimeID: "runtime"},
		workspace: "workspace", resource: "resource", root: warmRoot, relative: ".",
	}
	initial, err := cache.readNames(t.Context(), location, open(warmRoot), 0, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	release, err := cache.lockDirectoryScan(t.Context(), location)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	budget := cache.scanBudget()
	if err := budget.Acquire(t.Context(), 1); err != nil {
		t.Fatal(err)
	}
	defer budget.Release(1)

	for _, offset := range []int{0, 1} {
		warm := open(warmRoot)
		info, err := warm.Stat()
		if err != nil {
			t.Fatal(err)
		}
		if _, hasChangeTime := workspaceFileChangeIdentity(warm, info); offset == 0 && !hasChangeTime {
			continue
		}
		ctx, stop := context.WithTimeout(t.Context(), time.Second)
		page, err := cache.readNames(ctx, location, warm, offset, time.Now())
		stop()
		if err != nil || page.revision != initial.revision {
			t.Fatalf("warm page %d while a scan owns its directory: revision %q, error %v", offset, page.revision, err)
		}
		names, err := warm.Readdirnames(1)
		if err != nil || len(names) != 1 || names[0] != "cached.txt" {
			t.Fatalf("warm page %d consumed the directory stream: %v, %v", offset, names, err)
		}
	}

	coldCtx, stopCold := context.WithTimeout(t.Context(), time.Second)
	defer stopCold()
	location.root = coldRoot
	page, err := cache.readNames(coldCtx, location, open(coldRoot), 1, time.Now())
	if err != nil || len(page.names) != 1 || page.names[0] != "uncached.txt" {
		t.Fatalf("independent cold scan did not finish while the first scan was held: %+v, %v", page, err)
	}

	location.root = warmRoot
	wait, stop := context.WithTimeout(t.Context(), 25*time.Millisecond)
	defer stop()
	expired := time.Now().Add(workspaceDirectoryCacheTTL + time.Second)
	if _, err := cache.readNames(wait, location, open(warmRoot), 1, expired); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a second scan of the same expired directory did not wait or honor cancellation: %v", err)
	}
}

func TestWorkspaceDirectoryCacheBoundsColdScanConcurrency(t *testing.T) {
	var cache workspaceDirectoryCache
	budget := cache.scanBudget()
	if err := budget.Acquire(t.Context(), workspaceDirectoryParallelScans); err != nil {
		t.Fatal(err)
	}
	defer budget.Release(workspaceDirectoryParallelScans)
	root := t.TempDir()
	directory, err := os.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer directory.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Millisecond)
	defer cancel()
	location := workspaceDirectoryLocation{root: root, relative: "."}
	if _, err := cache.readNames(ctx, location, directory, 0, time.Now()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("cold scan bypassed the concurrency budget: %v", err)
	}
}

func TestWorkspaceDirectoryReadHandlesEntryRemovedDuringListing(t *testing.T) {
	root := t.TempDir()
	workspacePagingWrite(t, root, "a.txt", "")
	workspacePagingWrite(t, root, "c.txt", "")
	directory, err := os.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	defer directory.Close()
	info, err := directory.Stat()
	if err != nil {
		t.Fatal(err)
	}
	changeIdentity, hasChangeTime := workspaceFileChangeIdentity(directory, info)
	location := workspaceDirectoryLocation{
		caller:    workspaceDirectoryCaller{actorID: "actor", runtimeID: "runtime"},
		workspace: "workspace", resource: "resource", root: root, relative: ".",
	}
	// Names read before the removal can reach Lstat later in the same request.
	stale := workspaceDirectoryListing{names: []string{"a.txt", "b-removed.txt", "c.txt"}, revision: "prior"}
	for _, tc := range []struct {
		name   string
		bounds workspaceDirectoryBounds
	}{
		{"compatibility first page", workspaceDirectoryBounds{}},
		{"peer first page", workspaceDirectoryBounds{peer: true}},
		{"peer continuation", workspaceDirectoryBounds{offset: 1, revision: stale.revision, peer: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.bounds.offset == 0 && !hasChangeTime {
				t.Skip("this filesystem does not reuse cached first-page names")
			}
			var cache workspaceDirectoryCache
			cache.recordListing(location, workspaceDirectorySnapshot{
				location: location, revision: info, changeIdentity: changeIdentity, listing: stale,
				expires: time.Now().Add(workspaceDirectoryCacheTTL),
			})
			page, err := cache.readPage(t.Context(), location, tc.bounds)
			if tc.bounds.offset > 0 {
				if !errors.Is(err, errWorkspaceDirectoryListChanged) {
					t.Fatalf("continuation returned %v, want a changed directory", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if page.ListingRevision == stale.revision || len(page.Entries) != 2 ||
				page.Entries[0].Path != "a.txt" || page.Entries[1].Path != "c.txt" {
				t.Fatalf("first page returned the pre-removal names: %+v", page)
			}
		})
	}
}

func TestWorkspaceDirectoryCacheInvalidatesWhenDirectoryMtimeIsRestored(t *testing.T) {
	switch runtime.GOOS {
	case "darwin", "linux", "windows":
	default:
		t.Skip("filesystem change time is unavailable")
	}
	d, command := workspacePagingFixture(t, 0)
	path := command.Path
	revision := time.Unix(1234567890, 0)
	for _, name := range []string{"a.txt", "b.txt", "d.txt"} {
		workspacePagingWrite(t, path, name, "")
	}
	if err := os.Chtimes(path, revision, revision); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	startWorkspaceDirectoryContinuation(t, d, &command)
	if err := os.Rename(filepath.Join(path, "a.txt"), filepath.Join(path, "c.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, revision, revision); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !sameWorkspaceDirectoryRevision(before, after) {
		t.Fatalf("fixture changed original directory metadata: size %d -> %d, modified %v -> %v", before.Size(), after.Size(), before.ModTime(), after.ModTime())
	}
	continuation := command.Offset
	command.Offset = 0
	first, _ := workspacePagingRequest(t, d, command)
	if len(first.Entries) != 1 || first.Entries[0].Path != "b.txt" {
		t.Fatalf("directory rename with restored mtime returned stale first page: %+v", first.Entries)
	}
	command.Offset = continuation
	page, _ := workspacePagingRequest(t, d, command)
	if len(page.Entries) != 1 || page.Entries[0].Path != "c.txt" {
		t.Fatalf("directory rename with restored mtime returned stale continuation: %+v", page.Entries)
	}
}

func TestWorkspaceDirectoryContinuationRejectsChangedListing(t *testing.T) {
	d, command := workspacePagingFixture(t, 0)
	for _, name := range []string{"a.txt", "b.txt", "d.txt"} {
		workspacePagingWrite(t, command.Path, name, "")
	}
	command.Limit = 1
	first, _ := workspacePagingRequest(t, d, command)
	if !protocol.ValidWorkspaceContentRevision(first.ListingRevision) || !first.HasMore {
		t.Fatalf("invalid first page: %+v", first)
	}
	workspacePagingWrite(t, command.Path, "a.txt", "updated first row")
	warmFirst, _ := workspacePagingRequest(t, d, command)
	if len(warmFirst.Entries) != 1 || warmFirst.Entries[0].Size != int64(len("updated first row")) ||
		warmFirst.ListingRevision != first.ListingRevision {
		t.Fatalf("warm first page did not read live file attributes: %+v", warmFirst)
	}

	command.SnapshotID, command.Offset = first.ListingRevision, first.NextOffset
	workspacePagingWrite(t, command.Path, "b.txt", "changed content")
	second, _ := workspacePagingRequest(t, d, command)
	if second.ListingRevision != first.ListingRevision || len(second.Entries) != 1 ||
		second.Entries[0].Path != "b.txt" || second.Entries[0].Size != int64(len("changed content")) {
		t.Fatalf("metadata edit should preserve the ordered names: %+v", second)
	}

	if err := os.Rename(filepath.Join(command.Path, "a.txt"), filepath.Join(command.Path, "c.txt")); err != nil {
		t.Fatal(err)
	}
	stale := d.runRemoteReview(t.Context(), command)
	if !strings.Contains(stale.Error, errWorkspaceDirectoryListChanged.Error()) || len(stale.Page) != 0 {
		t.Fatalf("accepted changed names on a pinned continuation: %+v", stale)
	}

	command.SnapshotID = ""
	legacy, _ := workspacePagingRequest(t, d, command)
	if legacy.ListingRevision == first.ListingRevision || len(legacy.Entries) != 1 || legacy.Entries[0].Path != "c.txt" {
		t.Fatalf("old callers should remain able to request by offset: %+v", legacy)
	}
	command.Offset = 0
	refreshed, _ := workspacePagingRequest(t, d, command)
	if refreshed.ListingRevision != legacy.ListingRevision || len(refreshed.Entries) != 1 || refreshed.Entries[0].Path != "b.txt" {
		t.Fatalf("refresh did not restart the new listing: %+v", refreshed)
	}
}

func TestWorkspaceDirectoryCacheDoesNotShareProjectPagesOutsideRelayScope(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*workspaceDirectoryLocation)
		reuse  bool
	}{
		{"same authenticated scope", func(*workspaceDirectoryLocation) {}, true},
		{"different actor", func(l *workspaceDirectoryLocation) { l.caller.actorID = "other-actor" }, false},
		{"different workspace", func(l *workspaceDirectoryLocation) { l.workspace = "other-workspace" }, false},
		{"different runtime", func(l *workspaceDirectoryLocation) { l.caller.runtimeID = "other-runtime" }, false},
		{"different project resource", func(l *workspaceDirectoryLocation) { l.resource = "other-resource" }, false},
		{"no authenticated actor", func(l *workspaceDirectoryLocation) { l.caller.actorID = "" }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			workspacePagingWrite(t, root, "a.txt", "")
			location := workspaceDirectoryLocation{
				caller:    workspaceDirectoryCaller{actorID: "actor", runtimeID: "runtime"},
				workspace: "workspace", resource: "resource", root: root, relative: ".",
			}
			open := func() *os.File {
				t.Helper()
				f, err := os.Open(root)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = f.Close() })
				return f
			}
			var cache workspaceDirectoryCache
			now := time.Now()
			if _, err := cache.readNames(t.Context(), location, open(), 0, now); err != nil {
				t.Fatal(err)
			}
			tc.change(&location)
			continuation := open()
			if _, err := cache.readNames(t.Context(), location, continuation, 1, now); err != nil {
				t.Fatal(err)
			}
			// A cache hit leaves the newly opened directory stream unread.
			names, err := continuation.Readdirnames(1)
			if tc.reuse {
				if err != nil || len(names) != 1 || names[0] != "a.txt" {
					t.Fatalf("continuation unexpectedly reread the directory: names=%v err=%v", names, err)
				}
			} else if !errors.Is(err, io.EOF) {
				t.Fatalf("continuation did not read the directory for a separate scope: names=%v err=%v", names, err)
			}
		})
	}
}

func TestWorkspaceDirectoryCacheDoesNotSharePagesBetweenAuthenticatedTasksWithSameOwner(t *testing.T) {
	var proofs atomic.Int32
	d := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/runtimes/runtime/tasks/continuation/review-binding" {
			t.Errorf("unexpected binding request %s", r.URL)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Query().Get("directory_task_id") != "original" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		proofs.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(protocol.LocalReviewRuntimeBinding{WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "original"}); err != nil {
			t.Error(err)
		}
	}))
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "original", nil)
	repo := createWorktreeTestRepo(t)
	path := filepath.Join(root, "workdir", "repo")
	worktreeTestGit(t, repo, "worktree", "add", "-b", "test", path)
	recursive := false
	command := protocol.LocalReviewCommand{
		RuntimeID: "runtime", WorkspaceID: "ws1", TaskID: "original", ActorID: "actor",
		Path: path, Action: "workspace_files", Recursive: &recursive,
	}
	for _, name := range []string{"a.txt", "b.txt", "d.txt"} {
		workspacePagingWrite(t, path, name, "")
	}
	startWorkspaceDirectoryContinuation(t, d, &command)
	original, _ := workspacePagingRequest(t, d, command)
	if len(original.Entries) != 1 || original.Entries[0].Path != "b.txt" {
		t.Fatalf("original task could not reuse its page: %+v", original.Entries)
	}
	command.TaskID = "continuation"

	page, _ := workspacePagingRequest(t, d, command)
	if len(page.Entries) != 1 || page.Entries[0].Path != "b.txt" || proofs.Load() != 1 {
		t.Fatalf("continuation task did not rebuild the verified owner's listing: entries=%+v proofs=%d", page.Entries, proofs.Load())
	}
	first, second := d.workspaceDirectoryCache.snapshots[0], d.workspaceDirectoryCache.snapshots[1]
	if first.location.caller.taskID != "original" || second.location.caller.taskID != "continuation" ||
		first.location.root != second.location.root {
		t.Fatalf("expected separate task snapshots for the same directory, got %+v and %+v", first.location, second.location)
	}
}

func startWorkspaceDirectoryContinuation(t *testing.T, d *Daemon, command *protocol.LocalReviewCommand) {
	t.Helper()
	command.Limit = 1
	initial, _ := workspacePagingRequest(t, d, *command)
	if len(initial.Entries) != 1 || initial.Entries[0].Path != "a.txt" || !initial.HasMore {
		t.Fatalf("unexpected first page: %+v", initial)
	}
	command.Offset = initial.NextOffset
}
