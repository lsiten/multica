package handler

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) observeWorkspaceItem(ctx context.Context, directory workspaceFileDirectory, item protocol.WorkspaceItemMetadata) (protocol.WorkspaceItem, error) {
	var result protocol.WorkspaceItem
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	host, err := lockWorkspaceFileHost(ctx, q, directory)
	if err != nil {
		return result, err
	}
	if err := checkWorkspaceFileRead(ctx, q, directory, host.Revision); err != nil {
		return result, err
	}
	active, err := q.GetWorkspaceFileActivePath(ctx, db.GetWorkspaceFileActivePathParams{
		WorkspaceID: directory.workspaceID, DirectoryKey: directory.key, PathKey: workspaceFileDigest(item.Path),
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		if directory.identityAmbiguous {
			return result, errWorkspaceFileUnavailable
		}
	case err != nil:
		return result, err
	case active.RelativePath != item.Path || active.Directory != *item.Directory:
		return result, errWorkspaceFileUnavailable
	}
	resources, err := observeWorkspaceFilesInTransaction(ctx, q, directory, []workspaceFileObservation{{Path: item.Path, Directory: *item.Directory}}, true)
	if err != nil {
		return result, err
	}
	entry, ok := resources[item.Path]
	if !ok || !entry.ID.Valid {
		return result, errWorkspaceFileUnavailable
	}
	if err := tx.Commit(ctx); err != nil {
		return result, err
	}
	return protocol.WorkspaceItem{
		Path: item.Path, Directory: *item.Directory, Size: item.Size, FileID: uuidToString(entry.ID),
		DirectoryID: directory.key, DirectoryRevision: host.Revision, ContentRevision: item.ContentRevision,
	}, nil
}
