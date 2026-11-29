package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceReviewPeerRequest struct {
	Action            string                             `json:"action"`
	RuntimeID         string                             `json:"runtime_id"`
	TaskID            string                             `json:"task_id,omitempty"`
	ProjectResourceID string                             `json:"project_resource_id,omitempty"`
	Path              string                             `json:"path,omitempty"`
	Scope             string                             `json:"scope,omitempty"`
	SessionID         string                             `json:"session_id,omitempty"`
	SDP               *protocol.MirrorSessionDescription `json:"sdp,omitempty"`
}

func readWorkspaceReviewPeerRequest(w http.ResponseWriter, r *http.Request) (workspaceReviewPeerRequest, bool) {
	const maxBody = 2*protocol.MaxWorkspaceReviewSDPBytes + (16 << 10)
	var input workspaceReviewPeerRequest
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil || !validWorkspaceReviewPeerJSON(raw) || json.Unmarshal(raw, &input) != nil || !input.normalize() {
		writeError(w, http.StatusBadRequest, "invalid workspace review peer request")
		return workspaceReviewPeerRequest{}, false
	}
	return input, true
}

func validWorkspaceReviewPeerJSON(raw []byte) bool {
	if !utf8.Valid(raw) {
		return false
	}
	fields, ok := workspaceReviewPeerFields(raw, []string{"action", "runtime_id", "task_id", "project_resource_id", "path", "scope", "session_id", "sdp"})
	if !ok {
		return false
	}
	if sdp := fields["sdp"]; sdp != nil {
		_, ok = workspaceReviewPeerFields(sdp, []string{"type", "sdp"})
	}
	return ok
}

func workspaceReviewPeerFields(raw []byte, allowed []string) (map[string]json.RawMessage, bool) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return nil, false
	}
	fields := make(map[string]json.RawMessage, len(allowed))
	for decoder.More() {
		token, err = decoder.Token()
		key, ok := token.(string)
		if err != nil || !ok || !slices.Contains(allowed, key) || fields[key] != nil {
			return nil, false
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil || bytes.Equal(value, []byte("null")) {
			return nil, false
		}
		fields[key] = value
	}
	if _, err := decoder.Token(); err != nil {
		return nil, false
	}
	_, err = decoder.Token()
	return fields, errors.Is(err, io.EOF)
}

func (input *workspaceReviewPeerRequest) normalize() bool {
	if (input.TaskID == "") == (input.ProjectResourceID == "") || len(input.Path) > 4096 || strings.ContainsFunc(input.Path, unicode.IsControl) {
		return false
	}
	for part := range strings.SplitSeq(strings.ReplaceAll(input.Path, "\\", "/"), "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	if input.Scope == "" {
		input.Scope = "run"
		if input.ProjectResourceID != "" {
			input.Scope = "directory"
		}
	}
	switch input.Scope {
	case "run":
		if input.TaskID == "" {
			return false
		}
	case "directory":
		if input.ProjectResourceID == "" {
			return false
		}
	case "checkout":
	default:
		return false
	}
	switch input.Action {
	case "offer":
		return input.SessionID == "" && validWorkspaceReviewPeerSDP(input.SDP, "offer")
	case "refresh", "close":
		return validWorkspaceReviewPeerID(input.SessionID) && input.SDP == nil
	default:
		return false
	}
}

func (input workspaceReviewPeerRequest) relayAction() string {
	switch input.Action {
	case "offer":
		return protocol.WorkspaceReviewPeerOffer
	case "refresh":
		return protocol.WorkspaceReviewPeerRefresh
	case "close":
		return protocol.WorkspaceReviewPeerClose
	default:
		return ""
	}
}

func (input workspaceReviewPeerRequest) validResult(result *protocol.WorkspaceReviewPeerResult) bool {
	if result == nil || !validWorkspaceReviewPeerID(result.SessionID) || result.ExpiresAt.IsZero() {
		return false
	}
	switch input.Action {
	case "offer":
		return validWorkspaceReviewPeerSDP(result.SDP, "answer") && result.ExpiresAt.After(time.Now())
	case "refresh":
		return result.SessionID == input.SessionID && result.SDP == nil && result.ExpiresAt.After(time.Now())
	case "close":
		return result.SessionID == input.SessionID && result.SDP == nil
	default:
		return false
	}
}

func validWorkspaceReviewPeerID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed != uuid.Nil && parsed.String() == id
}

func validWorkspaceReviewPeerSDP(description *protocol.MirrorSessionDescription, kind string) bool {
	return description != nil && description.Type == kind && len(description.SDP) <= protocol.MaxWorkspaceReviewSDPBytes && description.Validate(kind) == nil
}
