package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const maxWorkspaceReviewGitVersions = 128

type workspaceReviewGitGrant struct {
	target, filePath string
	comparison       bool
}

type workspaceReviewIndexAnchor struct {
	indexID, head, branch string
}

// Peer requests are sequential. The checkout lock also guards this admission
// state, which expires with the authorized session.
type workspaceReviewGitState struct {
	index    workspaceReviewIndexAnchor
	versions map[string]workspaceReviewGitGrant
	order    []string
}

func (s *workspaceReviewGitState) grantVersion(id string, grant workspaceReviewGitGrant) {
	if id == "" {
		return
	}
	if prior, exists := s.versions[id]; exists {
		grant.comparison = grant.comparison || prior.comparison
		if grant.filePath == "" {
			grant.filePath = prior.filePath
		}
	} else {
		if len(s.order) == maxWorkspaceReviewGitVersions {
			delete(s.versions, s.order[0])
			s.order = s.order[1:]
		}
		s.order = append(s.order, id)
	}
	if s.versions == nil {
		s.versions = make(map[string]workspaceReviewGitGrant)
	}
	s.versions[id] = grant
}

func (s *workspaceReviewGitState) permits(request workspacereviewpeer.GitReviewRequest) bool {
	if request.Action == "index" {
		return request.IndexSide == "overview" || s.index.indexID != "" && s.index == (workspaceReviewIndexAnchor{request.IndexID, request.Head, request.Branch})
	}
	if request.Action == "git_manifest" && request.VersionID == "" {
		return true
	}
	grant, ok := s.versions[request.VersionID]
	if !ok || grant.target != request.Target {
		return false
	}
	switch request.Action {
	case "git_manifest", "files":
		return grant.comparison
	case "file", "context":
		return grant.filePath != "" && grant.filePath == request.FilePath
	default:
		return false
	}
}

func (d *Daemon) readWorkspaceReviewGitPage(ctx context.Context, session *workspaceReviewSession, target workspaceReviewPeerTarget, request workspacereviewpeer.Request) (json.RawMessage, error) {
	if session.scope.kind != "checkout" || request.Path != "" {
		return nil, errWorkspaceReviewPeerScope
	}
	if request.Operation == workspacereviewpeer.GitReviewCapabilities {
		root, err := worktreeGit(ctx, target.path, "rev-parse", "--show-toplevel")
		if err != nil || root != target.path {
			return nil, errWorkspaceReviewPeerScope
		}
		return json.RawMessage(`{"git_review":true}`), nil
	}
	git := request.GitReviewRequest
	proof := workspaceReviewGitProof{scope: session.scope, target: target, now: time.Now()}
	allowed := session.git.permits(git)
	if git.Grant != "" {
		allowed = proof.accepts(git)
	}
	if !allowed {
		return nil, errWorkspaceReviewPeerScope
	}
	scope := session.scope
	read := worktreeReviewRequest{
		Action: git.Action, Scope: "checkout", WorkspaceID: scope.workspace, RuntimeID: scope.runtime,
		TaskID: scope.task, ProjectResourceID: scope.resource, Path: target.path, Target: git.Target,
		GitScope: git.GitScope, CommitSHA: git.CommitSHA, VersionID: git.VersionID, FilePath: git.FilePath,
		IndexSide: protocol.LocalReviewIndexSide(git.IndexSide), IndexID: git.IndexID, Branch: git.Branch, Head: git.Head,
		Offset: git.Offset, Limit: int(request.Limit), GitMetadataOnly: git.Action == "git_manifest" && git.VersionID == "",
	}
	reviewScope, err := d.checkoutReviewScope(ctx, pagedReviewContext{request: read, path: target.path})
	if err != nil {
		return nil, err
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, "/worktrees/review", nil)
	if err != nil {
		return nil, err
	}
	capture := &localReviewCapture{header: http.Header{}, status: http.StatusOK}
	d.pagedReviewRead(capture, httpRequest, reviewScope)
	if capture.status != http.StatusOK {
		return nil, errWorkspaceReviewPeerCommand
	}
	if capture.body.Len() == 0 {
		return nil, workspacereviewpeer.ErrTooLarge
	}
	return session.git.project(git, capture.body.Bytes(), proof)
}

func (s *workspaceReviewGitState) project(request workspacereviewpeer.GitReviewRequest, raw json.RawMessage, proof workspaceReviewGitProof) (json.RawMessage, error) {
	switch request.Action {
	case "git_manifest", "files":
		var manifest pagedReviewManifest
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return nil, err
		}
		var token string
		grant := workspaceReviewGitGrant{target: manifest.Header.Target, comparison: request.VersionID == "", filePath: request.FilePath}
		if request.Action == "git_manifest" {
			token = proof.sign(gitReviewVersionSubject(manifest.VersionID, grant))
		}
		rows := manifest.Page.Files
		projected, err := fitWorkspaceReviewPage(len(rows), func(count int) (json.RawMessage, error) {
			manifest.Page.Files = rows[:count]
			manifest.Page.NextOffset = request.Offset + count
			manifest.Page.HasMore = manifest.Page.NextOffset < manifest.Page.TotalFiles
			return json.Marshal(struct {
				pagedReviewManifest
				Grant string `json:"git_grant,omitempty"`
			}{manifest, token})
		})
		if err == nil && request.Action == "git_manifest" {
			s.grantVersion(manifest.VersionID, grant)
		}
		return projected, err
	case "index":
		if len(raw) > workspaceReviewResultBudget {
			return nil, workspacereviewpeer.ErrTooLarge
		}
		var view localIndexView
		if err := json.Unmarshal(raw, &view); err != nil {
			return nil, err
		}
		var token string
		switch request.IndexSide {
		case "overview":
			s.index = workspaceReviewIndexAnchor{view.Status.IndexID, view.Status.Head, view.Status.Branch}
			token = proof.sign(gitReviewIndexSubject(s.index))
		case "staged":
			grant := workspaceReviewGitGrant{target: view.Status.Branch, filePath: request.FilePath}
			s.grantVersion(view.StagedVersionID, grant)
			token = proof.sign(gitReviewVersionSubject(view.StagedVersionID, grant))
		case "unstaged":
			grant := workspaceReviewGitGrant{target: view.Status.Branch, filePath: request.FilePath}
			s.grantVersion(view.UnstagedVersionID, grant)
			token = proof.sign(gitReviewVersionSubject(view.UnstagedVersionID, grant))
		}
		if token == "" {
			return raw, nil
		}
		projected, err := json.Marshal(struct {
			localIndexView
			Grant string `json:"git_grant"`
		}{view, token})
		if err == nil && len(projected) > workspaceReviewResultBudget {
			return raw, nil
		}
		return projected, err
	case "file", "context":
		if len(raw) <= workspaceReviewResultBudget {
			return raw, nil
		}
		var file pagedReviewFile
		if err := json.Unmarshal(raw, &file); err != nil {
			return nil, err
		}
		if file.Page == nil {
			return nil, workspacereviewpeer.ErrTooLarge
		}
		lines, hasMore := file.Page.Lines, file.Page.HasMore
		return fitWorkspaceReviewPage(len(lines), func(count int) (json.RawMessage, error) {
			file.Page.Lines = lines[:count]
			file.Page.NextLine = int64(request.Offset + count)
			file.Page.HasMore = hasMore || count < len(lines)
			return json.Marshal(file)
		})
	default:
		return nil, errWorkspaceReviewPeerCommand
	}
}
