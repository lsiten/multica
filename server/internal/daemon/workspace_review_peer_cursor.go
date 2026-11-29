package daemon

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceReviewCursorTag = 16

func (s *workspaceReviewSession) makeCursor(request workspacereviewpeer.Request, offset int, revision string) string {
	payloadSize := 4 + len(revision)
	cursor := make([]byte, payloadSize+workspaceReviewCursorTag)
	binary.BigEndian.PutUint32(cursor[:4], uint32(offset))
	copy(cursor[4:], revision)
	mac := hmac.New(sha256.New, s.cursorKey[:])
	fmt.Fprintf(mac, "%s\x00%s\x00%s\x00", request.Operation, request.Path, request.Ref)
	mac.Write(cursor[:payloadSize])
	copy(cursor[payloadSize:], mac.Sum(nil))
	return base64.RawURLEncoding.EncodeToString(cursor)
}

func (s *workspaceReviewSession) readCursor(request workspacereviewpeer.Request) (offset int, revision string, err error) {
	if request.DirectoryOffset != 0 {
		return int(request.DirectoryOffset), request.ListingRevision, nil
	}
	if request.HistoryOffset != 0 {
		return int(request.HistoryOffset), request.Ref, nil
	}
	if request.Cursor == "" {
		return 0, "", nil
	}
	if len(request.Cursor) > base64.RawURLEncoding.EncodedLen(4+sha256.Size*2+workspaceReviewCursorTag) {
		return 0, "", errWorkspaceReviewPeerCommand
	}
	cursor, err := base64.RawURLEncoding.DecodeString(request.Cursor)
	if err != nil || len(cursor) < 4+workspaceReviewCursorTag {
		return 0, "", errWorkspaceReviewPeerCommand
	}
	payloadSize := len(cursor) - workspaceReviewCursorTag
	offset = int(binary.BigEndian.Uint32(cursor[:4]))
	revision = string(cursor[4:payloadSize])
	if offset <= 0 || !validWorkspaceReviewCursorRevision(request.Operation, revision) ||
		!hmac.Equal([]byte(request.Cursor), []byte(s.makeCursor(request, offset, revision))) {
		return 0, "", errWorkspaceReviewPeerCommand
	}
	return offset, revision, nil
}

func validWorkspaceReviewCursorRevision(operation workspacereviewpeer.Operation, revision string) bool {
	switch operation {
	case workspacereviewpeer.ListDirectories, workspacereviewpeer.GitBranches, workspacereviewpeer.GitRepositories:
		return protocol.ValidWorkspaceContentRevision(revision)
	case workspacereviewpeer.GitHistory:
		if len(revision) != 40 && len(revision) != 64 {
			return false
		}
		_, err := hex.DecodeString(revision)
		return err == nil
	default:
		return revision == ""
	}
}
