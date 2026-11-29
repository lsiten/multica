package localreview

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"strings"
)

type CheckoutRequest struct {
	Path         string
	Scope        string
	Target       string
	Commit       string
	MetadataOnly bool
}

var errNotCheckoutRoot = errors.New("select the repository root")

func requireCheckoutRoot(ctx context.Context, path string) error {
	root, err := trimmed(ctx, path, "rev-parse", "--show-toplevel")
	if err != nil || root != path {
		return errNotCheckoutRoot
	}
	return nil
}

// CheckoutReferences lists only refs already present; it never contacts a remote.
func CheckoutReferences(ctx context.Context, path string) ([]string, error) {
	raw, err := trimmed(ctx, path, "for-each-ref", "--format=%(refname)", "refs/heads/", "refs/remotes/")
	if err != nil {
		return nil, err
	}
	refs := []string{}
	for _, ref := range strings.Split(raw, "\n") {
		if ref != "" && !strings.HasSuffix(ref, "/HEAD") {
			refs = append(refs, ref)
		}
	}
	return refs, nil
}

func (s *BlobStore) CaptureCheckout(ctx context.Context, request CheckoutRequest) (ReviewVersion, error) {
	path, err := filepath.EvalSymlinks(request.Path)
	if err != nil {
		return ReviewVersion{}, err
	}
	if err := requireCheckoutRoot(ctx, path); err != nil {
		return ReviewVersion{}, err
	}
	head, err := trimmed(ctx, path, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil {
		return ReviewVersion{}, err
	}
	branch, err := trimmed(ctx, path, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return ReviewVersion{}, err
	}
	header := VersionHeader{Repository: path, Branch: branch, Head: head, Committed: true, Target: request.Target}
	switch request.Scope {
	case "branch":
		refs, err := CheckoutReferences(ctx, path)
		if err != nil {
			return ReviewVersion{}, err
		}
		target := request.Target
		if !slices.Contains(refs, target) {
			if slices.Contains(refs, "refs/heads/"+target) {
				target = "refs/heads/" + target
			} else if slices.Contains(refs, "refs/remotes/"+target) {
				target = "refs/remotes/" + target
			} else {
				return ReviewVersion{}, errors.New("target must be an existing checkout ref")
			}
		}
		header.TargetHead, err = trimmed(ctx, path, "rev-parse", "--verify", target+"^{commit}")
		if err != nil {
			return ReviewVersion{}, err
		}
		header.Base, err = trimmed(ctx, path, "merge-base", head, header.TargetHead)
		if err != nil {
			return ReviewVersion{}, err
		}
	case "commit":
		if !validGitObjectID(request.Commit) {
			return ReviewVersion{}, errors.New("a full commit SHA is required")
		}
		if _, err := git(ctx, path, "merge-base", "--is-ancestor", request.Commit, head); err != nil {
			return ReviewVersion{}, errors.New("commit is outside checkout history")
		}
		parents, err := trimmed(ctx, path, "rev-list", "--parents", "-n", "1", request.Commit)
		if err != nil {
			return ReviewVersion{}, err
		}
		fields := strings.Fields(parents)
		header.Head, header.CommitOnly = request.Commit, true
		if len(fields) > 1 {
			header.Base = fields[1]
		} else {
			header.Base, err = trimmed(ctx, path, "hash-object", "-t", "tree", "--stdin")
			if err != nil {
				return ReviewVersion{}, err
			}
		}
		header.TargetHead = header.Head
	default:
		return ReviewVersion{}, errors.New("invalid Git comparison scope")
	}
	if request.MetadataOnly {
		version, err := readCommittedMetadata(ctx, header)
		for i := range version.Files {
			if file := &version.Files[i]; file.OldMode == "160000" || file.NewMode == "160000" {
				file.Preview = "unsupported"
			}
		}
		return version, err
	}
	return s.captureCommittedHeader(ctx, header)
}

func (s *BlobStore) captureCheckoutFile(ctx context.Context, parent ReviewVersion, path string) (ReviewVersion, error) {
	if !parent.Header.Committed || parent.Header.Dirty || parent.Header.IndexTree != "" {
		return ReviewVersion{}, ErrInvalidReviewVersion
	}
	index := slices.IndexFunc(parent.Files, func(file VersionFile) bool { return file.Path == path })
	if index < 0 {
		return ReviewVersion{}, ErrInvalidReviewVersion
	}
	if err := requireCheckoutRoot(ctx, parent.Header.Repository); err != nil {
		return ReviewVersion{}, err
	}
	file := parent.Files[index]
	if err := s.captureCommittedFile(ctx, parent.Header.Repository, &file); err != nil {
		return ReviewVersion{}, err
	}
	parent.Files = []VersionFile{file}
	return parent, nil
}
