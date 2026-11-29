package workspacefiles

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"errors"
	"hash"
	"io"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	// MaxHandoffFolderArchiveBytes includes tar headers and padding.
	MaxHandoffFolderArchiveBytes = protocol.MaxWorkspaceFolderHandoffArchiveBytes
	handoffTarBlockBytes         = 512
)

var (
	ErrHandoffFolderArchive = errors.New("invalid workspace handoff folder archive")
	ErrHandoffFolderSize    = errors.New("workspace handoff folder archive exceeds its byte limit")
)

type handoffArchiveEncoder struct {
	*tar.Writer
	output *handoffArchiveOutput
}

type handoffArchiveOutput struct {
	writer  io.Writer
	digest  hash.Hash
	written int64
}

func newHandoffArchiveEncoder(writer io.Writer) handoffArchiveEncoder {
	digest := sha256.New()
	output := &handoffArchiveOutput{writer: io.MultiWriter(writer, digest), digest: digest}
	return handoffArchiveEncoder{Writer: tar.NewWriter(output), output: output}
}

func (o *handoffArchiveOutput) Write(p []byte) (int, error) {
	if int64(len(p)) > MaxHandoffFolderArchiveBytes-o.written {
		return 0, ErrHandoffFolderSize
	}
	n, err := o.writer.Write(p)
	o.written += int64(n)
	return n, err
}

func (e handoffArchiveEncoder) manifest() HandoffFileManifest {
	return HandoffFileManifest{Bytes: e.output.written, SHA256: [sha256.Size]byte(e.output.digest.Sum(nil))}
}

func (e handoffArchiveEncoder) writeEntry(name string, mode os.FileMode, size int64) error {
	header := &tar.Header{Name: name, Mode: int64(handoffArchiveMode(mode)), Size: size, Typeflag: tar.TypeReg}
	if mode.IsDir() {
		header.Typeflag, header.Size = tar.TypeDir, 0
	}
	// A minimal Go tar header uses USTAR where possible and PAX for UTF-8
	// or long paths, with no timestamps or owner identities from the source.
	return e.WriteHeader(header)
}

func handoffArchiveMode(mode os.FileMode) os.FileMode {
	permissions := mode.Perm() & 0o755
	if mode.IsDir() {
		permissions |= 0o700
	}
	return permissions
}

func validHandoffArchivePath(name string) bool {
	return protocol.ValidWorkspaceOperationPath(name) && utf8.ValidString(name) &&
		strings.Count(name, "/") < maxHandoffDepth
}

type handoffArchiveInput struct {
	*tar.Reader
	source  io.Reader
	limited *io.LimitedReader
	digest  hash.Hash
}

func newHandoffArchiveInput(ctx context.Context, input HandoffFolderInput) handoffArchiveInput {
	source := handoffContextReader{ctx: ctx, reader: input.Reader}
	limited := &io.LimitedReader{R: source, N: input.Manifest.Bytes}
	digest := sha256.New()
	return handoffArchiveInput{Reader: tar.NewReader(io.TeeReader(limited, digest)), source: source, limited: limited, digest: digest}
}

func (r handoffArchiveInput) verify(expected, canonical HandoffFileManifest) error {
	if r.limited.N != 0 || [sha256.Size]byte(r.digest.Sum(nil)) != expected.SHA256 {
		return ErrHandoffIntegrity
	}
	if canonical != expected {
		return ErrHandoffFolderArchive
	}
	var tail [1]byte
	n, err := io.ReadFull(r.source, tail[:])
	if n != 0 {
		return ErrHandoffIntegrity
	}
	if !errors.Is(err, io.EOF) {
		return errors.Join(ErrHandoffIntegrity, err)
	}
	return nil
}
