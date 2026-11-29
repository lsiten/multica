package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Leave room for the response object and ten-digit request ID.
const workspaceReviewResultBudget = workspacereviewpeer.MaxResponseBytes - 64
const workspaceReviewDefaultPage = 40
const maxWorkspaceReviewRepositoryBytes = 8 * workspacereviewpeer.MaxResponseBytes

type workspaceReviewOverview struct {
	Branch     string `json:"branch"`
	Head       string `json:"head"`
	Dirty      bool   `json:"dirty"`
	Staged     int    `json:"staged"`
	Unstaged   int    `json:"unstaged"`
	Untracked  int    `json:"untracked"`
	Conflicted int    `json:"conflicted"`
}

type workspaceReviewDirectoryPage struct {
	workspaceDirectoryPage
	NextCursor string `json:"next_cursor,omitempty"`
}

type workspaceReviewHistoryPage struct {
	localreview.CheckoutHistoryPage
	NextCursor string `json:"next_cursor,omitempty"`
}

type workspaceReviewReferencesPage struct {
	Branches     *[]string `json:"branches,omitempty"`
	Repositories *[]string `json:"repositories,omitempty"`
	HasMore      bool      `json:"has_more"`
	NextCursor   string    `json:"next_cursor,omitempty"`
	Revision     string    `json:"listing_revision,omitempty"`
}

type workspaceReviewRepositorySnapshot struct {
	paths    []string
	revision string
}

func (d *Daemon) readWorkspaceReviewPeer(ctx context.Context, session *workspaceReviewSession, target workspaceReviewPeerTarget, request workspacereviewpeer.Request) (json.RawMessage, error) {
	if request.Operation == workspacereviewpeer.FileSearch {
		if !target.unchanged() {
			return nil, errWorkspaceReviewPeerScope
		}
		return d.readWorkspaceReviewPeerSearch(ctx, target, *request.Search)
	}
	gate := workspaceReviewPeerReadGate(request.Operation)
	if gate != nil {
		if err := gate.Lock(ctx); err != nil {
			return nil, err
		}
		defer gate.Unlock()
	}
	if !target.unchanged() {
		return nil, errWorkspaceReviewPeerScope
	}
	if request.Operation == workspacereviewpeer.GitReview || request.Operation == workspacereviewpeer.GitReviewCapabilities {
		return d.readWorkspaceReviewGitPage(ctx, session, target, request)
	}
	if request.Operation == workspacereviewpeer.FilePreview {
		return d.readWorkspaceReviewPeerPreview(ctx, target, request)
	}
	offset, revision, err := session.readCursor(request)
	if err != nil {
		return nil, err
	}
	limit := int(request.Limit)
	if limit == 0 {
		limit = workspaceReviewDefaultPage
	}
	switch request.Operation {
	case workspacereviewpeer.ListDirectories:
		return d.readWorkspaceReviewPeerDirectory(ctx, session, target, request, workspaceDirectoryBounds{offset: offset, limit: limit, revision: revision})
	case workspacereviewpeer.GitRepositories:
		bounds := workspaceDirectoryBounds{offset: offset, limit: limit, revision: revision}
		if offset > 0 {
			if revision != session.repos.revision {
				return nil, errWorkspaceReviewPeerCommand
			}
			return workspaceReviewReferences(session, request, session.repos.paths, bounds)
		}
		repos, err := localreview.WorkspaceRepositories(ctx, target.path)
		if err != nil {
			return nil, err
		}
		return workspaceReviewReferences(session, request, workspaceReviewRepoPaths(target.path, repos), bounds)
	case workspacereviewpeer.GitOverview, workspacereviewpeer.GitBranches, workspacereviewpeer.GitHistory:
		path, err := target.resolve(request.Path)
		if err != nil {
			return nil, err
		}
		return workspaceReviewGit(ctx, session, path, request, workspaceDirectoryBounds{offset: offset, limit: limit, revision: revision})
	default:
		return nil, errWorkspaceReviewPeerCommand
	}
}

func workspaceReviewPeerReadGate(operation workspacereviewpeer.Operation) *reviewOperationGate {
	switch operation {
	case workspacereviewpeer.ListDirectories, workspacereviewpeer.FilePreview:
		return nil
	case workspacereviewpeer.GitHistory, workspacereviewpeer.GitBranches, workspacereviewpeer.GitRepositories, workspacereviewpeer.GitReviewCapabilities:
		return &workspaceGitMetadataReads
	default:
		return &localReviewOperations
	}
}

func workspaceReviewGit(ctx context.Context, session *workspaceReviewSession, path string, request workspacereviewpeer.Request, bounds workspaceDirectoryBounds) (json.RawMessage, error) {
	if request.Operation != workspacereviewpeer.GitHistory {
		root, err := worktreeGit(ctx, path, "rev-parse", "--show-toplevel")
		if err != nil || root != path {
			return nil, errWorkspaceReviewPeerScope
		}
	}
	switch request.Operation {
	case workspacereviewpeer.GitOverview:
		status, err := localreview.ReadIndexStatus(ctx, path)
		if err != nil {
			return nil, err
		}
		summary := workspaceReviewOverview{Branch: status.Branch, Head: status.Head, Dirty: len(status.Files) > 0}
		for _, file := range status.Files {
			if file.Staged {
				summary.Staged++
			}
			if file.Unstaged {
				summary.Unstaged++
			}
			if file.Untracked {
				summary.Untracked++
			}
			if file.Conflicted {
				summary.Conflicted++
			}
		}
		return json.Marshal(summary)
	case workspacereviewpeer.GitBranches:
		refs, err := localreview.CheckoutReferences(ctx, path)
		if err != nil {
			return nil, err
		}
		return workspaceReviewReferences(session, request, refs, bounds)
	case workspacereviewpeer.GitHistory:
		anchor := request.Ref
		if bounds.revision != "" {
			anchor = bounds.revision
		}
		page, err := localreview.CheckoutHistoryAtRoot(ctx, path, anchor, localreview.FilePageRequest{Offset: bounds.offset, Limit: bounds.limit})
		if err != nil {
			if bounds.offset > 0 && errors.Is(err, localreview.ErrCheckoutHistoryChanged) {
				return json.RawMessage(`{"git_history_changed":true}`), nil
			}
			return nil, err
		}
		return fitWorkspaceReviewPage(len(page.Commits), func(count int) (json.RawMessage, error) {
			response := workspaceReviewHistoryPage{CheckoutHistoryPage: page}
			response.Commits = page.Commits[:count]
			response.NextOffset = bounds.offset + count
			response.HasMore = page.HasMore || count < len(page.Commits)
			if response.HasMore {
				response.NextCursor = session.makeCursor(request, response.NextOffset, page.Head)
			}
			return json.Marshal(response)
		})
	default:
		return nil, errWorkspaceReviewPeerCommand
	}
}

func workspaceReviewRepoPaths(root string, repositories []string) []string {
	paths := make([]string, 0, len(repositories))
	for _, repo := range repositories {
		relative, err := filepath.Rel(root, repo)
		switch {
		case err != nil:
		case relative == ".":
			paths = append(paths, "")
		case protocol.ValidWorkspaceOperationPath(filepath.ToSlash(relative)):
			paths = append(paths, filepath.ToSlash(relative))
		}
	}
	return paths
}

func workspaceReviewReferences(session *workspaceReviewSession, request workspacereviewpeer.Request, items []string, bounds workspaceDirectoryBounds) (json.RawMessage, error) {
	revision := bounds.revision
	if request.Operation == workspacereviewpeer.GitBranches || bounds.offset == 0 {
		serialized := strings.Join(items, "\x00")
		if request.Operation == workspacereviewpeer.GitRepositories && len(serialized) > maxWorkspaceReviewRepositoryBytes {
			return nil, workspacereviewpeer.ErrTooLarge
		}
		sum := sha256.Sum256([]byte(serialized))
		revision = hex.EncodeToString(sum[:])
		if bounds.revision != "" && bounds.revision != revision {
			return nil, errWorkspaceReviewPeerCommand
		}
		if request.Operation == workspacereviewpeer.GitRepositories {
			session.repos = workspaceReviewRepositorySnapshot{paths: items, revision: revision}
		}
	}
	offset := min(bounds.offset, len(items))
	count := min(bounds.limit, len(items)-offset)
	return fitWorkspaceReviewPage(count, func(count int) (json.RawMessage, error) {
		end := offset + count
		response := workspaceReviewReferencesPage{HasMore: end < len(items), Revision: revision}
		page := items[offset:end]
		if request.Operation == workspacereviewpeer.GitBranches {
			response.Branches = &page
		} else {
			response.Repositories = &page
		}
		if response.HasMore {
			response.NextCursor = session.makeCursor(request, end, revision)
		}
		return json.Marshal(response)
	})
}

func (d *Daemon) readWorkspaceReviewPeerDirectory(ctx context.Context, session *workspaceReviewSession, target workspaceReviewPeerTarget, request workspacereviewpeer.Request, bounds workspaceDirectoryBounds) (json.RawMessage, error) {
	path, err := target.resolve(request.Path)
	if err != nil {
		return nil, err
	}
	relative, err := filepath.Rel(target.path, path)
	if err != nil {
		return nil, errWorkspaceReviewPeerScope
	}
	scope := session.scope
	location := workspaceDirectoryLocation{
		caller:    workspaceDirectoryCaller{actorID: scope.actor, runtimeID: scope.runtime, taskID: scope.task},
		workspace: scope.workspace, resource: scope.resource, ownerRoot: target.bound, root: target.path, relative: relative,
	}
	bounds.peer = true
	bounds.relayPosition = request.DirectoryOffset != 0
	full, err := d.workspaceDirectoryCache.readPage(ctx, location, bounds)
	if err != nil {
		if bounds.revision != "" && errors.Is(err, errWorkspaceDirectoryListChanged) {
			return json.RawMessage(`{"directory_changed":true}`), nil
		}
		return nil, err
	}
	full.Path = request.Path
	// Trim the encoded page without revisiting the filesystem. The offset
	// after its last visible entry still counts names excluded by this read.
	return fitWorkspaceReviewPage(len(full.Entries), func(count int) (json.RawMessage, error) {
		page := full
		if count < len(full.Entries) {
			page.Entries = full.Entries[:count]
			page.NextOffset = full.entryNextOffsets[count-1]
			page.HasMore = true
		}
		response := workspaceReviewDirectoryPage{workspaceDirectoryPage: page}
		if page.HasMore {
			response.NextCursor = session.makeCursor(request, page.NextOffset, page.ListingRevision)
		}
		return json.Marshal(response)
	})
}

func fitWorkspaceReviewPage(count int, build func(int) (json.RawMessage, error)) (json.RawMessage, error) {
	for {
		raw, err := build(count)
		if err != nil || len(raw) <= workspaceReviewResultBudget {
			return raw, err
		}
		if count <= 1 {
			return nil, workspacereviewpeer.ErrTooLarge
		}
		count /= 2
	}
}
