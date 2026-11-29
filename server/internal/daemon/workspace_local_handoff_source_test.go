//go:build linux || darwin

package daemon

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkspaceLocalHandoffPinsSourceGenerationAndEntryKind(t *testing.T) {
	d, unusedNetworkCalls := workspaceLocalHandoffChild(t)
	source, destination := t.TempDir(), t.TempDir()
	sourcePath := filepath.Join(source, "source.txt")
	if err := os.WriteFile(sourcePath, []byte("revision bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		t.Fatal(err)
	}
	revision := workspaceFileContentRevision(file, info)
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name, revision     string
		directory, allowed bool
	}{
		{name: "exact revision", revision: revision, allowed: true},
		{name: "stale revision", revision: strings.Repeat("0", 64)},
		{name: "wrong entry kind", directory: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			command := protocol.LocalReviewCommand{
				ID: "local-pin-" + test.name, WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ActorID: "actor", FileID: "file",
				Action: protocol.WorkspaceLocalHandoffCopy, ProjectResourceID: "source", Path: source, DirectoryRoot: source,
				RelativePath: "source.txt", SnapshotID: test.revision,
				WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffCommand{
					SourceDirectory: &test.directory,
					Destination: protocol.WorkspaceLocalHandoffDestination{
						RuntimeID: "rt-destination", ProjectResourceID: "destination", Path: destination,
						DirectoryRoot: destination, RelativePath: test.name,
					},
				},
			}
			result := d.runRemoteReview(t.Context(), command)
			if test.allowed {
				if result.Error != "" || result.WorkspaceLocalHandoff == nil || result.FileOperationRejected {
					t.Fatalf("distinct pinned copy rejected: %+v", result)
				}
				assertWorkspaceLocalHandoffBytes(t, destination, test.name, []byte("revision bytes"))
			} else {
				if result.Error == "" || result.WorkspaceLocalHandoff != nil || !result.FileOperationRejected || result.EffectsUnknown {
					t.Fatalf("unstable source was published: %+v", result)
				}
				if _, err := os.Lstat(filepath.Join(destination, test.name)); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("rejected handoff created a destination: %v", err)
				}
			}
		})
	}
	if unusedNetworkCalls.Load() != 0 {
		t.Fatal("source verification required backend calls")
	}
}
