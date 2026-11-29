package localreview

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type gitHandoffExport struct {
	directory, objectFormat string
	selection               GitHandoffSelection
}

func writeGitHandoffBundle(ctx context.Context, git gitHandoffCommand, export gitHandoffExport) (GitHandoffArtifact, error) {
	file, err := os.CreateTemp(export.directory, "multica-*.bundle")
	if err != nil {
		return GitHandoffArtifact{}, err
	}
	published := false
	defer func() {
		if !published {
			file.Close()
			os.Remove(file.Name())
		}
	}()
	digest := sha256.New()
	output := &gitHandoffBundleWriter{output: io.MultiWriter(file, digest)}
	err = git.execute(ctx, gitHandoffIO{output: output}, "bundle", "create", "--version=3", "-", gitHandoffBundleRef, "^"+export.selection.BaseOID)
	if output.exceeded {
		return GitHandoffArtifact{}, ErrGitHandoffTooLarge
	}
	if err != nil {
		return GitHandoffArtifact{}, err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return GitHandoffArtifact{}, err
	}
	if _, err := readGitHandoffBundleHeader(file, export.objectFormat, export.selection); err != nil {
		return GitHandoffArtifact{}, err
	}
	if err := file.Close(); err != nil {
		return GitHandoffArtifact{}, err
	}
	published = true
	return GitHandoffArtifact{Path: file.Name(), Size: output.size, SHA256: hex.EncodeToString(digest.Sum(nil))}, nil
}

type gitHandoffBundleWriter struct {
	output   io.Writer
	size     int64
	exceeded bool
}

func (w *gitHandoffBundleWriter) Write(data []byte) (int, error) {
	if int64(len(data)) > MaxGitHandoffBundleBytes-w.size {
		w.exceeded = true
		return 0, ErrGitHandoffTooLarge
	}
	n, err := w.output.Write(data)
	w.size += int64(n)
	return n, err
}

func stageGitHandoffBundle(ctx context.Context, scratchPath string, artifact GitHandoffArtifact) (*os.File, error) {
	if artifact.Size > MaxGitHandoffBundleBytes {
		return nil, ErrGitHandoffTooLarge
	}
	if artifact.Size <= 0 || !validBlobID(artifact.SHA256) || !filepath.IsAbs(artifact.Path) {
		return nil, ErrGitHandoffArtifact
	}
	info, err := os.Lstat(artifact.Path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() != artifact.Size {
		return nil, ErrGitHandoffArtifact
	}
	source, err := os.Open(artifact.Path)
	if err != nil {
		return nil, err
	}
	defer source.Close()
	opened, err := source.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(info, opened) || opened.Size() != artifact.Size {
		return nil, ErrGitHandoffArtifact
	}
	// The verified copy stays private throughout parsing and indexing.
	staged, err := os.OpenFile(filepath.Join(scratchPath, "handoff.bundle"), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	digest := sha256.New()
	size, err := io.CopyN(io.MultiWriter(staged, digest), reviewContextReader{ctx: ctx, reader: source}, artifact.Size+1)
	if !errors.Is(err, io.EOF) || size != artifact.Size || hex.EncodeToString(digest.Sum(nil)) != artifact.SHA256 {
		staged.Close()
		return nil, errors.Join(ErrGitHandoffArtifact, err)
	}
	if _, err := staged.Seek(0, io.SeekStart); err != nil {
		staged.Close()
		return nil, err
	}
	return staged, nil
}

const maxGitHandoffHeaderBytes = 64 << 10

func readGitHandoffBundleHeader(file *os.File, objectFormat string, selection GitHandoffSelection) (*io.SectionReader, error) {
	reader := bufio.NewReaderSize(file, maxGitHandoffHeaderBytes)
	offset := int64(0)
	next := func() (string, error) {
		line, err := reader.ReadSlice('\n')
		offset += int64(len(line))
		if err != nil || offset > maxGitHandoffHeaderBytes {
			return "", ErrGitHandoffArtifact
		}
		return string(line[:len(line)-1]), nil
	}
	for _, want := range []string{"# v3 git bundle", "@object-format=" + objectFormat} {
		if got, err := next(); err != nil || got != want {
			return nil, ErrGitHandoffArtifact
		}
	}

	baseRequired := false
	headSeen := false
	for {
		line, err := next()
		if err != nil {
			return nil, err
		}
		if line == "" {
			break
		}
		if line == selection.HeadOID+" "+gitHandoffBundleRef && !headSeen {
			headSeen = true
			continue
		}
		prerequisite, _, ok := strings.Cut(strings.TrimPrefix(line, "-"), " ")
		if headSeen || !strings.HasPrefix(line, "-") || !ok || len(prerequisite) != len(selection.BaseOID) || !validGitObjectID(prerequisite) {
			return nil, ErrGitHandoffArtifact
		}
		baseRequired = baseRequired || prerequisite == selection.BaseOID
	}
	if !headSeen {
		return nil, ErrGitHandoffArtifact
	}
	if !baseRequired {
		return nil, fmt.Errorf("%w: bundle does not require the selected base", ErrGitHandoffBase)
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() <= offset {
		return nil, ErrGitHandoffArtifact
	}
	return io.NewSectionReader(file, offset, info.Size()-offset), nil
}
