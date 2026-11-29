package localreview

import (
	"context"
	"strings"
)

func TargetWorktree(ctx context.Context, path, target string) (string, error) {
	worktrees, err := git(ctx, path, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return "", err
	}
	candidate := ""
	for _, field := range strings.Split(worktrees, "\x00") {
		if strings.HasPrefix(field, "worktree ") {
			candidate = strings.TrimPrefix(field, "worktree ")
		}
		if field == "branch refs/heads/"+target {
			return candidate, nil
		}
	}
	return "", nil
}

// ContainsMerge verifies an already executed merge after a lost acknowledgement.
func ContainsMerge(ctx context.Context, snapshot Snapshot, commit string) bool {
	if commit == "" {
		return false
	}
	_, err := git(ctx, snapshot.Path, "merge-base", "--is-ancestor", commit, "refs/heads/"+snapshot.Target)
	return err == nil
}

func TargetUnchanged(ctx context.Context, snapshot Snapshot) bool {
	head, err := trimmed(ctx, snapshot.Path, "rev-parse", "refs/heads/"+snapshot.Target)
	return err == nil && head == snapshot.TargetHead
}
