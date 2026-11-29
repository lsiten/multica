package daemon

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestCheckoutIndexSelectedRenameSourceHasAPinnedDeletion(t *testing.T) {
	d := worktreeTestDaemon(t)
	repo := createWorktreeTestRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "before.txt"), []byte("original bytes\n"), 0600); err != nil {
		t.Fatal(err)
	}
	worktreeTestGit(t, repo, "add", "before.txt")
	worktreeTestGit(t, repo, "commit", "-m", "add file")
	worktreeTestGit(t, repo, "mv", "before.txt", "after.txt")
	status, err := localreview.ReadIndexStatus(t.Context(), repo)
	if err != nil {
		t.Fatal(err)
	}
	if len(status.Files) != 1 || status.Files[0].Path != "after.txt" || status.Files[0].OldPath != "before.txt" {
		t.Fatalf("expected one staged rename: %+v", status.Files)
	}
	request := worktreeReviewRequest{Action: "index", Scope: "checkout", IndexSide: "staged", FilePath: "before.txt", IndexID: status.IndexID, Head: status.Head, Branch: status.Branch}
	root := t.TempDir()
	recorder := httptest.NewRecorder()
	d.localIndexRead(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/worktrees/review", nil), pagedReviewContext{request: request, path: repo, root: root})
	if recorder.Code != http.StatusOK {
		t.Fatalf("rename source selection failed: %d %s", recorder.Code, recorder.Body)
	}
	var view localIndexView
	if err := json.Unmarshal(recorder.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	store, err := localreview.OpenBlobStore(root, 64<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	version, err := store.LoadVersion(t.Context(), view.StagedVersionID)
	if err != nil {
		t.Fatal(err)
	}
	if len(version.Files) != 1 || version.Files[0].Path != "before.txt" || version.Files[0].Status != "deleted" {
		t.Fatalf("expected a single pinned deletion for the rename source: %+v", version.Files)
	}
}

func TestScopedCheckoutIndexSnapshots(t *testing.T) {
	for _, test := range []struct {
		name, side, file string
		dirty, project   bool
	}{
		{name: "clean"},
		{name: "unstaged project resource", side: "unstaged", file: "working[1].txt", dirty: true, project: true},
		{name: "staged", side: "staged", file: "staged[1].txt", dirty: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			d := worktreeTestDaemon(t)
			d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
			d.workspaces = map[string]*workspaceState{"ws1": {runtimeIDs: []string{"runtime"}}}
			root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
			repo := createWorktreeTestRepo(t)
			path := filepath.Join(root, "workdir", "repo")
			worktreeTestGit(t, repo, "worktree", "add", "-b", "feature", path)
			if test.dirty {
				for _, file := range []string{"staged[1].txt", "staged1.txt", "working[1].txt", "working1.txt"} {
					if err := os.WriteFile(filepath.Join(path, file), []byte(file+" content\n"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				worktreeTestGit(t, path, "--literal-pathspecs", "add", "staged[1].txt", "staged1.txt", "working[1].txt")
				if err := os.WriteFile(filepath.Join(path, "working[1].txt"), []byte("edited after staging\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			command := protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws1", TaskID: "task1", Path: path, Action: "index", Scope: "checkout", ActorID: "owner"}
			if test.project {
				command.TaskID, command.ProjectResourceID, command.DirectoryRoot = "", "resource", path
			}
			if err := json.Unmarshal([]byte(`{"index_side":"overview"}`), &command); err != nil {
				t.Fatal(err)
			}
			result := d.runRemoteReview(t.Context(), command)
			if result.Error != "" {
				t.Fatal(result.Error)
			}
			var state localIndexView
			if err := json.Unmarshal(result.Page, &state); err != nil {
				t.Fatal(err)
			}
			if state.Status.Branch != "feature" || state.Status.Head == "" || state.Status.IndexID == "" {
				t.Fatalf("missing checkout metadata: %s", result.Page)
			}
			cacheDirs, err := filepath.Glob(filepath.Join(d.cfg.WorkspacesRoot, ".checkout-reviews", "*", ".local-review-cache"))
			if err != nil {
				t.Fatal(err)
			}
			wantFiles := 0
			if test.dirty {
				wantFiles = 4
			}
			if len(state.Status.Files) != wantFiles || state.VersionID != "" || state.StagedVersionID != "" || state.UnstagedVersionID != "" || len(cacheDirs) != 0 {
				t.Fatalf("overview must read metadata and zero snapshots: %s; cache directories: %d", result.Page, len(cacheDirs))
			}
			t.Logf("checkout overview: %d changed paths, HEAD and index metadata, zero snapshot cache directories", wantFiles)
			if !test.dirty {
				return
			}
			command.IndexSide = protocol.LocalReviewIndexSide(test.side)
			command.IndexID, command.Head, command.Branch = state.Status.IndexID, state.Status.Head, state.Status.Branch
			stale := command
			stale.FilePath, stale.IndexSide = "working1.txt", "unstaged"
			if err := os.Remove(filepath.Join(path, stale.FilePath)); err != nil {
				t.Fatal(err)
			}
			if result := d.runRemoteReview(t.Context(), stale); !strings.Contains(result.Error, localreview.ErrSnapshotContentChanged.Error()) {
				t.Fatalf("removed file must fail freshness check: %+v", result)
			}
			stale = command
			stale.FilePath, stale.Head = test.file, strings.Repeat("1", len(command.Head))
			if result := d.runRemoteReview(t.Context(), stale); !strings.Contains(result.Error, localreview.ErrSnapshotContentChanged.Error()) {
				t.Fatalf("changed HEAD must fail freshness check: %+v", result)
			}
			command.FilePath = test.file
			result = d.runRemoteReview(t.Context(), command)
			if result.Error != "" {
				t.Fatal(result.Error)
			}
			state = localIndexView{}
			if err := json.Unmarshal(result.Page, &state); err != nil {
				t.Fatal(err)
			}
			cacheDirs, err = filepath.Glob(filepath.Join(d.cfg.WorkspacesRoot, ".checkout-reviews", "*", ".local-review-cache"))
			if err != nil {
				t.Fatal(err)
			}
			selectedID, otherID := state.StagedVersionID, state.UnstagedVersionID
			if test.side == "unstaged" {
				selectedID, otherID = state.UnstagedVersionID, state.StagedVersionID
			}
			if len(state.Status.Files) != 3 || selectedID == "" || otherID != "" || state.VersionID != "" || len(cacheDirs) != 1 {
				t.Fatalf("expected current metadata and only the %s snapshot: %s", test.side, result.Page)
			}
			store, err := localreview.OpenBlobStore(filepath.Dir(cacheDirs[0]), 64<<20)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			versions, err := store.ListVersionSummaries(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			if len(versions) != 1 || versions[0].ID != selectedID {
				t.Fatalf("expected exactly the selected snapshot in cache, got %v", versions)
			}
			command.Action, command.VersionID, command.Target = "file", selectedID, state.Status.Branch
			command.IndexSide = ""
			result = d.runRemoteReview(t.Context(), command)
			if result.Error != "" {
				t.Fatal(result.Error)
			}
			var patch pagedReviewFile
			if err := json.Unmarshal(result.Page, &patch); err != nil {
				t.Fatal(err)
			}
			if patch.Path != test.file || patch.Page == nil || patch.VersionID != selectedID {
				t.Fatalf("expected a pinned patch for %s: %s", test.file, result.Page)
			}
			version, err := store.LoadVersion(t.Context(), selectedID)
			if err != nil {
				t.Fatal(err)
			}
			if len(version.Files) != 1 || version.Files[0].Path != test.file {
				t.Fatalf("snapshot captured unrelated files: %+v", version.Files)
			}
			t.Logf("dirty checkout: removed path and stale HEAD rejected, one %s snapshot in cache, pinned patch only for literal path %s", test.side, test.file)
		})
	}
}

func TestRemoteIndexReadsExistingStagedContent(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	repo := createWorktreeTestRepo(t)
	path := filepath.Join(root, "workdir", "repo")
	worktreeTestGit(t, repo, "worktree", "add", "-b", "feature", path)
	if err := os.WriteFile(filepath.Join(path, "selected.txt"), []byte("staged from runtime\n"), 0600); err != nil {
		t.Fatal(err)
	}
	command := protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws1", TaskID: "task1", Path: path, Action: "index", ActorID: "owner"}
	result := d.runRemoteReview(t.Context(), command)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	var state localIndexView
	if err := json.Unmarshal(result.Page, &state); err != nil {
		t.Fatal(err)
	}
	if len(state.Status.Files) != 1 || !state.Status.Files[0].Untracked {
		t.Fatal("working file missing")
	}
	if state.VersionID == "" || state.UnstagedVersionID == "" {
		t.Fatal("legacy index read omitted combined or working snapshot")
	}
	worktreeTestGit(t, path, "add", "selected.txt")
	command.Action = "index"
	result = d.runRemoteReview(t.Context(), command)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	if err := json.Unmarshal(result.Page, &state); err != nil {
		t.Fatal(err)
	}
	if state.StagedVersionID == "" {
		t.Fatal("staged preview identity missing")
	}
	preview := command
	preview.Action, preview.VersionID, preview.FilePath, preview.Target = "file", state.StagedVersionID, "selected.txt", state.Status.Branch
	if err := os.WriteFile(filepath.Join(path, "selected.txt"), []byte("newer working edit\n"), 0600); err != nil {
		t.Fatal(err)
	}
	previewResult := d.runRemoteReview(t.Context(), preview)
	if previewResult.Error != "" {
		t.Fatal(previewResult.Error)
	}
	var patch pagedReviewFile
	if err := json.Unmarshal(previewResult.Page, &patch); err != nil {
		t.Fatal(err)
	}
	found := false
	if patch.Page == nil {
		t.Fatal("staged patch missing")
	}
	for _, line := range patch.Page.Lines {
		if line.Text == "+newer working edit" {
			t.Fatal("staged endpoint returned live worktree")
		}
		if line.Text == "+staged from runtime" {
			found = true
		}
	}
	if !found {
		t.Fatal("staged endpoint omitted indexed content")
	}
}
