package localreview

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

const (
	MaxGitHandoffBundleBytes = 256 << 20
	gitHandoffBundleRef      = "refs/multica/handoff-export"
	gitHandoffRefPrefix      = "refs/multica/handoffs/"
	gitHandoffLogPrefix      = "multica handoff "
)

var (
	ErrGitHandoffSelection       = errors.New("invalid Git handoff selection")
	ErrGitHandoffIdentity        = errors.New("Git handoff repository identity does not match")
	ErrGitHandoffBase            = errors.New("Git handoff base is unavailable or is not an ancestor of the selected commit")
	ErrGitHandoffArtifact        = errors.New("invalid Git handoff artifact")
	ErrGitHandoffTooLarge        = errors.New("Git handoff bundle exceeds its size limit")
	ErrGitHandoffConflict        = errors.New("Git handoff ref already exists")
	gitHandoffIDPattern          = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	gitHandoffPublicationPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// GitHandoffRepository is the local authorization result. The caller resolves
// the root and identities from trusted local bindings, independently of the
// selection and artifact sent by a peer. MatchesOrigin compares the Git origin
// against the registered repository identity.
type GitHandoffRepository struct {
	Root, ProjectID, RepositoryID string
	MatchesOrigin                 func(string) bool
}

type GitHandoffSelection struct {
	ID, ProjectID, RepositoryID string
	BaseOID, HeadOID            string
}

type GitHandoffRequest struct {
	Repository       GitHandoffRepository
	Selection        GitHandoffSelection
	PublicationID    string
	ScratchDirectory string
}

// GitHandoffArtifact refers to a file in daemon-owned staging. The path is
// resolved locally. Size and SHA256 come from the authorized handoff metadata.
type GitHandoffArtifact struct {
	Path   string
	Size   int64
	SHA256 string
}

// ExportGitHandoff writes a bounded artifact for the exact selected commit.
// The caller supplies an absolute daemon-owned staging directory and removes
// the returned file when the handoff settles.
func ExportGitHandoff(ctx context.Context, request GitHandoffRequest, artifactDirectory string) (GitHandoffArtifact, error) {
	if !filepath.IsAbs(artifactDirectory) {
		return GitHandoffArtifact{}, ErrGitHandoffArtifact
	}
	repository, err := openGitHandoffRepository(ctx, request)
	if err != nil {
		return GitHandoffArtifact{}, err
	}
	selection := request.Selection
	if err := repository.git.requireHandoffCommit(ctx, selection.HeadOID); err != nil {
		return GitHandoffArtifact{}, fmt.Errorf("%w: %w", ErrGitHandoffSelection, err)
	}
	if err := repository.git.requireHandoffAncestor(ctx, selection); err != nil {
		return GitHandoffArtifact{}, err
	}
	scratch, err := repository.scratch(ctx, artifactDirectory)
	if err != nil {
		return GitHandoffArtifact{}, err
	}
	defer os.RemoveAll(scratch.path)
	if _, err := scratch.run(ctx, "update-ref", gitHandoffBundleRef, selection.HeadOID); err != nil {
		return GitHandoffArtifact{}, err
	}
	return writeGitHandoffBundle(ctx, scratch, gitHandoffExport{directory: artifactDirectory, objectFormat: repository.objectFormat, selection: selection})
}

// ImportGitHandoff verifies the staged artifact and publishes its exact commit
// under an isolated ref. Git never updates HEAD, a branch, the index or a worktree.
func ImportGitHandoff(ctx context.Context, request GitHandoffRequest, artifact GitHandoffArtifact) (string, error) {
	if request.PublicationID != "" && !gitHandoffPublicationPattern.MatchString(request.PublicationID) {
		return "", ErrGitHandoffSelection
	}
	repository, err := openGitHandoffRepository(ctx, request)
	if err != nil {
		return "", err
	}
	selection := request.Selection
	scratch, err := repository.scratch(ctx, request.ScratchDirectory)
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(scratch.path)
	bundle, err := stageGitHandoffBundle(ctx, scratch.path, artifact)
	if err != nil {
		return "", err
	}
	defer bundle.Close()
	pack, err := readGitHandoffBundleHeader(bundle, repository.objectFormat, selection)
	if err != nil {
		return "", err
	}
	if _, err := scratch.run(ctx, "bundle", "verify", "--quiet", bundle.Name()); err != nil {
		return "", fmt.Errorf("%w: %w", ErrGitHandoffBase, err)
	}
	if err := scratch.indexHandoffPack(ctx, pack); err != nil {
		return "", err
	}
	// The selected commit must be inside the validated pack, including on a replay.
	isolated := gitHandoffCommand{path: scratch.path}
	if err := isolated.requireHandoffCommit(ctx, selection.HeadOID); err != nil {
		return "", fmt.Errorf("%w: %w", ErrGitHandoffArtifact, err)
	}
	if err := scratch.requireHandoffAncestor(ctx, selection); err != nil {
		return "", err
	}

	ref := gitHandoffRefPrefix + selection.ID
	matches, err := repository.git.handoffRefMatches(ctx, ref, selection.HeadOID)
	if err != nil {
		return "", err
	}
	if matches {
		return ref, nil
	}
	if err := repository.git.requireHandoffBaseAtHead(ctx, selection.BaseOID); err != nil {
		return "", err
	}
	if _, err := pack.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	if err := repository.git.indexHandoffPack(ctx, pack); err != nil {
		return "", err
	}
	if err := repository.git.createHandoffRef(ctx, ref, selection, request.PublicationID); err != nil {
		// A concurrent import of this same commit can win the ref transaction.
		matches, readErr := repository.git.handoffRefMatches(ctx, ref, selection.HeadOID)
		if matches {
			return ref, nil
		}
		return "", errors.Join(err, readErr, repository.git.requireHandoffBaseAtHead(ctx, selection.BaseOID))
	}
	return ref, nil
}

// RecoverGitHandoffPublication checks the exact ref and its most recent recorded update.
func RecoverGitHandoffPublication(ctx context.Context, request GitHandoffRequest) (string, error) {
	if !gitHandoffPublicationPattern.MatchString(request.PublicationID) {
		return "", ErrGitHandoffSelection
	}
	repository, err := openGitHandoffRepository(ctx, request)
	if err != nil {
		return "", err
	}
	ref := gitHandoffRefPrefix + request.Selection.ID
	matches, err := repository.git.handoffRefMatches(ctx, ref, request.Selection.HeadOID)
	if err != nil || !matches {
		return "", err
	}
	log, err := repository.git.run(ctx, "reflog", "show", "-1", "--format=%H%x00%gs", ref)
	if err != nil || log != request.Selection.HeadOID+"\x00"+gitHandoffLogPrefix+request.PublicationID+"\n" {
		return "", err
	}
	return ref, nil
}
