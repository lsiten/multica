//go:build linux || darwin

package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceLocalHandoffAtomicallyMovesEntryBetweenProjectRoots(t *testing.T) {
	daemon, unexpectedCalls := workspaceLocalHandoffChild(t)
	source, destination := t.TempDir(), t.TempDir()
	for _, scenario := range []struct {
		name      string
		directory bool
		collision bool
		symlink   bool
	}{
		{name: "file"},
		{name: "directory", directory: true},
		{name: "occupied", collision: true},
		{name: "unsafe tree", directory: true, symlink: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			from, to := filepath.Join(source, scenario.name), filepath.Join(destination, scenario.name)
			leaf := ""
			if scenario.directory {
				leaf = "nested/note"
				require.NoError(t, os.MkdirAll(filepath.Join(from, "nested"), 0o700))
				require.NoError(t, os.Mkdir(filepath.Join(from, "empty"), 0o700))
			}
			payload := []byte("source payload")
			require.NoError(t, os.WriteFile(filepath.Join(from, leaf), payload, 0o600))
			if scenario.symlink {
				require.NoError(t, os.Symlink(destination, filepath.Join(from, "nested", "link")))
			}
			if scenario.collision {
				require.NoError(t, os.WriteFile(to, []byte("existing destination"), 0o600))
			}
			before, err := os.Lstat(from)
			require.NoError(t, err)
			beforeLeaf, err := os.Lstat(filepath.Join(from, leaf))
			require.NoError(t, err)
			command := protocol.LocalReviewCommand{
				ID: "move-" + scenario.name, CommandID: "move-" + scenario.name, ClaimToken: "claim", WorkspaceID: "ws-leader",
				RuntimeID: "rt-leader", ActorID: "actor", FileID: "selected",
				ProjectResourceID: "source", Path: source, DirectoryRoot: source,
				Action: protocol.WorkspaceLocalHandoffCopy, RelativePath: scenario.name,
				WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffCommand{
					SourceDirectory: &scenario.directory, AttemptAtomicMove: true, VerifyFolder: scenario.directory,
					Destination: protocol.WorkspaceLocalHandoffDestination{
						RuntimeID: "rt-destination", ProjectResourceID: "destination",
						Path: destination, DirectoryRoot: destination, RelativePath: scenario.name,
					},
				},
			}
			result := daemon.runRemoteReview(t.Context(), command)
			if scenario.collision || scenario.symlink {
				require.True(t, result.FileOperationRejected)
				require.False(t, result.EffectsUnknown)
				require.Nil(t, result.WorkspaceLocalHandoff)
				assertWorkspaceLocalHandoffBytes(t, source, filepath.Join(scenario.name, leaf), payload)
				if scenario.collision {
					require.Equal(t, protocol.WorkspaceLocalHandoffDestinationConflict, result.Error)
					assertWorkspaceLocalHandoffBytes(t, destination, scenario.name, []byte("existing destination"))
				} else {
					_, err := os.Lstat(to)
					require.ErrorIs(t, err, os.ErrNotExist)
				}
				return
			}
			require.Empty(t, result.Error)
			require.Equal(t, &protocol.WorkspaceLocalHandoffResult{Moved: true, Directory: scenario.directory, Bytes: int64(len(payload))}, result.WorkspaceLocalHandoff)
			_, err = os.Lstat(from)
			require.ErrorIs(t, err, os.ErrNotExist)
			after, err := os.Lstat(to)
			require.NoError(t, err)
			afterLeaf, err := os.Lstat(filepath.Join(to, leaf))
			require.NoError(t, err)
			require.True(t, os.SameFile(before, after), "top-level entry should keep the original inode")
			require.True(t, os.SameFile(beforeLeaf, afterLeaf), "nested contents should keep their original inode")
			assertWorkspaceLocalHandoffBytes(t, destination, filepath.Join(scenario.name, leaf), payload)
			if scenario.directory {
				require.DirExists(t, filepath.Join(to, "empty"))
			}
			if scenario.name == "file" {
				restartWorkspaceTransferTestRuntime(t, daemon)
				recovery := command
				recovery.ID, recovery.Action = "read-move-proof", protocol.WorkspaceLocalHandoffRecoverMove
				proven := daemon.runRemoteReview(t.Context(), recovery)
				require.Empty(t, proven.Error)
				require.Equal(t, result.WorkspaceLocalHandoff, proven.WorkspaceLocalHandoff)

				unrelated := recovery
				unrelated.CommandID = "another-move"
				require.True(t, daemon.runRemoteReview(t.Context(), unrelated).EffectsUnknown)
				require.NoError(t, os.Rename(to, to+"-original"))
				require.NoError(t, os.WriteFile(to, payload, 0o600))
				replaced := daemon.runRemoteReview(t.Context(), recovery)
				require.True(t, replaced.EffectsUnknown)
				require.Nil(t, replaced.WorkspaceLocalHandoff)
				assertWorkspaceLocalHandoffBytes(t, destination, scenario.name+"-original", payload)
				assertWorkspaceLocalHandoffBytes(t, destination, scenario.name, payload)
				_, err := os.Lstat(from)
				require.ErrorIs(t, err, os.ErrNotExist)
			}
		})
	}
	require.Zero(t, unexpectedCalls.Load())
}

func TestWorkspaceLocalHandoffCopiesWithoutRemovingSourceAcrossDevices(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the cross-device fixture uses Linux shared memory")
	}
	source := t.TempDir()
	destination, err := os.MkdirTemp("/dev/shm", "multica-handoff-test-")
	if err != nil {
		t.Skipf("no writable shared memory device: %v", err)
	}
	t.Cleanup(func() { require.NoError(t, os.RemoveAll(destination)) })
	fromInfo, err := os.Stat(source)
	require.NoError(t, err)
	targetInfo, err := os.Stat(destination)
	require.NoError(t, err)
	if workspacefiles.SameWorkspaceFileDevice(fromInfo, targetInfo) {
		t.Skip("the fixture directories are on the same filesystem")
	}

	daemon, unexpectedCalls := workspaceLocalHandoffChild(t)
	payload := []byte("source retained across filesystem boundaries")
	require.NoError(t, os.WriteFile(filepath.Join(source, "note"), payload, 0o600))
	file := false
	result := daemon.runRemoteReview(t.Context(), protocol.LocalReviewCommand{
		ID: "move-across-devices", CommandID: "move-across-devices", ClaimToken: "claim", WorkspaceID: "ws-leader",
		RuntimeID: "rt-leader", ActorID: "actor", FileID: "selected",
		ProjectResourceID: "source", Path: source, DirectoryRoot: source,
		Action: protocol.WorkspaceLocalHandoffCopy, RelativePath: "note",
		WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffCommand{
			SourceDirectory: &file, AttemptAtomicMove: true,
			Destination: protocol.WorkspaceLocalHandoffDestination{
				RuntimeID: "rt-destination", ProjectResourceID: "destination",
				Path: destination, DirectoryRoot: destination, RelativePath: "note",
			},
		},
	})
	digest := sha256.Sum256(payload)
	require.Empty(t, result.Error)
	require.Equal(t, &protocol.WorkspaceLocalHandoffResult{Bytes: int64(len(payload)), SHA256: hex.EncodeToString(digest[:])}, result.WorkspaceLocalHandoff)
	assertWorkspaceLocalHandoffBytes(t, source, "note", payload)
	assertWorkspaceLocalHandoffBytes(t, destination, "note", payload)
	require.Zero(t, unexpectedCalls.Load())
}
