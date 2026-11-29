package workspacefiles

import (
	"archive/tar"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"sync"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// HandoffFolderInput is a complete tar stream and its authorized manifest.
// When Reader may block, its owner must arrange for cancellation to unblock it.
type HandoffFolderInput struct {
	Reader   io.Reader
	Manifest HandoffFileManifest
}

type handoffArchiveExtraction struct {
	stage     *os.Root
	canonical handoffArchiveEncoder
	seen      map[string]bool
	folders   []handoffArchiveFolder
	bytes     int64
}

type handoffArchiveFolder struct {
	path string
	mode os.FileMode
}

// HandoffFolderTarget holds the authorized destination through staging.
type HandoffFolderTarget struct {
	mu       sync.Mutex
	stage    *StagedHandoff
	manifest HandoffFileManifest
}

func PrepareHandoffFolder(ctx context.Context, destination HandoffPath, manifest HandoffFileManifest) (*HandoffFolderTarget, error) {
	if err := validateHandoffFolderManifest(manifest); err != nil {
		return nil, err
	}
	stage, err := newStagedHandoff(ctx, destination)
	if err != nil {
		return nil, err
	}
	return &HandoffFolderTarget{stage: stage, manifest: manifest}, nil
}

func (t *HandoffFolderTarget) Close() error {
	t.mu.Lock()
	stage := t.stage
	t.stage = nil
	t.mu.Unlock()
	if stage == nil {
		return nil
	}
	return stage.Close()
}

func (t *HandoffFolderTarget) StagingProof() (HandoffStagingProof, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.stage == nil {
		return HandoffStagingProof{}, false
	}
	return t.stage.StagingProof()
}

// StageHandoffFolder validates the entire archive and prepares a private,
// synced folder. Its caller owns the staged result until Publish or Close.
func StageHandoffFolder(ctx context.Context, destination HandoffPath, input HandoffFolderInput) (*StagedHandoff, error) {
	target, err := PrepareHandoffFolder(ctx, destination, input.Manifest)
	if err != nil {
		return nil, err
	}
	return target.Stage(ctx, input.Reader)
}

func validateHandoffFolderManifest(manifest HandoffFileManifest) error {
	switch {
	case manifest.Bytes > MaxHandoffFolderArchiveBytes:
		return ErrHandoffFolderSize
	case !protocol.ValidWorkspaceFolderHandoffArchiveSize(manifest.Bytes):
		return ErrHandoffIntegrity
	default:
		return nil
	}
}

// Stage consumes a target once. Its successful result owns the stage.
func (t *HandoffFolderTarget) Stage(ctx context.Context, reader io.Reader) (_ *StagedHandoff, err error) {
	t.mu.Lock()
	stage := t.stage
	t.stage = nil
	t.mu.Unlock()
	if stage == nil {
		return nil, ErrHandoffClosed
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, stage.Close())
		}
	}()
	if reader == nil {
		return nil, ErrHandoffIntegrity
	}
	input := HandoffFolderInput{Reader: reader, Manifest: t.manifest}
	stream := newHandoffArchiveInput(ctx, input)
	extract := handoffArchiveExtraction{
		stage: stage.root, canonical: newHandoffArchiveEncoder(io.Discard), seen: make(map[string]bool),
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		header, readErr := stream.Next()
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, errors.Join(ErrHandoffFolderArchive, readErr)
		}
		if err := extract.entry(header, stream); err != nil {
			return nil, err
		}
	}
	if len(extract.seen) == 0 {
		return nil, ErrHandoffFolderArchive
	}
	if err := extract.canonical.Close(); err != nil {
		return nil, err
	}
	// Re-encoding the permitted entries verifies the exact canonical framing:
	// ignored extension records, overwritten PAX fields, junk padding, and
	// missing tar trailers cannot match a canonical archive.
	if err := stream.verify(input.Manifest, extract.canonical.manifest()); err != nil {
		return nil, err
	}
	if err := extract.sync(ctx); err != nil {
		return nil, err
	}
	stage.result = HandoffResult{Directory: true, Bytes: extract.bytes}
	return stage, nil
}

func (e *handoffArchiveExtraction) entry(header *tar.Header, content io.Reader) error {
	if len(e.seen) == maxHandoffEntries {
		return ErrHandoffTreeLimit
	}
	if err := validateHandoffArchiveEntry(header); err != nil {
		return err
	}
	name := header.Name
	if _, duplicate := e.seen[name]; duplicate {
		return ErrHandoffFolderArchive
	}
	directory := header.Typeflag == tar.TypeDir
	if len(e.seen) == 0 {
		if name != "." || !directory {
			return ErrHandoffFolderArchive
		}
	} else if !validHandoffArchivePath(name) || !e.seen[path.Dir(name)] {
		return ErrHandoffFolderArchive
	}
	if header.Size > MaxHandoffFolderArchiveBytes-e.bytes {
		return ErrHandoffFolderSize
	}
	target := path.Join(handoffPayload, name)
	mode := os.FileMode(header.Mode)
	if directory {
		mode |= os.ModeDir
	}
	if err := e.canonical.writeEntry(name, mode, header.Size); err != nil {
		return errors.Join(ErrHandoffFolderArchive, err)
	}
	e.seen[name] = directory
	if directory {
		if err := e.stage.Mkdir(target, mode.Perm()|0o700); err != nil {
			return err
		}
		e.folders = append(e.folders, handoffArchiveFolder{path: target, mode: handoffArchiveMode(mode)})
		return nil
	}
	if err := e.file(target, mode, header.Size, content); err != nil {
		return err
	}
	e.bytes += header.Size
	return nil
}

func validateHandoffArchiveEntry(header *tar.Header) error {
	if (header.Format != tar.FormatUSTAR && header.Format != tar.FormatPAX) ||
		header.Mode < 0 || header.Mode > 0o777 || header.Size < 0 ||
		header.Linkname != "" || len(header.Xattrs) != 0 {
		return ErrHandoffFolderArchive
	}
	switch header.Typeflag {
	case tar.TypeDir:
		if header.Size != 0 {
			return ErrHandoffFolderArchive
		}
	case tar.TypeReg:
	default:
		return ErrHandoffFolderArchive
	}
	for key, value := range header.PAXRecords {
		if key != "path" || value != header.Name {
			return ErrHandoffFolderArchive
		}
	}
	return nil
}

func (e *handoffArchiveExtraction) file(name string, mode os.FileMode, size int64, content io.Reader) (err error) {
	file, err := e.stage.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	if _, err := io.CopyN(io.MultiWriter(file, e.canonical), content, size); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return errors.Join(ErrHandoffIntegrity, err)
		}
		return err
	}
	if err := file.Chmod(handoffArchiveMode(mode)); err != nil {
		return err
	}
	return file.Sync()
}

func (e *handoffArchiveExtraction) sync(ctx context.Context) error {
	for i := len(e.folders) - 1; i >= 0; i-- {
		if err := ctx.Err(); err != nil {
			return err
		}
		folder := e.folders[i]
		directory, err := e.stage.OpenRoot(folder.path)
		if err != nil {
			return err
		}
		if err := errors.Join(syncHandoffDirectoryMode(directory, folder.mode), directory.Close()); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func syncHandoffDirectoryMode(root *os.Root, mode os.FileMode) error {
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(directory.Chmod(mode), directory.Sync(), directory.Close())
}
