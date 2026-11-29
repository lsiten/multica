package workspacefiles

import (
	"context"
	"crypto/sha256"
	"errors"
	"hash"
	"io"
	"math"
	"os"
	"path"
	"path/filepath"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	maxHandoffEntries = 10000
	maxHandoffDepth   = 64
)

var ErrHandoffTreeLimit = errors.New("workspace handoff directory exceeds copy limits")

type handoffCopy struct {
	stage        *StagedHandoff
	entries      int
	checkSource  func(*os.File, os.FileInfo) error
	folderDevice os.FileInfo
	folderBytes  int64
}

type handoffCopyEntry struct {
	source *os.Root
	name   string
	target string
	depth  int
}

// CopyHandoff copies a regular file or directory within the runtime. The
// original remains in place, including when the destination already exists.
func CopyHandoff(ctx context.Context, source, destination HandoffPath) (result HandoffResult, err error) {
	return CopyHandoffChecked(ctx, HandoffCopyRequest{Source: source, Destination: destination})
}

// HandoffCopyRequest optionally checks the opened source generation before
// any entry can be written. The file handle is nil for a directory.
type HandoffCopyRequest struct {
	Source, Destination HandoffPath
	CheckSource         func(*os.File, os.FileInfo) error
	VerifyFolder        bool
}

func CopyHandoffChecked(ctx context.Context, request HandoffCopyRequest) (result HandoffResult, err error) {
	source, destination := request.Source, request.Destination
	if !protocol.ValidWorkspaceOperationPath(source.Path) {
		return result, protocol.ErrInvalidWorkspaceFileOperation
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	parent, err := openHandoffParent(source)
	if err != nil {
		return result, err
	}
	defer parent.Close()
	sourceName := path.Base(source.Path)
	sourceInfo, err := regularEntry(parent, sourceName)
	if err != nil {
		return result, err
	}
	if request.VerifyFolder && !sourceInfo.IsDir() {
		return result, ErrUnsupportedEntry
	}
	stage, err := newStagedHandoff(ctx, destination)
	if err != nil {
		return result, err
	}
	defer func() { err = errors.Join(err, stage.Close()) }()
	treeCopy := handoffCopy{stage: stage, checkSource: request.CheckSource}
	if request.VerifyFolder {
		treeCopy.folderDevice = sourceInfo
	}
	stage.result, err = treeCopy.entry(ctx, handoffCopyEntry{source: parent, name: sourceName, target: handoffPayload})
	if err != nil {
		return result, err
	}
	if request.VerifyFolder {
		manifest, err := handoffFolderManifest(ctx, HandoffPath{Root: stage.root, Path: handoffPayload})
		if err != nil {
			return result, err
		}
		stage.result.SHA256 = manifest.SHA256
	}
	currentParent, err := openHandoffParent(source)
	if err != nil {
		return result, errors.Join(ErrHandoffSourceChanged, err)
	}
	defer currentParent.Close()
	err = verifyHandoffRevision(handoffCopyEntry{source: currentParent, name: sourceName}, sourceInfo)
	if err != nil {
		return result, err
	}
	return stage.Publish(ctx)
}

func (c *handoffCopy) entry(ctx context.Context, entry handoffCopyEntry) (HandoffResult, error) {
	if err := ctx.Err(); err != nil {
		return HandoffResult{}, err
	}
	if c.entries == maxHandoffEntries || entry.depth > maxHandoffDepth {
		return HandoffResult{}, ErrHandoffTreeLimit
	}
	c.entries++
	info, err := regularEntry(entry.source, entry.name)
	if err != nil {
		return HandoffResult{}, err
	}
	if c.folderDevice != nil && !SameWorkspaceFileDevice(info, c.folderDevice) {
		return HandoffResult{}, ErrUnsupportedEntry
	}
	if info.IsDir() {
		if entry.depth == 0 && c.checkSource != nil {
			if err := c.checkSource(nil, info); err != nil {
				return HandoffResult{}, err
			}
		}
		return c.directory(ctx, entry, info)
	}
	return c.file(ctx, entry, info)
}

func (c *handoffCopy) directory(ctx context.Context, entry handoffCopyEntry, info os.FileInfo) (HandoffResult, error) {
	if os.SameFile(info, c.stage.parentInfo) {
		return HandoffResult{}, protocol.ErrInvalidWorkspaceFileOperation
	}
	root, err := openHandoffDirectory(entry.source, entry.name)
	if err != nil {
		return HandoffResult{}, err
	}
	defer root.Close()
	directory, err := root.Open(".")
	if err != nil {
		return HandoffResult{}, err
	}
	defer directory.Close()
	opened, err := directory.Stat()
	if err != nil || !sameHandoffRevision(info, opened) {
		return HandoffResult{}, errors.Join(ErrHandoffSourceChanged, err)
	}
	// The owner needs write and traverse access to stage and clean up the tree.
	// Preserve the source's restrictions for every other user.
	if err := c.stage.root.Mkdir(entry.target, opened.Mode().Perm()|0o700); err != nil {
		return HandoffResult{}, err
	}
	result := HandoffResult{Directory: true}
	for {
		names, readErr := directory.Readdirnames(128)
		for _, name := range names {
			target := path.Join(entry.target, name)
			if !protocol.ValidWorkspaceOperationPath(name) || !filepath.IsLocal(name) || !protocol.ValidWorkspaceOperationPath(target) {
				return HandoffResult{}, ErrUnsupportedEntry
			}
			child, err := c.entry(ctx, handoffCopyEntry{source: root, name: name, target: target, depth: entry.depth + 1})
			if err != nil {
				return HandoffResult{}, err
			}
			if child.Bytes > math.MaxInt64-result.Bytes {
				return HandoffResult{}, ErrHandoffTreeLimit
			}
			result.Bytes += child.Bytes
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return HandoffResult{}, readErr
		}
	}
	if err := verifyHandoffRevision(entry, opened); err != nil {
		return HandoffResult{}, err
	}
	staged, err := c.stage.root.OpenRoot(entry.target)
	if err != nil {
		return HandoffResult{}, err
	}
	if c.folderDevice != nil {
		return result, errors.Join(syncHandoffDirectoryMode(staged, handoffArchiveMode(opened.Mode())), staged.Close())
	}
	return result, errors.Join(syncHandoffDirectory(staged), staged.Close())
}

func (c *handoffCopy) file(ctx context.Context, entry handoffCopyEntry, info os.FileInfo) (result HandoffResult, err error) {
	source, err := entry.source.OpenFile(entry.name, os.O_RDONLY|handoffSourceOpenFlags, 0)
	if err != nil {
		return result, errors.Join(ErrHandoffSourceChanged, err)
	}
	defer func() { err = errors.Join(err, source.Close()) }()
	opened, err := source.Stat()
	if err != nil || !sameHandoffRevision(info, opened) {
		return result, errors.Join(ErrHandoffSourceChanged, err)
	}
	if entry.depth == 0 && c.checkSource != nil {
		if err := c.checkSource(source, opened); err != nil {
			return result, err
		}
	}
	if c.folderDevice != nil {
		if opened.Size() > MaxHandoffFolderArchiveBytes-c.folderBytes {
			return result, ErrHandoffFolderSize
		}
		c.folderBytes += opened.Size()
	}
	target, err := c.stage.root.OpenFile(entry.target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, opened.Mode().Perm())
	if err != nil {
		return result, err
	}
	defer func() { err = errors.Join(err, target.Close()) }()
	var digest hash.Hash
	var writer io.Writer = target
	// A folder receipt uses the canonical digest of its complete staged tree.
	if entry.depth == 0 {
		digest = sha256.New()
		writer = io.MultiWriter(target, digest)
	}
	size, err := io.CopyN(writer, handoffContextReader{ctx: ctx, reader: source}, opened.Size())
	if errors.Is(err, io.EOF) {
		return result, errors.Join(ErrHandoffSourceChanged, err)
	}
	if err != nil {
		return result, err
	}
	if err := verifyHandoffRevision(entry, opened); err != nil {
		return result, err
	}
	if c.folderDevice != nil {
		if err := target.Chmod(handoffArchiveMode(opened.Mode())); err != nil {
			return result, err
		}
	}
	if err := target.Sync(); err != nil {
		return result, err
	}
	result.Bytes = size
	if digest != nil {
		result.SHA256 = [sha256.Size]byte(digest.Sum(nil))
	}
	return result, nil
}

func verifyHandoffRevision(entry handoffCopyEntry, opened os.FileInfo) error {
	current, err := entry.source.Lstat(entry.name)
	if err != nil || !sameHandoffRevision(opened, current) {
		return errors.Join(ErrHandoffSourceChanged, err)
	}
	return nil
}

func sameHandoffRevision(before, after os.FileInfo) bool {
	return os.SameFile(before, after) && before.Mode() == after.Mode() && before.Size() == after.Size() &&
		before.ModTime().Equal(after.ModTime()) && handoffChangeTime(before) == handoffChangeTime(after)
}

type handoffContextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r handoffContextReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(buffer)
}
