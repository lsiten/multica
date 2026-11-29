package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"path"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
)

func (d *Daemon) readWorkspaceReviewPeerPreview(ctx context.Context, target workspaceReviewPeerTarget, request workspacereviewpeer.Request) (json.RawMessage, error) {
	if !workspacefiles.SupportsHandoff() {
		return nil, errWorkspaceReviewPeerScope
	}
	limit := int(request.Limit)
	if limit == 0 {
		limit = workspacereviewpeer.MaxPreviewBytes
	}
	if limit > workspacereviewpeer.MaxPreviewBytes || request.Cursor != "" || request.Ref != "" {
		return nil, errWorkspaceReviewPeerCommand
	}
	page, err := d.readScopedWorkspaceText(ctx, target, workspaceFilePageRequest{
		path: request.Path, offset: int(request.PreviewOffset), limit: limit, strictText: true, revision: request.ContentRevision,
	})
	if err != nil {
		if request.ContentRevision != "" && (errors.Is(err, errWorkspaceFilePageRevision) || errors.Is(err, errWorkspaceFilePageChanged)) {
			return json.RawMessage(`{"file_changed":true}`), nil
		}
		return nil, err
	}
	raw, err := json.Marshal(page)
	if err != nil {
		return nil, err
	}
	if len(raw) > workspaceReviewResultBudget {
		return nil, workspacereviewpeer.ErrTooLarge
	}
	return raw, nil
}

func (d *Daemon) readScopedWorkspaceText(ctx context.Context, target workspaceReviewPeerTarget, request workspaceFilePageRequest) (workspaceFileContentPage, error) {
	parent, err := d.openWorkspaceReadParent(ctx, target, request.path)
	if err != nil {
		return workspaceFileContentPage{}, errWorkspaceReviewPeerScope
	}
	defer parent.Close()
	name := path.Base(request.path)
	entry, err := parent.Lstat(name)
	if err != nil || !entry.Mode().IsRegular() {
		return workspaceFileContentPage{}, errWorkspaceReviewPeerScope
	}
	source, err := openWorkspaceRegularEntry(parent, name, entry)
	if err != nil {
		if errors.Is(err, errWorkspaceFilePageChanged) {
			return workspaceFileContentPage{}, err
		}
		return workspaceFileContentPage{}, errWorkspaceReviewPeerScope
	}
	defer source.file.Close()
	if request.offset > 0 && int64(request.offset) >= source.info.Size() {
		if request.revision != workspaceFileContentRevision(source.file, source.info) {
			return workspaceFileContentPage{}, errWorkspaceFilePageRevision
		}
		return workspaceFileContentPage{}, errWorkspaceReviewPeerCommand
	}
	page, err := readWorkspaceFileContentPage(ctx, source, request)
	if err != nil {
		return workspaceFileContentPage{}, err
	}
	if !source.matches(parent, name, page.Revision) {
		return workspaceFileContentPage{}, errWorkspaceFilePageChanged
	}
	return page, nil
}
