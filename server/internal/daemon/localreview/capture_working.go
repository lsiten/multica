package localreview

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"time"
)

type WorkingVersionRequest struct {
	Path, Target string
	indexBase    string
	indexPath    string
}

// CaptureWorking pins the raw bytes the reviewer sees, including unstaged and
// untracked files. It does not run clean filters or modify the user's index.
func (s *BlobStore) CaptureWorking(ctx context.Context, request WorkingVersionRequest) (ReviewVersion, error) {
	version := ReviewVersion{Format: 2, Files: []VersionFile{}}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	head, err := trimmed(ctx, request.Path, "rev-parse", "HEAD")
	if err != nil {
		return version, err
	}
	branch, err := trimmed(ctx, request.Path, "symbolic-ref", "--short", "HEAD")
	if err != nil {
		return version, errors.New("select a local source branch before reviewing")
	}
	header, err := captureVersionHeader(ctx, CommittedRequest{Path: request.Path, Branch: branch, Head: head, Target: request.Target})
	if err != nil {
		return version, err
	}
	header.Committed = false
	if request.indexBase != "" {
		if !validGitObjectID(request.indexBase) {
			return version, ErrInvalidReviewVersion
		}
		header.Base, header.IndexTree = request.indexBase, request.indexBase
	}
	repository := header.Repository
	status, err := gitWithHandoffExcluded(ctx, repository, "status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return version, err
	}
	header.Dirty = status != ""
	raw, err := gitWithHandoffPathspec(ctx, repository, request.indexPath, "diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", header.Base)
	if err != nil {
		return version, err
	}
	files, err := parseRawVersionFiles(raw)
	if err != nil {
		return version, err
	}
	stats, err := gitWithHandoffPathspec(ctx, repository, request.indexPath, "diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", header.Base)
	if err != nil {
		return version, err
	}
	if err := applyVersionStats(files, stats); err != nil {
		return version, err
	}
	untracked, err := gitWithHandoffPathspec(ctx, repository, request.indexPath, "ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return version, err
	}
	for _, name := range strings.Split(untracked, "\x00") {
		if name == "" {
			continue
		}
		name = strings.TrimSuffix(name, "/")
		if !validVersionPath(name) {
			return version, ErrInvalidReviewVersion
		}
		if index := slices.IndexFunc(files, func(file VersionFile) bool { return file.Path == name }); index >= 0 {
			if files[index].Status != "deleted" {
				return version, ErrInvalidReviewVersion
			}
			recreated, err := compareRecreatedPath(ctx, workingPathComparison{Repository: repository, Base: header.Base, Path: name})
			if err != nil {
				return version, err
			}
			if recreated == nil {
				files = slices.Delete(files, index, index+1)
			} else {
				files[index] = *recreated
			}
			continue
		}
		files = append(files, VersionFile{Path: name, Status: "untracked", OldMode: "000000", Preview: "text"})
	}
	if len(files) > maxVersionFiles {
		return version, ErrInvalidReviewVersion
	}
	if request.indexPath != "" && (len(files) != 1 || files[0].Path != request.indexPath) {
		return version, ErrSnapshotContentChanged
	}
	root, err := os.OpenRoot(repository)
	if err != nil {
		return version, err
	}
	defer root.Close()
	for i := range files {
		file := &files[i]
		if file.OldMode != "000000" {
			if file.OldMode == "160000" {
				file.Preview = "unsupported"
			} else {
				blob, binary, err := s.captureObject(ctx, gitObjectRequest{Repository: repository, OID: file.OldOID})
				if errors.Is(err, ErrSnapshotBlobTooLarge) || errors.Is(err, ErrSnapshotCacheFull) {
					file.Preview = "too_large"
					if errors.Is(err, ErrSnapshotCacheFull) {
						file.Preview = "uncached"
					}
				} else if err != nil {
					return version, err
				} else {
					file.Old = &blob
					file.OldCached = true
					if binary {
						file.Preview = "binary"
					}
				}
			}
		}
		if file.NewMode != "000000" {
			if err := s.captureWorkingFile(ctx, root, file); err != nil {
				return version, err
			}
		}
	}
	after, err := gitWithHandoffExcluded(ctx, repository, "status", "--porcelain=v1", "-z", "--untracked-files=all")
	if err != nil {
		return version, err
	}
	currentHead, err := trimmed(ctx, repository, "rev-parse", "HEAD")
	if err != nil {
		return version, err
	}
	currentTarget, err := trimmed(ctx, repository, "rev-parse", "refs/heads/"+header.Target)
	if err != nil {
		return version, err
	}
	if after != status || currentHead != header.Head || currentTarget != header.TargetHead {
		return version, ErrSnapshotContentChanged
	}
	slices.SortFunc(files, func(a, b VersionFile) int { return strings.Compare(a.Path, b.Path) })
	version.Header, version.Files = header, files
	if err := validateReviewVersion(version); err != nil {
		return ReviewVersion{}, err
	}
	return version, nil
}
