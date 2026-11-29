package daemon

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestCheckoutComparisonSelectsOnlyOnePinnedFile(t *testing.T) {
	for _, comparison := range []string{"branch", "commit"} {
		t.Run(comparison, func(t *testing.T) {
			d := worktreeTestDaemon(t)
			d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
			repo := createWorktreeTestRepo(t)
			writeCheckoutFile := func(path, content string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(repo, path), []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			writeCheckoutFile("original.txt", "rename content\n")
			writeCheckoutFile("modified.txt", "before selection\n")
			worktreeTestGit(t, repo, "add", "--all")
			worktreeTestGit(t, repo, "commit", "-m", "comparison base")
			worktreeTestGit(t, repo, "checkout", "-b", "feature")
			worktreeTestGit(t, repo, "mv", "original.txt", "renamed.txt")
			writeCheckoutFile("modified.txt", "pinned selection\n")
			writeCheckoutFile("added.txt", "unvisited addition\n")
			worktreeTestGit(t, repo, "add", "--all")
			worktreeTestGit(t, repo, "commit", "-m", "comparison head")
			head := worktreeTestGit(t, repo, "rev-parse", "HEAD")
			command := protocol.LocalReviewCommand{
				RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource", DirectoryRoot: repo, Path: repo,
				Scope: "checkout", Action: "git_manifest", GitScope: comparison, GitMetadataOnly: true, Limit: 1,
			}
			if comparison == "branch" {
				command.Target = "main"
			} else {
				command.CommitSHA = head
			}
			readManifest := func(request protocol.LocalReviewCommand) pagedReviewManifest {
				t.Helper()
				result := d.runRemoteReview(t.Context(), request)
				if result.Error != "" {
					t.Fatal(result.Error)
				}
				var manifest pagedReviewManifest
				if err := json.Unmarshal(result.Page, &manifest); err != nil {
					t.Fatal(err)
				}
				return manifest
			}
			first := readManifest(command)
			if !first.GitMetadataOnly || first.Header.Head != head || first.Page.TotalFiles != 4 || first.Page.NextOffset != 1 ||
				!first.Page.HasMore || first.Page.Additions != 3 || first.Page.Deletions != 2 || len(first.Page.Files) != 1 {
				t.Fatalf("unexpected metadata page: %+v", first)
			}
			blobs, err := filepath.Glob(filepath.Join(d.cfg.WorkspacesRoot, ".checkout-reviews", "*", ".local-review-cache", "blobs"))
			if err != nil || len(blobs) != 1 {
				t.Fatalf("comparison cache: %v %v", blobs, err)
			}
			entries, err := os.ReadDir(blobs[0])
			if err != nil || len(entries) != 1 || entries[0].Name() != first.VersionID {
				t.Fatalf("metadata must be the only blob before selection: %v %v", entries, err)
			}
			next := command
			next.Action, next.VersionID, next.Offset, next.Limit = "files", first.VersionID, 1, 100
			next.GitMetadataOnly = false
			page := readManifest(next)
			if page.Page.HasMore || page.Page.Additions != first.Page.Additions || page.Page.Deletions != first.Page.Deletions ||
				len(page.Page.Files) != 3 || page.Page.Files[1].Path != "original.txt" || page.Page.Files[1].Status != "deleted" ||
				page.Page.Files[2].Path != "renamed.txt" || page.Page.Files[2].Status != "added" {
				t.Fatalf("pagination or rename rows changed: %+v", page)
			}
			for _, file := range append(first.Page.Files, page.Page.Files...) {
				if file.Old != nil || file.New != nil {
					t.Fatalf("metadata exposed a body blob for %s", file.Path)
				}
			}
			writeCheckoutFile("modified.txt", "later HEAD content\n")
			worktreeTestGit(t, repo, "add", "--all")
			worktreeTestGit(t, repo, "commit", "-m", "advance the checkout")

			selected := command
			selected.GitMetadataOnly, selected.GitScope, selected.CommitSHA = false, "", ""
			selected.VersionID, selected.FilePath = first.VersionID, "modified.txt"
			unlisted := selected
			unlisted.FilePath = "unlisted.txt"
			if result := d.runRemoteReview(t.Context(), unlisted); result.Error == "" || len(result.Page) != 0 {
				t.Fatalf("selected an unlisted comparison path: %+v", result)
			}
			wrongTarget := selected
			wrongTarget.Target = "another-target"
			if result := d.runRemoteReview(t.Context(), wrongTarget); result.Error == "" || len(result.Page) != 0 {
				t.Fatalf("opened the comparison under another target: %+v", result)
			}
			leaf := readManifest(selected)
			if leaf.ParentVersionID != first.VersionID || leaf.VersionID == first.VersionID || leaf.Header != first.Header ||
				leaf.Page.TotalFiles != 1 || len(leaf.Page.Files) != 1 || leaf.Page.Files[0].Path != "modified.txt" ||
				leaf.Page.Files[0].Old == nil || leaf.Page.Files[0].New == nil {
				t.Fatalf("incorrect selected file version: %+v", leaf)
			}
			pin := selected
			pin.Action, pin.VersionID, pin.Limit = "file", leaf.VersionID, 100
			result := d.runRemoteReview(t.Context(), pin)
			if result.Error != "" || !strings.Contains(string(result.Page), "+pinned selection") || strings.Contains(string(result.Page), "later HEAD content") {
				t.Fatalf("did not read the selected pinned patch: %s %s", result.Error, result.Page)
			}
			for _, content := range []string{"unvisited addition\n", "rename content\n", "later HEAD content\n"} {
				digest := fmt.Sprintf("%x", sha256.Sum256([]byte(content)))
				if _, err := os.Stat(filepath.Join(blobs[0], digest)); !os.IsNotExist(err) {
					t.Fatalf("unvisited file body became cached: %v", err)
				}
			}
			t.Log("one blob containing manifest metadata before selection; exact selected objects after HEAD advances; zero unvisited file-body blobs")
			command.GitMetadataOnly = false
			legacy := readManifest(command)
			if legacy.GitMetadataOnly || len(legacy.Page.Files) != 1 || legacy.Page.Files[0].New == nil {
				t.Fatalf("legacy manifest must retain eager body caching: %+v", legacy)
			}
			t.Run("reads pinned pages without probing Git", func(t *testing.T) {
				t.Setenv("PATH", t.TempDir())
				warmSelection := d.runRemoteReview(t.Context(), selected)
				if warmSelection.Error != "" {
					t.Fatal(warmSelection.Error)
				}
				var cached pagedReviewManifest
				if err := json.Unmarshal(warmSelection.Page, &cached); err != nil || cached.VersionID != leaf.VersionID {
					t.Fatalf("warm selection: %s, %v", warmSelection.Page, err)
				}
				warmPatch := d.runRemoteReview(t.Context(), pin)
				if warmPatch.Error != "" || string(warmPatch.Page) != string(result.Page) {
					t.Fatalf("warm patch: %s %s", warmPatch.Error, warmPatch.Page)
				}
			})
			t.Run("rejects pinned pages when the checkout marker is removed", func(t *testing.T) {
				if err := os.Rename(filepath.Join(repo, ".git"), filepath.Join(t.TempDir(), ".git")); err != nil {
					t.Fatal(err)
				}
				warmPatch := d.runRemoteReview(t.Context(), pin)
				if warmPatch.Error == "" || len(warmPatch.Page) != 0 {
					t.Fatalf("removed checkout still returned a patch: %+v", warmPatch)
				}
			})
		})
	}
}

func TestCheckoutReviewSharesDirectoryStateAcrossTaskAndResources(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws": {runtimeIDs: []string{"runtime"}}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws", "first", nil)
	repo := createWorktreeTestRepo(t)
	checkout := filepath.Join(root, "workdir", "repo")
	worktreeTestGit(t, repo, "worktree", "add", "-b", "feature", checkout)
	if err := os.WriteFile(filepath.Join(checkout, "current.txt"), []byte("current checkout\n"), 0600); err != nil {
		t.Fatal(err)
	}
	second := createTaskDir(t, d.cfg.WorkspacesRoot, "ws", "second", &execenv.GCMeta{LocalDirectory: true})
	if err := execenv.WriteReviewDirectory(second, execenv.ReviewDirectory{WorkspaceID: "ws", TaskID: "second", Path: checkout}); err != nil {
		t.Fatal(err)
	}
	var version string
	for _, locator := range []string{"first", "second", "resource-a", "resource-b"} {
		command := protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws", Path: checkout, Scope: "checkout", Action: "index"}
		if locator == "first" || locator == "second" {
			command.TaskID = locator
		} else {
			command.ProjectResourceID = locator
			command.DirectoryRoot = checkout
		}
		if version != "" {
			shared := command
			shared.Action, shared.VersionID, shared.FilePath, shared.Target = "content", version, "current.txt", "feature"
			if result := d.runRemoteReview(t.Context(), shared); result.Error != "" {
				t.Fatal("existing checkout version not shared across locators", locator, result.Error)
			}
		}
		result := d.runRemoteReview(t.Context(), command)
		if result.Error != "" {
			t.Fatal(locator, result.Error)
		}
		var index localIndexView
		if err := json.Unmarshal(result.Page, &index); err != nil {
			t.Fatal(err)
		}
		if len(index.Status.Files) != 1 || index.Status.Files[0].Path != "current.txt" {
			t.Fatalf("wrong checkout state for %s: %+v", locator, index)
		}
		if version == "" {
			version = index.VersionID
		} else if version != index.VersionID {
			t.Fatal("directory state depends on execution locator")
		}
		command.Action, command.VersionID, command.FilePath, command.Target = "content", version, "current.txt", "feature"
		result = d.runRemoteReview(t.Context(), command)
		if result.Error != "" {
			t.Fatal("shared version unreadable", locator, result.Error)
		}
	}
	request := worktreeReviewRequest{RuntimeID: "runtime", WorkspaceID: "ws", TaskID: "first", Path: checkout, Scope: "checkout", Action: "index"}
	if w := callReview(t, d, request, "test-token"); w.Code != http.StatusOK {
		t.Fatal("loopback checkout", w.Code, w.Body.String())
	}
	if err := os.WriteFile(filepath.Join(checkout, "current.txt"), []byte("changed by later execution\n"), 0600); err != nil {
		t.Fatal(err)
	}
	result := d.runRemoteReview(t.Context(), protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws", TaskID: "first", Path: checkout, Scope: "checkout", Action: "index"})
	var changed localIndexView
	if err := json.Unmarshal(result.Page, &changed); err != nil {
		t.Fatal(err, result.Error)
	}
	if changed.VersionID == version {
		t.Fatal("earlier locator returned historical execution content")
	}
}

func TestCheckoutProjectReadRejectsSymlinkEscapeAndParentRepository(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	bound := t.TempDir()
	outside := createWorktreeTestRepo(t)
	escape := filepath.Join(bound, "escape")
	if err := os.Symlink(outside, escape); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(outside, "nested")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct{ path, root string }{{escape, bound}, {nested, outside}} {
		result := d.runRemoteReview(t.Context(), protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource", DirectoryRoot: test.root, Path: test.path, Scope: "checkout", Action: "git_manifest", GitScope: "branch", Target: "main"})
		if result.Error == "" || len(result.Page) != 0 {
			t.Fatal("escaped authorized repository", result)
		}
	}
}

func TestCheckoutProjectCommitPagesAndBranches(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	repo := createWorktreeTestRepo(t)
	head := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	q := protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource", DirectoryRoot: repo, Path: repo, Scope: "checkout", Action: "git_manifest", GitScope: "commit", CommitSHA: head}
	result := d.runRemoteReview(t.Context(), q)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	var manifest pagedReviewManifest
	if err := json.Unmarshal(result.Page, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Header.Head != head || !manifest.Header.CommitOnly {
		t.Fatal("selected commit lost", manifest)
	}
	q.Action, q.VersionID = "commits", manifest.VersionID
	result = d.runRemoteReview(t.Context(), q)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	var page struct {
		Commits []struct {
			SHA string `json:"sha"`
		} `json:"commits"`
	}
	if err := json.Unmarshal(result.Page, &page); err != nil || len(page.Commits) != 1 || page.Commits[0].SHA != head {
		t.Fatal("wrong commit page", string(result.Page), err)
	}
	q.Action, q.VersionID = "git_history", ""
	result = d.runRemoteReview(t.Context(), q)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	if err := json.Unmarshal(result.Page, &page); err != nil || len(page.Commits) != 1 || page.Commits[0].SHA != head {
		t.Fatal("checkout history lost root", string(result.Page), err)
	}
	q.Action, q.VersionID = "branches", ""
	result = d.runRemoteReview(t.Context(), q)
	if result.Error != "" || len(result.Branches) != 1 || result.Branches[0] != "refs/heads/main" {
		t.Fatal("wrong checkout refs", result)
	}
}

func TestCheckoutVerifiedExternalDirectoryDoesNotCreateTaskRecord(t *testing.T) {
	d := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/runtimes/runtime/tasks/task/review-binding" || r.URL.Query().Get("directory_task_id") != "task" {
			http.Error(w, "wrong binding", http.StatusForbidden)
			return
		}
		if err := json.NewEncoder(w).Encode(protocol.LocalReviewRuntimeBinding{WorkspaceID: "ws", RuntimeID: "runtime", TaskID: "task"}); err != nil {
			t.Error(err)
		}
	}))
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws": {runtimeIDs: []string{"runtime"}}}
	repo := createWorktreeTestRepo(t)
	result := d.runRemoteReview(t.Context(), protocol.LocalReviewCommand{WorkspaceID: "ws", RuntimeID: "runtime", TaskID: "task", Path: repo, Scope: "checkout", Action: "index"})
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	if _, err := os.Stat(execenv.ReviewArchivePath(d.cfg.WorkspacesRoot, "ws", "task")); !os.IsNotExist(err) {
		t.Fatal("checkout read created per-task record", err)
	}
}

func TestCheckoutHistoryPagesStayPinnedWhenHeadAdvances(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	repo := createWorktreeTestRepo(t)
	previous := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "First page")
	command := protocol.LocalReviewCommand{
		RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource",
		DirectoryRoot: repo, Path: repo, Scope: "checkout", Action: "git_history", Limit: 1,
	}
	read := func() localreview.CheckoutHistoryPage {
		t.Helper()
		result := d.runRemoteReview(t.Context(), command)
		if result.Error != "" {
			t.Fatal(result.Error)
		}
		var page localreview.CheckoutHistoryPage
		if err := json.Unmarshal(result.Page, &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	first := read()
	if len(first.Commits) != 1 || !first.HasMore || first.Head != first.Commits[0].SHA {
		t.Fatalf("first page did not establish its snapshot: %+v", first)
	}

	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "New checkout head")
	command.Offset, command.Head = first.NextOffset, first.Head
	next := read()
	if len(next.Commits) != 1 || next.Commits[0].SHA != previous || next.HasMore || next.Head != first.Head {
		t.Fatalf("expected the previous commit from snapshot %s, got %+v", first.Head, next)
	}

	command.Offset, command.Head = 0, ""
	refreshed := read()
	if len(refreshed.Commits) != 1 || refreshed.Commits[0].Subject != "New checkout head" || refreshed.Head == first.Head {
		t.Fatalf("refresh did not pick up the new checkout head: %+v", refreshed)
	}
}
