//go:build linux || darwin

package daemon

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkspaceLocalHandoffThroughOwnedEnvironmentChild(t *testing.T) {
	d, unexpectedCalls := workspaceLocalHandoffChild(t)
	source, destination := t.TempDir(), t.TempDir()
	command := protocol.LocalReviewCommand{
		ID: "copy-file", ClaimToken: "claim", WorkspaceID: "ws-leader", RuntimeID: "rt-leader",
		ActorID: "actor", FileID: "file", ProjectResourceID: "source-project",
		Path: source, DirectoryRoot: source, Scope: "directory",
		Action: protocol.WorkspaceLocalHandoffCopy, RelativePath: "file.bin",
		WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffCommand{Destination: protocol.WorkspaceLocalHandoffDestination{
			RuntimeID: "rt-destination", ProjectResourceID: "destination-project", Path: destination,
			DirectoryRoot: destination, Scope: "directory", RelativePath: "copied.bin",
		}},
	}
	content := []byte{0, 1, 2, 255}
	if err := os.WriteFile(filepath.Join(source, "file.bin"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	result := d.runRemoteReview(t.Context(), command)
	handoff := result.WorkspaceLocalHandoff
	digest := sha256.Sum256(content)
	if result.Error != "" || result.ClaimToken != "claim" || handoff == nil ||
		handoff.Directory || handoff.Bytes != int64(len(content)) || handoff.SHA256 != hex.EncodeToString(digest[:]) {
		t.Fatalf("managed file copy failed: %+v", result)
	}
	wire, err := json.Marshal(result)
	if err != nil || bytes.Contains(wire, []byte(source)) || bytes.Contains(wire, []byte(destination)) ||
		len(result.Page) != 0 || len(result.Review) != 0 || result.WorkspaceTransfer != nil {
		t.Fatalf("copy result contains scope or payload: %s, err %v", wire, err)
	}
	assertWorkspaceLocalHandoffBytes(t, source, "file.bin", content)
	assertWorkspaceLocalHandoffBytes(t, destination, "copied.bin", content)
	commandJSON, err := json.Marshal(command)
	if err != nil {
		t.Fatal(err)
	}
	scope, err := d.environmentProcess.readMutationScope(t.Context(), "review.run", commandJSON)
	if err != nil || scope.Global || len(scope.Paths) != 2 {
		t.Fatalf("uncertainty scope missed an authorized root: %+v, %v", scope, err)
	}
	for _, path := range []string{source, destination} {
		resolved, err := filepath.EvalSymlinks(path)
		if err != nil || !slices.Contains(scope.Paths, resolved) {
			t.Fatalf("expected %q in uncertainty scope: %+v, %v", resolved, scope, err)
		}
	}

	if err := os.WriteFile(filepath.Join(destination, "copied.bin"), []byte("later destination"), 0o600); err != nil {
		t.Fatal(err)
	}
	result = d.runRemoteReview(t.Context(), command)
	if !result.FileOperationRejected || result.WorkspaceLocalHandoff != nil || !strings.Contains(result.Error, "already exists") {
		t.Fatalf("destination collision did not reject: %+v", result)
	}
	assertWorkspaceLocalHandoffBytes(t, destination, "copied.bin", []byte("later destination"))
	assertWorkspaceLocalHandoffBytes(t, source, "file.bin", content)

	t.Run("nested tree into a task-owned directory", func(t *testing.T) {
		const taskID = "desttask"
		taskRoot := createTaskDir(t, d.cfg.WorkspacesRoot, "ws-leader", taskID, nil)
		if _, err := d.gcTaskDirOwner(taskRoot); err != nil {
			t.Fatalf("invalid owned-task test fixture: %v", err)
		}
		if err := execenv.WriteReviewRuntime(taskRoot, execenv.ReviewRuntime{WorkspaceID: "ws-leader", TaskID: taskID, RuntimeID: "rt-destination"}); err != nil {
			t.Fatal(err)
		}
		workdir := filepath.Join(taskRoot, "workdir")
		if err := os.Mkdir(workdir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(source, "tree/nested/empty"), 0o700); err != nil {
			t.Fatal(err)
		}
		entries := map[string][]byte{"first.txt": []byte("first"), "nested/second.txt": []byte("second")}
		for name, data := range entries {
			if err := os.WriteFile(filepath.Join(source, "tree", name), data, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		folder := command
		folder.ID, folder.FileID, folder.RelativePath = "copy-tree", "directory", "tree"
		folder.WorkspaceLocalHandoff = &protocol.WorkspaceLocalHandoffCommand{Destination: protocol.WorkspaceLocalHandoffDestination{
			RuntimeID: "rt-destination", TaskID: taskID, Path: workdir, Scope: "run", RelativePath: "copied-tree",
		}}
		result := d.runRemoteReview(t.Context(), folder)
		tree := result.WorkspaceLocalHandoff
		if result.Error != "" || tree == nil || !tree.Directory || tree.Bytes != 11 || tree.SHA256 != "" {
			t.Fatalf("managed folder copy failed: %+v", result)
		}
		for name, data := range entries {
			assertWorkspaceLocalHandoffBytes(t, source, filepath.Join("tree", name), data)
			assertWorkspaceLocalHandoffBytes(t, workdir, filepath.Join("copied-tree", name), data)
		}
		if info, err := os.Stat(filepath.Join(workdir, "copied-tree/nested/empty")); err != nil || !info.IsDir() {
			t.Fatalf("empty directory was not copied: %v %v", info, err)
		}
	})

	t.Run("overlapping registered project roots reject a copy into its own subtree before staging", func(t *testing.T) {
		nested := filepath.Join(source, "tree", "nested")
		err := os.MkdirAll(nested, 0o700)
		if err != nil {
			t.Fatal(err)
		}
		folder := command
		folder.ID, folder.FileID, folder.RelativePath = "copy-into-self", "directory", "tree"
		folder.WorkspaceLocalHandoff = &protocol.WorkspaceLocalHandoffCommand{Destination: protocol.WorkspaceLocalHandoffDestination{
			RuntimeID: "rt-destination", ProjectResourceID: "nested-project", Path: nested,
			DirectoryRoot: nested, Scope: "directory", RelativePath: "copied-tree",
		}}
		result := d.runRemoteReview(t.Context(), folder)
		if !result.FileOperationRejected || result.EffectsUnknown || result.Error != errWorkspaceLocalHandoffInvalid.Error() {
			t.Fatalf("expected definite rejection before staging: %+v", result)
		}
		for _, name := range []string{".multica", "copied-tree"} {
			if _, err := os.Lstat(filepath.Join(nested, name)); !os.IsNotExist(err) {
				t.Fatalf("self-nesting touched %s: %v", name, err)
			}
		}
	})

	t.Run("binding or path rejection is side-effect free", func(t *testing.T) {
		outside := t.TempDir()
		if err := os.Symlink(outside, filepath.Join(destination, "escape")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("file.bin", filepath.Join(source, "alias.bin")); err != nil {
			t.Fatal(err)
		}
		for _, test := range []struct {
			name   string
			change func(*protocol.LocalReviewCommand, *protocol.WorkspaceLocalHandoffDestination)
		}{
			{"missing actor", func(c *protocol.LocalReviewCommand, _ *protocol.WorkspaceLocalHandoffDestination) { c.ActorID = "" }},
			{"missing source identity", func(c *protocol.LocalReviewCommand, _ *protocol.WorkspaceLocalHandoffDestination) { c.FileID = "" }},
			{"runtime in other workspace", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.RuntimeID = "rt-other"
			}},
			{"source runtime in other workspace", func(c *protocol.LocalReviewCommand, _ *protocol.WorkspaceLocalHandoffDestination) {
				c.RuntimeID = "rt-other"
			}},
			{"unknown runtime", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.RuntimeID = "rt-unknown"
			}},
			{"ambiguous destination binding", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.TaskID = "another-task"
			}},
			{"unproved destination root", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.DirectoryRoot = ""
			}},
			{"root escape", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.Path = filepath.Join(destination, "escape")
			}},
			{"symlink destination parent", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.RelativePath = "escape/denied"
			}},
			{"symlink source leaf", func(c *protocol.LocalReviewCommand, _ *protocol.WorkspaceLocalHandoffDestination) {
				c.RelativePath = "alias.bin"
			}},
			{"leaf traversal", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.RelativePath = "../denied"
			}},
			{"unsupported checkout", func(_ *protocol.LocalReviewCommand, dst *protocol.WorkspaceLocalHandoffDestination) {
				dst.Scope = "checkout"
			}},
			{"absolute source leaf", func(c *protocol.LocalReviewCommand, _ *protocol.WorkspaceLocalHandoffDestination) {
				c.RelativePath = filepath.Join(source, "file.bin")
			}},
		} {
			t.Run(test.name, func(t *testing.T) {
				denied := command
				target := command.WorkspaceLocalHandoff.Destination
				target.RelativePath = "denied"
				test.change(&denied, &target)
				denied.WorkspaceLocalHandoff = &protocol.WorkspaceLocalHandoffCommand{Destination: target}
				result := d.runRemoteReview(t.Context(), denied)
				if result.Error == "" || !result.FileOperationRejected || result.WorkspaceLocalHandoff != nil || result.EffectsUnknown {
					t.Fatalf("invalid copy was admitted: %+v", result)
				}
				if strings.Contains(result.Error, source) || strings.Contains(result.Error, destination) || strings.Contains(result.Error, outside) {
					t.Fatalf("rejection disclosed an absolute path: %q", result.Error)
				}
				for _, path := range []string{filepath.Join(destination, "denied"), filepath.Join(outside, "denied")} {
					if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("denied request changed destination: %v", err)
					}
				}
			})
		}
	})
	if d.environmentProcess == nil {
		t.Fatal("managed environment child was not used")
	}
	if count := unexpectedCalls.Load(); count != 0 {
		t.Fatalf("copy made %d unexpected backend calls", count)
	}
	t.Log("managed child made zero copy-related backend requests and fenced both resolved roots")
}

func assertWorkspaceLocalHandoffBytes(t *testing.T, root, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(root, path))
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("unexpected contents of %s: %x, err %v", path, got, err)
	}
}

func workspaceLocalHandoffChild(t *testing.T) (*Daemon, *atomic.Int32) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	d, _, cleanup := newLeaderReuseTestDaemon(t)
	t.Cleanup(cleanup)
	var unexpected atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/me" || r.Header.Get("Authorization") != "Bearer owned-parent" {
			unexpected.Add(1)
			http.Error(w, "unexpected backend call", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"id": "owned-account"})
	}))
	t.Cleanup(backend.Close)
	d.client = NewClient(backend.URL)
	d.client.SetToken("owned-parent")
	d.cfg.ServerBaseURL, d.cfg.DaemonID = backend.URL, "owned-local-handoff-daemon"
	d.cfg.ProcessServices = []string{"environment"}
	d.environmentProcessActive.Store(true)
	d.cfg.NativeHostBuild = "fixture/commit"
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.NativeHostExecutable, err = filepath.EvalSymlinks(executable)
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.WorkspacesRoot, err = filepath.EvalSymlinks(d.cfg.WorkspacesRoot)
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.NativeVscreenPreferencesPath = filepath.Join(t.TempDir(), "vscreen.json")
	d.localPathLocks = NewLocalPathLocker()
	d.repoCache = &environmentRepoCache{daemon: d}
	d.runtimeIndex["rt-destination"] = Runtime{ID: "rt-destination"}
	d.runtimeIndex["rt-other"] = Runtime{ID: "rt-other"}
	d.workspaces["ws-leader"] = &workspaceState{workspaceID: "ws-leader", runtimeIDs: []string{"rt-leader", "rt-destination"}}
	d.workspaces["ws-other"] = &workspaceState{workspaceID: "ws-other", runtimeIDs: []string{"rt-other"}}
	t.Cleanup(func() {
		if d.environmentProcess != nil {
			if err := d.environmentProcess.close(); err != nil {
				t.Error(err)
			}
			t.Log("managed environment child closed and reaped")
		}
	})
	return d, &unexpected
}
