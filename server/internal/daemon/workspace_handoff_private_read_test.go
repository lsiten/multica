//go:build linux || darwin

package daemon

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestProjectDirectoryCommandsKeepActiveHandoffStagePrivate(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.rootCtx = t.Context()
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws": {runtimeIDs: []string{"runtime"}}}
	directory := t.TempDir()
	root, err := os.OpenRoot(directory)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	if err := root.Mkdir("nested", 0o700); err != nil {
		t.Fatal(err)
	}
	destination := workspacefiles.HandoffPath{Root: root, Path: "nested/received"}
	content := []byte("staged payload")
	stage, err := workspacefiles.OpenHandoffFile(t.Context(), destination, workspacefiles.HandoffFileManifest{
		Bytes: int64(len(content)), SHA256: sha256.Sum256(content),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stage.Close() })
	if _, err := stage.Write(content); err != nil {
		t.Fatal(err)
	}
	const metadata = "nested/.multica"
	const staging = metadata + "/workspace-handoff"
	names, err := filepath.Glob(filepath.Join(directory, staging, "*", "payload"))
	if err != nil || len(names) != 1 {
		t.Fatalf("active payload: %v, err %v", names, err)
	}
	payload, err := filepath.Rel(directory, names[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Symlink(payload, "linked-payload"); err != nil {
		t.Fatal(err)
	}
	if err := root.Symlink(staging, "linked-staging"); err != nil {
		t.Fatal(err)
	}

	t.Run("download refuses alias to active stage", func(t *testing.T) {
		command := protocol.LocalReviewCommand{
			RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource", ActorID: "actor", FileID: "file",
			Path: directory, Action: protocol.WorkspaceTransferOffer, RelativePath: filepath.ToSlash(filepath.Join("linked-staging", filepath.Base(filepath.Dir(payload)), "payload")),
			WorkspaceTransfer: &protocol.WorkspaceTransferCommand{},
		}
		result := d.runRemoteReview(t.Context(), command)
		if !strings.Contains(result.Error, errWorkspaceDownloadFile.Error()) || result.WorkspaceTransfer != nil {
			t.Fatalf("download offer exposed active stage: %+v", result)
		}
		if err := root.Symlink("nested", "linked-nested"); err != nil {
			t.Fatal(err)
		}
		if err := root.WriteFile("nested/public.txt", []byte("public"), 0o600); err != nil {
			t.Fatal(err)
		}
		command.RelativePath = "linked-nested/public.txt"
		source, err := d.openWorkspaceDownload(t.Context(), command)
		if err != nil {
			t.Fatal(err)
		}
		if err := source.file.Close(); err != nil || source.manifest.SHA256 != sha256.Sum256([]byte("public")) {
			t.Fatalf("ordinary alias could not be downloaded: %+v, %v", source.manifest, err)
		}
	})
	const note = metadata + "/user-note.txt"
	if err := root.WriteFile(note, []byte("unrelated user note"), 0o600); err != nil {
		t.Fatal(err)
	}

	nonRecursive, recursive := false, true
	for _, test := range []struct {
		name, action, relative string
		recursive              *bool
		want                   string
	}{
		{name: "direct staged content", action: "file_content", relative: payload},
		{name: "direct staged directory", action: "workspace_files", relative: staging, recursive: &nonRecursive},
		{name: "case-insensitive reserved directory", action: "workspace_files", relative: strings.ToUpper(staging), recursive: &nonRecursive},
		{name: "symlink to staged content", action: "file_content", relative: "linked-payload"},
		{name: "symlink to staging directory", action: "workspace_files", relative: "linked-staging", recursive: &nonRecursive},
		{name: "paged list keeps unrelated Multica entry", action: "workspace_files", relative: metadata, recursive: &nonRecursive, want: note},
		{name: "recursive list keeps unrelated Multica entry", action: "workspace_files", relative: metadata, recursive: &recursive, want: note},
		{name: "read unrelated Multica content", action: "file_content", relative: note, want: "unrelated user note"},
	} {
		t.Run(test.name, func(t *testing.T) {
			result := d.runRemoteReview(t.Context(), protocol.LocalReviewCommand{
				RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource",
				Path: directory, Action: test.action, RelativePath: test.relative, Recursive: test.recursive, Limit: 100,
			})
			if test.want == "" {
				if !strings.Contains(result.Error, "staging is private") || len(result.Page) != 0 {
					t.Fatalf("private stage request: %+v", result)
				}
				return
			}
			if result.Error != "" {
				t.Fatal(result.Error)
			}
			var page struct {
				Entries []workspaceDirectoryEntry
				Content struct{ Text string }
			}
			if err := json.Unmarshal(result.Page, &page); err != nil {
				t.Fatal(err)
			}
			if test.action == "workspace_files" {
				if len(page.Entries) != 1 || page.Entries[0].Path != test.want {
					t.Fatalf("list: got %+v, want only %q", page.Entries, test.want)
				}
			} else if page.Content.Text != test.want {
				t.Fatalf("content: got %q, want %q", page.Content.Text, test.want)
			}
		})
	}
}
