package workspacereviewpeer

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const (
	ChannelLabel     = "workspace-review-v1"
	ChannelID        = 2
	MaxRequestBytes  = 4 * 1024
	MaxResponseBytes = 32 * 1024
	MaxPageItems     = 100
	MaxPreviewBytes  = 4 * 1024
	maxPreviewOffset = 1<<31 - 1 - MaxPreviewBytes
)

var (
	ErrClosed     = errors.New("workspace review peer closed")
	ErrBusy       = errors.New("workspace review request already in flight")
	ErrProtocol   = errors.New("invalid workspace review frame")
	ErrBadRequest = errors.New("invalid workspace review request")
	ErrTooLarge   = errors.New("workspace review result exceeds frame limit")
	ErrFailed     = errors.New("workspace review operation failed")
)

// Operation identifies a bounded read-only operation.
type Operation string

const (
	GitOverview           Operation = "git.overview"
	GitBranches           Operation = "git.branches"
	GitHistory            Operation = "git.history"
	GitRepositories       Operation = "git.repositories"
	GitReview             Operation = "git.review"
	GitReviewCapabilities Operation = "git.review.capabilities"
	ListDirectories       Operation = "directories.list"
	FilePreview           Operation = "file.preview"
	FileSearch            Operation = "file.search"
)

const MaxSearchFiles = 8

type FileSearchRequest struct {
	Query string   `json:"query"`
	Paths []string `json:"paths"`
}

// Request selects data within the scope already bound to the peer.
// Path is relative to that scope. Limit 0 lets the handler choose a bounded default.
type Request struct {
	Operation       Operation          `json:"op"`
	Path            string             `json:"path,omitempty"`
	Ref             string             `json:"ref,omitempty"`
	Cursor          string             `json:"cursor,omitempty"`
	Limit           uint16             `json:"limit,omitempty"`
	ContentRevision string             `json:"content_revision,omitempty"`
	PreviewOffset   uint32             `json:"preview_offset,omitempty"`
	DirectoryOffset uint32             `json:"directory_offset,omitempty"`
	ListingRevision string             `json:"listing_revision,omitempty"`
	HistoryOffset   uint32             `json:"history_offset,omitempty"`
	Search          *FileSearchRequest `json:"search,omitempty"`
	GitReviewRequest
}

type requestFrame struct {
	ID uint32 `json:"id"`
	Request
}

type failureCode string

const (
	badRequest failureCode = "bad_request"
	tooLarge   failureCode = "too_large"
	failed     failureCode = "failed"
)

type responseFrame struct {
	ID     uint32          `json:"id"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  failureCode     `json:"error,omitempty"`
}

func (r Request) validate() error {
	if (r.Search != nil) != (r.Operation == FileSearch) {
		return ErrBadRequest
	}
	if (r.DirectoryOffset != 0 || r.ListingRevision != "") && (r.Operation != ListDirectories || r.Cursor != "" ||
		r.DirectoryOffset == 0 || r.DirectoryOffset > 1<<31-1 || !protocol.ValidWorkspaceContentRevision(r.ListingRevision)) {
		return ErrBadRequest
	}
	if r.HistoryOffset != 0 && (r.Operation != GitHistory || r.Cursor != "" || r.HistoryOffset > 1<<31-1 || !validGitReviewOID(r.Ref)) {
		return ErrBadRequest
	}
	if r.PreviewOffset != 0 && (r.Operation != FilePreview || r.PreviewOffset > maxPreviewOffset || !protocol.ValidWorkspaceContentRevision(r.ContentRevision)) {
		return ErrBadRequest
	}
	if r.Operation == GitReview {
		return r.validateGitReview()
	}
	if r.GitReviewRequest != (GitReviewRequest{}) {
		return ErrBadRequest
	}
	if r.ContentRevision != "" && (r.Operation != FilePreview || !protocol.ValidWorkspaceContentRevision(r.ContentRevision)) {
		return ErrBadRequest
	}
	limit := uint16(MaxPageItems)
	switch r.Operation {
	case GitReviewCapabilities:
		if r.Path != "" || r.Ref != "" || r.Cursor != "" || r.Limit != 0 {
			return ErrBadRequest
		}
	case GitOverview:
		if r.Ref != "" || r.Cursor != "" || r.Limit != 0 {
			return ErrBadRequest
		}
	case GitRepositories:
		if r.Path != "" || r.Ref != "" {
			return ErrBadRequest
		}
	case GitBranches, ListDirectories:
		if r.Ref != "" {
			return ErrBadRequest
		}
	case GitHistory:
	case FilePreview:
		if r.Path == "" || r.Ref != "" || r.Cursor != "" {
			return ErrBadRequest
		}
		limit = MaxPreviewBytes
	case FileSearch:
		if r.Path != "" || r.Ref != "" || r.Cursor != "" || r.Limit != 0 || !r.Search.valid() {
			return ErrBadRequest
		}
	default:
		return ErrBadRequest
	}
	if r.Path != "" && (r.Path == "." || !fs.ValidPath(r.Path) || strings.ContainsAny(r.Path, "\\:")) {
		return ErrBadRequest
	}
	if strings.HasPrefix(r.Ref, "-") || !boundedText(r.Path, 1024) || !boundedText(r.Ref, 256) {
		return ErrBadRequest
	}
	if r.Limit > limit || len(r.Cursor) > 1024 || strings.ContainsFunc(r.Cursor, func(c rune) bool {
		return !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_')
	}) {
		return ErrBadRequest
	}
	return nil
}

func (s FileSearchRequest) valid() bool {
	if strings.TrimSpace(s.Query) == "" || !boundedText(s.Query, 256) || len(s.Paths) == 0 || len(s.Paths) > MaxSearchFiles {
		return false
	}
	seen := make(map[string]struct{}, len(s.Paths))
	for _, name := range s.Paths {
		if !protocol.ValidWorkspaceOperationPath(name) || strings.ContainsAny(name, "\\:") || !boundedText(name, 1024) {
			return false
		}
		if _, exists := seen[name]; exists {
			return false
		}
		seen[name] = struct{}{}
	}
	return true
}

func boundedText(value string, limit int) bool {
	return len(value) <= limit && utf8.ValidString(value) && !strings.ContainsFunc(value, unicode.IsControl)
}

func (f responseFrame) operationError() error {
	switch f.Error {
	case "":
		if validResult(f.Result) {
			return nil
		}
	case badRequest:
		if len(f.Result) == 0 {
			return ErrBadRequest
		}
	case tooLarge:
		if len(f.Result) == 0 {
			return ErrTooLarge
		}
	case failed:
		if len(f.Result) == 0 {
			return ErrFailed
		}
	}
	return ErrProtocol
}

func validResult(result json.RawMessage) bool {
	result = bytes.TrimSpace(result)
	return len(result) > 0 && result[0] == '{' && utf8.Valid(result) && json.Valid(result)
}

func decodeFrame[T requestFrame | responseFrame](message webrtc.DataChannelMessage, maxBytes int, target *T) error {
	if !message.IsString || len(message.Data) > maxBytes || !utf8.Valid(message.Data) || !validEnvelope(message.Data) {
		return ErrProtocol
	}
	decoder := json.NewDecoder(bytes.NewReader(message.Data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("%w: %w", ErrProtocol, err)
	}
	return nil
}

func validEnvelope(data []byte) bool {
	decoder := json.NewDecoder(bytes.NewReader(data))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return false
	}
	seen := make(map[string]struct{}, 8)
	var operation Operation
	hasGitSelectors := false
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return false
		}
		key, ok := token.(string)
		if !ok {
			return false
		}
		switch key {
		case "id", "op", "path", "ref", "cursor", "limit", "content_revision", "preview_offset", "directory_offset", "listing_revision", "history_offset", "search", "result", "error":
		case "action", "target", "git_scope", "commit_sha", "version_id", "file_path", "index_side", "index_id", "head", "branch", "offset", "git_grant":
			hasGitSelectors = true
		default:
			return false
		}
		if _, duplicate := seen[key]; duplicate {
			return false
		}
		seen[key] = struct{}{}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil || bytes.Equal(value, []byte("null")) {
			return false
		}
		if key == "op" && json.Unmarshal(value, &operation) != nil {
			return false
		}
	}
	_, result := seen["result"]
	_, failure := seen["error"]
	if (result && failure) || (hasGitSelectors && operation != GitReview) {
		return false
	}
	if _, err := decoder.Token(); err != nil {
		return false
	}
	_, err = decoder.Token()
	return errors.Is(err, io.EOF)
}
