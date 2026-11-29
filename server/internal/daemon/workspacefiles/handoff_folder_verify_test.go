//go:build linux || darwin

package workspacefiles

import (
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestVerifiedFolderTrashRechecksRenamedTreeAndProtectsReplacement(t *testing.T) {
	for _, replace := range []bool{false, true} {
		name := "rollback"
		if replace {
			name = "unknown"
		}
		t.Run(name, func(t *testing.T) {
			scope, _ := fixture(t)
			writeHandoffArchiveTree(t, scope.Working, "tree", false)
			target := HandoffPath{Root: scope.Working, Path: "tree"}
			manifest, err := handoffFolderManifest(t.Context(), target)
			require.NoError(t, err)
			operation := request("verified-folder-trash", protocol.WorkspaceFileOperation{
				Kind: protocol.WorkspaceTrash, Path: target.Path, ExpectedDirectory: true,
				ExpectedFileID: uuid.NewString(), ExpectedSHA256: hex.EncodeToString(manifest.SHA256[:]),
			})
			operation.OperationID = uuid.NewString()
			payload := path.Join(recordsPath, receiptKey(operation.CommandID)+".payload")
			ctx := &afterPreparedFolderRename{Context: t.Context(), storage: scope.Storage, path: payload, mutate: func() {
				require.NoError(t, scope.Storage.WriteFile(path.Join(payload, "script.sh"), []byte("mutate"), 0o700))
				if replace {
					require.NoError(t, scope.Working.Mkdir("tree", 0o700))
					require.NoError(t, scope.Working.WriteFile("tree/replacement", []byte("keep"), 0o600))
				}
			}}
			_, err = Apply(ctx, scope, operation)
			require.True(t, ctx.changed, "test never reached the recoverable rename")
			if replace {
				require.ErrorIs(t, err, ErrOperationUnconfirmed)
				assertHandoffContent(t, HandoffPath{Root: scope.Storage, Path: path.Join(payload, "script.sh")}, "mutate")
				assertHandoffContent(t, HandoffPath{Root: scope.Working, Path: "tree/replacement"}, "keep")
				_, err := Apply(t.Context(), scope, operation)
				require.ErrorIs(t, err, ErrOperationUnconfirmed)
				page, err := ListTrash(t.Context(), scope, TrashPageRequest{Limit: 100})
				require.NoError(t, err)
				require.Len(t, page.Entries, 1)
				require.Equal(t, operation.CommandID, page.Entries[0].RecoveryID)
				require.True(t, page.Entries[0].Directory)
			} else {
				require.ErrorIs(t, err, ErrOperationRejected)
				require.ErrorIs(t, err, ErrHandoffIntegrity)
				assertHandoffAbsent(t, HandoffPath{Root: scope.Storage, Path: payload})
				assertHandoffContent(t, HandoffPath{Root: scope.Working, Path: "tree/script.sh"}, "mutate")
				_, err := Apply(t.Context(), scope, operation)
				require.ErrorIs(t, err, ErrOperationRejected)
			}
		})
	}
}

type afterPreparedFolderRename struct {
	context.Context
	storage *os.Root
	path    string
	mutate  func()
	changed bool
}

func (c *afterPreparedFolderRename) Err() error {
	if !c.changed {
		if _, err := c.storage.Lstat(c.path); !errors.Is(err, os.ErrNotExist) {
			if err != nil {
				return err
			}
			c.changed = true
			c.mutate()
		}
	}
	return c.Context.Err()
}
