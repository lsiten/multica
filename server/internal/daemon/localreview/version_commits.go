package localreview

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
)

var ErrCheckoutHistoryChanged = errors.New("checkout history changed")

type VersionCommit struct {
	SHA     string `json:"sha"`
	Subject string `json:"subject"`
}
type VersionCommitPage struct {
	Commits    []VersionCommit `json:"commits"`
	NextOffset int             `json:"next_offset"`
	HasMore    bool            `json:"has_more"`
}

func (v ReviewVersion) CommitPage(ctx context.Context, request FilePageRequest) (VersionCommitPage, error) {
	page := VersionCommitPage{Commits: []VersionCommit{}, NextOffset: request.Offset}
	if request.Offset < 0 || request.Limit < 1 || request.Limit > 100 {
		return page, ErrInvalidReviewVersion
	}
	args := []string{"log", "--format=%H%x09%s", "--max-count=" + strconv.Itoa(request.Limit+1), "--skip=" + strconv.Itoa(request.Offset)}
	if v.Header.CommitOnly {
		args = append(args, "--no-walk", v.Header.Head)
	} else if v.Header.TargetHead == "" {
		args = append(args, v.Header.Head)
	} else {
		args = append(args, v.Header.TargetHead+".."+v.Header.Head)
	}
	raw, err := git(ctx, v.Header.Repository, args...)
	if err != nil {
		return page, err
	}
	raw = strings.TrimSuffix(raw, "\n")
	if raw == "" {
		return page, nil
	}
	lines := strings.Split(raw, "\n")
	page.HasMore = len(lines) > request.Limit
	for _, line := range lines[:min(len(lines), request.Limit)] {
		sha, subject, ok := strings.Cut(line, "\t")
		if !ok || !validGitObjectID(sha) {
			return page, ErrInvalidReviewVersion
		}
		page.Commits = append(page.Commits, VersionCommit{SHA: sha, Subject: subject})
	}
	page.NextOffset += len(page.Commits)
	return page, nil
}

type CheckoutHistoryPage struct {
	VersionCommitPage
	Head string `json:"head"`
}

func CheckoutHistory(ctx context.Context, path, anchor string, request FilePageRequest) (CheckoutHistoryPage, error) {
	head, err := trimmed(ctx, path, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return CheckoutHistoryPage{}, err
	}
	return checkoutHistoryFromHead(ctx, path, head, anchor, request)
}

// CheckoutHistoryAtRoot uses one Git invocation to bind the exact checkout and
// resolve its current commit. Git must not discover a parent repository.
func CheckoutHistoryAtRoot(ctx context.Context, path, anchor string, request FilePageRequest) (CheckoutHistoryPage, error) {
	raw, err := git(ctx, path, "rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}")
	if err != nil {
		return CheckoutHistoryPage{}, err
	}
	rootAndHead := strings.TrimSuffix(raw, "\n")
	separator := strings.LastIndexByte(rootAndHead, '\n')
	if separator < 0 || rootAndHead[:separator] != path || !validGitObjectID(rootAndHead[separator+1:]) {
		return CheckoutHistoryPage{}, ErrInvalidReviewVersion
	}
	return checkoutHistoryFromHead(ctx, path, rootAndHead[separator+1:], anchor, request)
}

func checkoutHistoryFromHead(ctx context.Context, path, head, anchor string, request FilePageRequest) (CheckoutHistoryPage, error) {
	if anchor != "" && anchor != head {
		if !validGitObjectID(anchor) {
			return CheckoutHistoryPage{}, ErrInvalidReviewVersion
		}
		if _, err := git(ctx, path, "merge-base", "--is-ancestor", anchor, head); err != nil {
			var exit *exec.ExitError
			if errors.As(err, &exit) && exit.ExitCode() == 1 {
				return CheckoutHistoryPage{}, ErrCheckoutHistoryChanged
			}
			return CheckoutHistoryPage{}, ErrInvalidReviewVersion
		}
		head = anchor
	}
	version := ReviewVersion{Header: VersionHeader{Repository: path, Head: head}}
	page, err := version.CommitPage(ctx, request)
	return CheckoutHistoryPage{VersionCommitPage: page, Head: head}, err
}
