package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errWorkspaceDownloadFile     = errors.New("workspace transfer source is not an available regular file")
	errWorkspaceDownloadRevision = errors.New(protocol.WorkspaceDownloadRevisionChanged)
)

type workspaceDownloadSource struct {
	file            io.ReadCloser
	manifest        workspacetransfer.Manifest
	suffix          workspacetransfer.Manifest
	resume          *protocol.WorkspaceDownloadResumeResult
	contentRevision string
	close           func() error
}

func (d *Daemon) openWorkspaceDownload(ctx context.Context, command protocol.LocalReviewCommand) (workspaceDownloadSource, error) {
	if !filepath.IsAbs(command.Path) || command.Scope == "checkout" ||
		!protocol.ValidWorkspaceOperationPath(command.RelativePath) {
		return workspaceDownloadSource{}, errWorkspaceDownloadCommand
	}
	var path string
	var err error
	if command.ProjectResourceID != "" {
		path, err = resolveProjectDirectoryReadPath(command)
	} else {
		request := worktreeReviewRequest{
			WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID,
			TaskID: command.TaskID, Path: command.Path, Scope: command.Scope,
		}
		path, _, err = d.resolveReviewDirectory(ctx, request)
	}
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadScope
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadScope
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadScope
	}
	defer root.Close()
	relative := filepath.FromSlash(command.RelativePath)
	info, err := root.Lstat(relative)
	if err != nil || !info.Mode().IsRegular() {
		return workspaceDownloadSource{}, errWorkspaceDownloadFile
	}
	resolved, err := filepath.EvalSymlinks(filepath.Join(path, relative))
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadFile
	}
	resolvedPath, err := filepath.Rel(path, resolved)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadFile
	}
	parent, err := workspacefiles.OpenWorkspaceFileParent(ctx, workspacefiles.HandoffPath{Root: root, Path: filepath.ToSlash(resolvedPath)})
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadFile
	}
	defer parent.Close()
	file, err := parent.OpenFile(filepath.Base(resolvedPath), os.O_RDONLY|workspaceDownloadSourceOpenFlags, 0)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceDownloadFile
	}
	resume := command.WorkspaceTransfer.Resume
	manifest, suffix, err := workspaceDownloadManifest(ctx, file, info, command.SnapshotID, resume)
	if err != nil {
		file.Close()
		return workspaceDownloadSource{}, err
	}
	source := workspaceDownloadSource{file: file, manifest: manifest, contentRevision: command.SnapshotID, close: sync.OnceValue(file.Close)}
	if resume != nil {
		if _, err := file.Seek(resume.Offset, io.SeekStart); err != nil {
			source.close()
			return workspaceDownloadSource{}, errWorkspaceDownloadFile
		}
		source.suffix = suffix
		source.resume = &protocol.WorkspaceDownloadResumeResult{Offset: resume.Offset, SuffixSHA256: hex.EncodeToString(suffix.SHA256[:])}
	}
	return source, nil
}

func workspaceDownloadManifest(ctx context.Context, file *os.File, expected os.FileInfo, expectedRevision string, resume *protocol.WorkspaceDownloadResumeRequest) (workspacetransfer.Manifest, workspacetransfer.Manifest, error) {
	var full, suffix workspacetransfer.Manifest
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(expected, opened) {
		return full, suffix, errWorkspaceDownloadFile
	}
	revision := workspaceFileContentRevision(file, opened)
	if (expectedRevision != "" && expectedRevision != revision) || (resume != nil && resume.Offset >= opened.Size()) {
		return full, suffix, errWorkspaceDownloadRevision
	}
	digest := sha256.New()
	reader := workspaceDownloadManifestReader{ctx: ctx, reader: io.NewSectionReader(file, 0, opened.Size())}
	var offset int64
	if resume != nil {
		offset = resume.Offset
		if _, err := io.CopyN(digest, reader, offset); err != nil {
			if ctx.Err() != nil {
				return full, suffix, ctx.Err()
			}
			return full, suffix, errWorkspaceDownloadRevision
		}
	}
	var writer io.Writer = digest
	var suffixDigest hash.Hash
	if resume != nil {
		suffixDigest = sha256.New()
		writer = io.MultiWriter(digest, suffixDigest)
	}
	size, err := io.Copy(writer, reader)
	if ctx.Err() != nil {
		return full, suffix, ctx.Err()
	}
	if err != nil {
		return full, suffix, errWorkspaceDownloadFile
	}
	after, err := file.Stat()
	if err != nil || size+offset != opened.Size() || workspaceFileContentRevision(file, after) != revision {
		return full, suffix, errWorkspaceDownloadRevision
	}
	fullDigest := [sha256.Size]byte(digest.Sum(nil))
	if resume != nil && !strings.EqualFold(resume.SHA256, hex.EncodeToString(fullDigest[:])) {
		return full, suffix, errWorkspaceDownloadRevision
	}
	if suffixDigest != nil {
		suffix = workspacetransfer.Manifest{Size: size, SHA256: [sha256.Size]byte(suffixDigest.Sum(nil))}
	}
	return workspacetransfer.Manifest{Size: size + offset, SHA256: fullDigest}, suffix, nil
}

type workspaceDownloadManifestReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r workspaceDownloadManifestReader) Read(buffer []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(buffer)
}
