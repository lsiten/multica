package daemon

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"unicode"
	"unicode/utf8"
)

var (
	errWorkspaceFilePageRevision = errors.New("workspace file revision changed")
	errWorkspaceFilePageRead     = errors.New("cannot read workspace file")
	errWorkspaceFilePageChanged  = errors.New("workspace file changed during read")
	errWorkspaceFilePageText     = errors.New("workspace file is not UTF-8 text")
)

type workspaceFileContentPage struct {
	Path     string                    `json:"path"`
	Revision string                    `json:"content_revision"`
	Content  workspaceFileContentRange `json:"content"`
}

type workspaceFileContentRange struct {
	Text       string `json:"text"`
	Encoding   string `json:"encoding"`
	Offset     int    `json:"offset"`
	NextOffset int    `json:"next_offset"`
	Size       int64  `json:"size"`
	HasMore    bool   `json:"has_more"`
}

type workspaceFilePageRequest struct {
	path, revision string
	offset, limit  int
	strictText     bool
}

type workspaceFilePageSource struct {
	file *os.File
	info os.FileInfo
}

func readWorkspaceFileContentPage(ctx context.Context, source workspaceFilePageSource, request workspaceFilePageRequest) (workspaceFileContentPage, error) {
	if err := ctx.Err(); err != nil {
		return workspaceFileContentPage{}, err
	}
	revision := workspaceFileContentRevision(source.file, source.info)
	if request.revision != "" && request.revision != revision {
		return workspaceFileContentPage{}, errWorkspaceFilePageRevision
	}
	content, err := io.ReadAll(io.NewSectionReader(source.file, int64(request.offset), int64(request.limit)))
	if err != nil {
		return workspaceFileContentPage{}, errWorkspaceFilePageRead
	}
	if err := ctx.Err(); err != nil {
		return workspaceFileContentPage{}, err
	}
	after, err := source.file.Stat()
	if err != nil || workspaceFileContentRevision(source.file, after) != revision {
		return workspaceFileContentPage{}, errWorkspaceFilePageChanged
	}
	size := source.info.Size()
	if request.strictText {
		content, err = workspacePreviewText(content, int64(request.offset+len(content)) < size)
	} else {
		content, err = workspaceLegacyPageText(content)
	}
	if err != nil {
		return workspaceFileContentPage{}, err
	}
	next := request.offset + len(content)
	return workspaceFileContentPage{
		Path: request.path, Revision: revision,
		Content: workspaceFileContentRange{
			Text: string(content), Encoding: "utf8", Offset: request.offset, NextOffset: next,
			Size: size, HasMore: int64(next) < size,
		},
	}, nil
}

func workspaceLegacyPageText(content []byte) ([]byte, error) {
	// Keep the existing HTTP preview's treatment of trailing partial runes.
	for n := range min(4, len(content)) {
		if utf8.Valid(content[:len(content)-n]) {
			return content[:len(content)-n], nil
		}
	}
	if len(content) == 0 {
		return content, nil
	}
	return nil, errWorkspaceFilePageText
}

func workspacePreviewText(content []byte, hasMore bool) ([]byte, error) {
	for index := 0; index < len(content); {
		remaining := content[index:]
		if hasMore && !utf8.FullRune(remaining) {
			return content[:index], nil
		}
		r, size := utf8.DecodeRune(remaining)
		if (r == utf8.RuneError && size == 1) || (unicode.IsControl(r) && r != '\t' && r != '\r' && r != '\n') {
			return nil, errWorkspaceFilePageText
		}
		index += size
	}
	return content, nil
}

func openWorkspaceRegularEntry(parent *os.Root, name string, entry os.FileInfo) (workspaceFilePageSource, error) {
	file, err := parent.OpenFile(name, os.O_RDONLY|workspaceDownloadSourceOpenFlags, 0)
	if err != nil {
		return workspaceFilePageSource{}, err
	}
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(entry, opened) {
		file.Close()
		return workspaceFilePageSource{}, errWorkspaceFilePageChanged
	}
	return workspaceFilePageSource{file: file, info: opened}, nil
}

func (source workspaceFilePageSource) matches(parent *os.Root, name, revision string) bool {
	current, err := parent.Lstat(name)
	return err == nil && os.SameFile(source.info, current) && workspaceFileContentRevision(source.file, current) == revision
}

// The revision uses filesystem metadata so a bounded page never scans the whole file.
func workspaceFileContentRevision(file *os.File, info os.FileInfo) string {
	changeIdentity, _ := workspaceFileChangeIdentity(file, info)
	metadata := fmt.Sprintf("%s\x00%d\x00%d\x00%s", cacheFileIdentity(info), info.Size(), info.ModTime().UnixNano(), changeIdentity)
	return fmt.Sprintf("%x", sha256.Sum256([]byte(metadata)))
}
