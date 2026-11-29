package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
)

type localIndexView struct {
	UnstagedVersionID string                  `json:"unstaged_version_id,omitempty"`
	StagedVersionID   string                  `json:"staged_version_id,omitempty"`
	Kind              string                  `json:"kind"`
	VersionID         string                  `json:"version_id,omitempty"`
	Status            localreview.IndexStatus `json:"status"`
}

func (d *Daemon) localIndexRead(w http.ResponseWriter, r *http.Request, scope pagedReviewContext) {
	request := scope.request
	if !request.IndexSide.ValidFor(request.Scope, request.Action) || (request.IndexSide == "overview" && request.FilePath != "") {
		http.Error(w, "invalid checkout index side", http.StatusBadRequest)
		return
	}
	status, err := localreview.ReadIndexStatus(r.Context(), scope.path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	view := localIndexView{Kind: "index", Status: status}
	if request.IndexSide != "overview" {
		if request.IndexSide != "" && request.FilePath != "" {
			if request.IndexID != status.IndexID || request.Head != status.Head || request.Branch != status.Branch ||
				!slices.ContainsFunc(status.Files, func(file localreview.IndexFile) bool {
					if request.IndexSide == "staged" {
						return file.Staged && (file.Path == request.FilePath || file.IndexCode == "R" && file.OldPath == request.FilePath)
					}
					return (file.Unstaged || file.Untracked) && (file.Path == request.FilePath || file.WorkingCode == "R" && file.OldPath == request.FilePath)
				}) {
				http.Error(w, localreview.ErrSnapshotContentChanged.Error(), http.StatusConflict)
				return
			}
		}
		if err := fillLocalIndexSnapshots(r.Context(), scope, &view); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(w).Encode(view); err != nil {
		d.logger.Debug("index status response interrupted", "error", err)
	}
}

func fillLocalIndexSnapshots(ctx context.Context, scope pagedReviewContext, view *localIndexView) error {
	status := view.Status
	side := scope.request.IndexSide
	hasStaged, hasUnstaged, conflicted := false, false, false
	for _, file := range status.Files {
		hasStaged = hasStaged || file.Staged
		hasUnstaged = hasUnstaged || file.Unstaged
		conflicted = conflicted || file.Conflicted
	}
	staged := !conflicted && hasStaged && (side == "" || side == "staged")
	unstaged := !conflicted && hasUnstaged && (side == "" || side == "unstaged")
	if side != "" && !staged && !unstaged {
		return nil
	}
	store, err := localreview.OpenBlobStore(scope.root, 64<<20)
	if err != nil {
		return err
	}
	defer store.Close()
	release, err := store.BeginRead(ctx, time.Now())
	if err != nil {
		return err
	}
	defer release()
	snapshot := localreview.IndexSnapshotRequest{Repository: scope.path, IndexID: status.IndexID}
	if side == "" {
		version, err := store.CaptureWorking(ctx, localreview.WorkingVersionRequest{Path: scope.path, Target: status.Branch})
		if err != nil {
			return err
		}
		after, err := localreview.ReadIndexStatus(ctx, scope.path)
		if err != nil {
			return err
		}
		if status.IndexID != after.IndexID || status.Head != after.Head || status.Branch != after.Branch {
			return localreview.ErrIndexStateChanged
		}
		view.VersionID, err = store.SaveVersion(ctx, version)
		if err != nil {
			return err
		}
	} else {
		snapshot.FilePath = scope.request.FilePath
	}
	saveSide := func(version localreview.ReviewVersion, err error) (string, error) {
		if err != nil {
			return "", err
		}
		if side != "" && (version.Header.Head != status.Head || version.Header.Branch != status.Branch) {
			return "", localreview.ErrIndexStateChanged
		}
		if snapshot.FilePath != "" && (len(version.Files) != 1 || version.Files[0].Path != snapshot.FilePath) {
			return "", localreview.ErrSnapshotContentChanged
		}
		return store.SaveVersion(ctx, version)
	}
	if unstaged {
		view.UnstagedVersionID, err = saveSide(store.CaptureUnstaged(ctx, snapshot))
		if err != nil {
			return err
		}
	}
	if staged {
		view.StagedVersionID, err = saveSide(store.CaptureStaged(ctx, snapshot))
	}
	return err
}
