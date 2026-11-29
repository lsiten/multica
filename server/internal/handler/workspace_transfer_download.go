package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const maxWorkspaceDownloadSessionIDBytes = 128

type workspaceDownloadRequest struct {
	Action            string                                   `json:"action"`
	TaskID            string                                   `json:"task_id,omitempty"`
	ProjectResourceID string                                   `json:"project_resource_id,omitempty"`
	RuntimeID         string                                   `json:"runtime_id"`
	Path              string                                   `json:"path,omitempty"`
	FileID            string                                   `json:"file_id"`
	SnapshotID        string                                   `json:"snapshot_id,omitempty"`
	SessionID         string                                   `json:"session_id,omitempty"`
	SDP               *protocol.MirrorSessionDescription       `json:"sdp,omitempty"`
	Resume            *protocol.WorkspaceDownloadResumeRequest `json:"resume,omitempty"`
}

type workspaceDownloadOffer struct {
	protocol.WorkspaceTransferResult
	ICE protocol.MirrorICEConfig `json:"ice"`
}

// SignalWorkspaceDownload exchanges SDP with the runtime; the runtime and its
// peer handle the file and own the transfer lifecycle.
func (h *Handler) SignalWorkspaceDownload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	if ctxWorkspaceID(r.Context()) == "" {
		writeError(w, http.StatusBadRequest, "workspace required")
		return
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2*protocol.MaxWorkspaceTransferSDPBytes+(16<<10)))
	decoder.DisallowUnknownFields()
	var input workspaceDownloadRequest
	if err := decoder.Decode(&input); err != nil || !errors.Is(decoder.Decode(&struct{}{}), io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid workspace download request")
		return
	}
	if (input.TaskID == "") == (input.ProjectResourceID == "") || len(input.Path) > 4096 || strings.ContainsRune(input.Path, 0) ||
		(input.SnapshotID != "" && !protocol.ValidWorkspaceContentRevision(input.SnapshotID)) || len(input.SessionID) > maxWorkspaceDownloadSessionIDBytes {
		writeError(w, http.StatusBadRequest, "invalid workspace download scope")
		return
	}
	for _, part := range strings.Split(strings.ReplaceAll(input.Path, "\\", "/"), "/") {
		if part == "." || part == ".." {
			writeError(w, http.StatusBadRequest, "invalid workspace download path")
			return
		}
	}
	signal := &protocol.WorkspaceTransferCommand{SessionID: input.SessionID, SDP: input.SDP, Resume: input.Resume}
	var action string
	switch input.Action {
	case "offer":
		if signal.SessionID == "" && signal.SDP == nil {
			action = protocol.WorkspaceTransferOffer
		}
	case "answer":
		if signal.SessionID != "" && signal.SDP != nil && signal.SDP.Type == "answer" && len(signal.SDP.SDP) <= protocol.MaxWorkspaceTransferSDPBytes && signal.SDP.Validate("answer") == nil {
			action = protocol.WorkspaceTransferAnswer
		}
	case "cancel":
		if signal.SessionID != "" && signal.SDP == nil {
			action = protocol.WorkspaceTransferCancel
		}
	case "renew":
		if signal.SessionID != "" && signal.SDP == nil {
			action = protocol.WorkspaceTransferRenew
		}
	}
	if action == "" || (input.Resume != nil && (action != protocol.WorkspaceTransferOffer || r.URL.Query().Get("windowed") != "1" || !input.Resume.Valid())) {
		writeError(w, http.StatusBadRequest, "invalid workspace download signal")
		return
	}
	fileID, ok := parseUUIDOrBadRequest(w, input.FileID, "file_id")
	if !ok {
		return
	}
	runtimeID, ok := parseUUIDOrBadRequest(w, input.RuntimeID, "runtime_id")
	if !ok {
		return
	}
	input.RuntimeID = uuidToString(runtimeID)
	source, ok := h.authorizeLocalReviewDirectory(w, r, localReviewDirectoryInput{
		userID: userID, taskID: input.TaskID, projectResourceID: input.ProjectResourceID, runtimeID: input.RuntimeID, path: input.Path,
	})
	if !ok {
		return
	}
	if source.binding.RuntimeID != input.RuntimeID {
		writeError(w, http.StatusNotFound, "workspace download runtime not found")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	workspaceID := ctxWorkspaceID(ctx)
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{ID: runtimeID, WorkspaceID: parseUUID(workspaceID)})
	if err != nil || (source.directoryRoot != "" && runtime.DaemonID.String != source.daemonID) {
		writeError(w, http.StatusNotFound, "workspace download runtime not found")
		return
	}
	if runtime.Status != "online" || strings.TrimSpace(runtime.DaemonID.String) == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_download_runtime_offline", "workspace download runtime is offline")
		return
	}
	if !runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferDownloadV1) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_download_unsupported", "runtime does not support direct file downloads")
		return
	}
	if action == protocol.WorkspaceTransferOffer && input.SnapshotID != "" &&
		!runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferDownloadRevisionV1) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_download_unsupported", "runtime cannot confirm a download revision")
		return
	}
	lease := runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferDownloadLeaseV1)
	resumable := action == protocol.WorkspaceTransferOffer && runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferDownloadResumeV1)
	if input.Resume != nil && !resumable {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_download_unsupported", "runtime does not support download resume")
		return
	}
	if action == protocol.WorkspaceTransferRenew && !lease {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_download_unsupported", "runtime does not support download lease renewal")
		return
	}
	directory := newWorkspaceFileDirectory(runtime, source.binding)
	directory.expectedFileID = uuidToString(fileID)
	directory, err = h.captureWorkspaceFileRead(ctx, directory)
	if err != nil {
		writeWorkspaceFileCoordinationError(w, err)
		return
	}
	if !protocol.ValidWorkspaceOperationPath(directory.binding.RelativePath) {
		writeWorkspaceFileCoordinationError(w, errWorkspaceFileUnavailable)
		return
	}
	if action == protocol.WorkspaceTransferOffer {
		signal.Windowed = r.URL.Query().Get("windowed") == "1"
		signal.RequireClaimantInstance = runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferDownloadAffinityV1)
		plan, ok := h.runtimeMirrorPlan(w, r.WithContext(ctx), runtime)
		if !ok {
			return
		}
		ice := plan.Protocol()
		if ice.ICETransportPolicy == mirror.NetworkTransportPolicyRelay && !ice.TURNConfigured {
			writeErrorCode(w, http.StatusConflict, "workspace_download_relay_unavailable", "configured relay is unavailable")
			return
		}
		signal.ICE = &ice
	}
	if action == protocol.WorkspaceTransferRenew || (action == protocol.WorkspaceTransferOffer && lease && r.URL.Query().Get("lease") == "1") {
		deadline := time.Now().UTC().Add(protocol.WorkspaceDownloadLeaseTTL)
		signal.LeaseExpiresAt = &deadline
	}
	exchange, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: workspaceID, RuntimeID: input.RuntimeID, ActorID: userID,
		TaskID: source.binding.TaskID, ProjectResourceID: source.binding.ProjectResourceID,
		Path: source.binding.WorkDir, DirectoryRoot: source.directoryRoot, RelativePath: directory.binding.RelativePath,
		Action: action, FileID: directory.expectedFileID, SnapshotID: input.SnapshotID, WorkspaceTransfer: signal,
	})
	if err != nil {
		writeError(w, http.StatusTooManyRequests, "workspace download relay busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "workspace download runtime did not respond")
		return
	}
	if result.Error != "" {
		if action == protocol.WorkspaceTransferOffer && (input.SnapshotID != "" || input.Resume != nil) && result.Error == protocol.WorkspaceDownloadRevisionChanged {
			writeErrorCode(w, http.StatusConflict, "workspace_download_revision_changed", "workspace file changed after preview")
			return
		}
		writeErrorCode(w, http.StatusConflict, "workspace_download_unavailable", "workspace download is unavailable")
		return
	}
	if action != protocol.WorkspaceTransferOffer {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	offer := result.WorkspaceTransfer
	if !validWorkspaceDownloadOffer(offer) || (offer.Windowed && !signal.Windowed) || (signal.LeaseExpiresAt != nil &&
		(offer.LeaseExpiresAt == nil || offer.LeaseExpiresAt.IsZero() || offer.LeaseExpiresAt.After(*signal.LeaseExpiresAt))) {
		writeError(w, http.StatusBadGateway, "invalid workspace download response")
		return
	}
	if (signal.RequireClaimantInstance || input.Resume != nil) && protocol.WorkspaceDownloadSessionInstance(offer.SessionID) == "" {
		writeError(w, http.StatusBadGateway, "invalid workspace download claimant confirmation")
		return
	}
	if (input.Resume == nil) != (offer.Resume == nil) || (offer.Resume != nil &&
		(!offer.Windowed || offer.Resume.Offset != input.Resume.Offset || offer.Resume.Offset >= offer.Size ||
			!strings.EqualFold(offer.SHA256, input.Resume.SHA256))) {
		writeError(w, http.StatusBadGateway, "invalid workspace download resume response")
		return
	}
	if input.SnapshotID != offer.ContentRevision {
		if input.SnapshotID != "" && protocol.ValidWorkspaceContentRevision(offer.ContentRevision) {
			writeErrorCode(w, http.StatusConflict, "workspace_download_revision_changed", "workspace file changed after preview")
		} else {
			writeError(w, http.StatusBadGateway, "invalid workspace download revision confirmation")
		}
		return
	}
	response := workspaceDownloadOffer{WorkspaceTransferResult: *offer, ICE: *signal.ICE}
	response.Resumable = resumable && offer.Windowed && (offer.Resumable || offer.Resume != nil)
	if signal.LeaseExpiresAt == nil {
		response.LeaseExpiresAt = nil
	}
	writeJSON(w, http.StatusOK, response)
}

func validWorkspaceDownloadOffer(offer *protocol.WorkspaceTransferResult) bool {
	if offer == nil || offer.SessionID == "" || len(offer.SessionID) > maxWorkspaceDownloadSessionIDBytes || offer.Size < 0 || offer.ExpiresAt.IsZero() || offer.SDP.Type != "offer" || len(offer.SDP.SDP) > protocol.MaxWorkspaceTransferSDPBytes || offer.SDP.Validate("offer") != nil || len(offer.SHA256) != 2*sha256.Size {
		return false
	}
	_, err := hex.DecodeString(offer.SHA256)
	if err != nil || offer.Resume == nil {
		return err == nil
	}
	if len(offer.Resume.SuffixSHA256) != 2*sha256.Size {
		return false
	}
	_, err = hex.DecodeString(offer.Resume.SuffixSHA256)
	return err == nil
}
