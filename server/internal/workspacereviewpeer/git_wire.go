package workspacereviewpeer

import (
	"io/fs"
	"strings"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type GitReviewRequest struct {
	Action    string `json:"action,omitempty"`
	Target    string `json:"target,omitempty"`
	GitScope  string `json:"git_scope,omitempty"`
	CommitSHA string `json:"commit_sha,omitempty"`
	VersionID string `json:"version_id,omitempty"`
	FilePath  string `json:"file_path,omitempty"`
	IndexSide string `json:"index_side,omitempty"`
	IndexID   string `json:"index_id,omitempty"`
	Head      string `json:"head,omitempty"`
	Branch    string `json:"branch,omitempty"`
	Offset    int    `json:"offset,omitempty"`
	Grant     string `json:"git_grant,omitempty"`
}

func (r Request) validateGitReview() error {
	git := r.GitReviewRequest
	if r.Path != "" || r.Ref != "" || r.Cursor != "" || r.ContentRevision != "" || r.Limit > MaxPageItems ||
		git.Offset < 0 || git.Offset > 1<<31-1 || !boundedText(git.Target, 250) || strings.HasPrefix(git.Target, "-") ||
		(git.FilePath != "" && (!fs.ValidPath(git.FilePath) || git.FilePath == "." ||
			strings.ContainsAny(git.FilePath, "\\:") || !boundedText(git.FilePath, 3072))) {
		return ErrBadRequest
	}
	allowed := GitReviewRequest{Action: git.Action}
	if git.Grant != "" && (!validGitReviewGrant(git.Grant) ||
		(git.VersionID == "" && !(git.Action == "index" && git.IndexSide != "overview"))) {
		return ErrBadRequest
	}
	allowed.Grant = git.Grant
	switch git.Action {
	case "git_manifest":
		if git.VersionID != "" {
			if !protocol.ValidWorkspaceContentRevision(git.VersionID) || git.FilePath == "" {
				return ErrBadRequest
			}
			allowed.VersionID, allowed.FilePath, allowed.Target = git.VersionID, git.FilePath, git.Target
		} else {
			allowed.GitScope = git.GitScope
			switch git.GitScope {
			case "branch":
				if strings.TrimSpace(git.Target) == "" {
					return ErrBadRequest
				}
				allowed.Target = git.Target
			case "commit":
				if !validGitReviewOID(git.CommitSHA) {
					return ErrBadRequest
				}
				allowed.CommitSHA = git.CommitSHA
			default:
				return ErrBadRequest
			}
		}
	case "files", "file", "context":
		if !protocol.ValidWorkspaceContentRevision(git.VersionID) {
			return ErrBadRequest
		}
		allowed.VersionID, allowed.Target, allowed.Offset = git.VersionID, git.Target, git.Offset
		if git.Action != "files" {
			if git.FilePath == "" {
				return ErrBadRequest
			}
			allowed.FilePath = git.FilePath
		}
	case "index":
		allowed.IndexSide = git.IndexSide
		switch git.IndexSide {
		case "overview":
		case "staged", "unstaged":
			if git.FilePath == "" || git.Branch == "" || !boundedText(git.Branch, 250) ||
				!validGitReviewOID(git.Head) || !protocol.ValidWorkspaceContentRevision(git.IndexID) {
				return ErrBadRequest
			}
			allowed.FilePath, allowed.Branch, allowed.Head, allowed.IndexID = git.FilePath, git.Branch, git.Head, git.IndexID
		default:
			return ErrBadRequest
		}
	default:
		return ErrBadRequest
	}
	if git != allowed {
		return ErrBadRequest
	}
	return nil
}

func validGitReviewGrant(value string) bool {
	return len(value) == 80 && !strings.ContainsFunc(value, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	})
}

func validGitReviewOID(value string) bool {
	return (len(value) == 40 || len(value) == 64) && !strings.ContainsFunc(value, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	})
}
