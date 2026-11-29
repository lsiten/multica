package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceReviewPeerOfferTimeout = 22 * time.Second
const workspaceReviewPeerControlTimeout = 10 * time.Second
const workspaceReviewPeerRetryAfterSeconds = "2"

type workspaceReviewDirectoryAuthority struct {
	DirectoryID             string `json:"directory_id"`
	FileOperationsSupported bool   `json:"file_operations_supported"`
}

type workspaceReviewPeerAnswerResponse struct {
	protocol.WorkspaceReviewPeerResult
	DirectoryAuthority *workspaceReviewDirectoryAuthority `json:"directory_authority,omitempty"`
}

// SignalWorkspaceReviewPeer reauthorizes each control on the same directory.
// Only signaling crosses the API. The runtime enforces the peer's exact lease.
func (h *Handler) SignalWorkspaceReviewPeer(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, "workspace required")
		return
	}

	input, ok := readWorkspaceReviewPeerRequest(w, r)
	if !ok {
		return
	}
	runtimeID, ok := parseUUIDOrBadRequest(w, input.RuntimeID, "runtime_id")
	if !ok {
		return
	}
	input.RuntimeID = uuidToString(runtimeID)
	timeout := workspaceReviewPeerControlTimeout
	if input.Action == "offer" {
		timeout = workspaceReviewPeerOfferTimeout
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	r = r.WithContext(ctx)
	if input.ProjectResourceID != "" && input.Path == "" {
		input.Path, ok = h.workspaceReviewPeerRegisteredRoot(w, r, input.ProjectResourceID)
		if !ok {
			return
		}
	}
	source, ok := h.authorizeLocalReviewDirectory(w, r, localReviewDirectoryInput{
		userID: userID, taskID: input.TaskID, projectResourceID: input.ProjectResourceID,
		runtimeID: input.RuntimeID, path: input.Path, scope: input.Scope,
	})
	if !ok {
		return
	}
	if source.binding.RuntimeID != input.RuntimeID {
		writeError(w, http.StatusNotFound, "workspace review runtime not found")
		return
	}
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{ID: runtimeID, WorkspaceID: parseUUID(workspaceID)})
	if err != nil || (source.directoryRoot != "" && runtime.DaemonID.String != source.daemonID) {
		writeError(w, http.StatusNotFound, "workspace review runtime not found")
		return
	}
	if runtime.Status != "online" || strings.TrimSpace(runtime.DaemonID.String) == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_review_peer_runtime_offline", "workspace review runtime is offline")
		return
	}
	if !runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceReviewPeerV1) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_review_peer_unsupported", "runtime does not support workspace review peers")
		return
	}

	instance := r.URL.Query().Get("relay_instance")
	if instance != "" && (input.Action == "offer" || !protocol.ValidLocalReviewRoutingKey(instance)) {
		writeError(w, http.StatusBadRequest, "invalid workspace review peer claimant")
		return
	}
	signal := &protocol.WorkspaceReviewPeerCommand{SessionID: input.SessionID, SDP: input.SDP, ClaimantInstance: instance}
	if input.Action == "offer" {
		signal.RequireClaimantInstance = r.URL.Query().Get("claim_affinity") == "1" &&
			runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceReviewPeerAffinityV1)
		signal.ParallelReads = r.URL.Query().Get("parallel_reads") == "1"
		plan, ok := h.runtimeMirrorPlan(w, r, runtime)
		if !ok {
			return
		}
		ice := plan.Protocol()
		if ice.ICETransportPolicy == mirror.NetworkTransportPolicyRelay && !ice.TURNConfigured {
			writeErrorCode(w, http.StatusConflict, "workspace_review_peer_relay_unavailable", "configured relay is unavailable")
			return
		}
		signal.ICE = &ice
	}
	exchange, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: workspaceID, RuntimeID: input.RuntimeID, ActorID: userID,
		TaskID: source.binding.TaskID, ProjectResourceID: source.binding.ProjectResourceID,
		Path: source.binding.WorkDir, DirectoryRoot: source.directoryRoot, Scope: input.Scope,
		Action: input.relayAction(), WorkspaceReviewPeer: signal,
	})
	if err != nil {
		w.Header().Set("Retry-After", workspaceReviewPeerRetryAfterSeconds)
		writeError(w, http.StatusTooManyRequests, "workspace review relay busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "workspace review runtime did not respond")
		return
	}
	if result.Error != "" {
		if input.Action == "offer" && result.Error == protocol.WorkspaceReviewPeerCapacityReached {
			w.Header().Set("Retry-After", workspaceReviewPeerRetryAfterSeconds)
			writeErrorCode(w, http.StatusTooManyRequests, "workspace_review_peer_capacity_reached", "workspace review peer capacity reached")
			return
		}
		writeErrorCode(w, http.StatusConflict, "workspace_review_peer_unavailable", "workspace review peer is unavailable")
		return
	}
	if !input.validResult(result.WorkspaceReviewPeer) {
		writeError(w, http.StatusBadGateway, "invalid workspace review peer response")
		return
	}
	if (signal.RequireClaimantInstance && !protocol.ValidLocalReviewRoutingKey(result.WorkspaceReviewPeer.RelayInstance)) ||
		(!signal.RequireClaimantInstance && result.WorkspaceReviewPeer.RelayInstance != instance) {
		writeError(w, http.StatusBadGateway, "invalid workspace review peer claimant confirmation")
		return
	}
	if input.Action == "close" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	reply := *result.WorkspaceReviewPeer
	reply.CancelReads = reply.CancelReads && input.Action == "offer" && r.URL.Query().Get("cancel_reads") == "1"
	reply.ParallelReads = reply.ParallelReads && signal.ParallelReads
	reply.DirectoryPositions = reply.DirectoryPositions && input.Action == "offer" && r.URL.Query().Get("directory_positions") == "1"
	reply.HistoryPositions = reply.HistoryPositions && input.Action == "offer" && r.URL.Query().Get("history_positions") == "1"
	answer := workspaceReviewPeerAnswerResponse{WorkspaceReviewPeerResult: reply}
	if input.Action == "offer" && r.URL.Query().Get("directory_authority") == "1" {
		answer.DirectoryAuthority = workspacePeerDirectoryAuthority(userID, runtime, source)
	}
	writeJSON(w, http.StatusOK, answer)
}

func workspacePeerDirectoryAuthority(actor string, runtime db.AgentRuntime, source localReviewDirectory) *workspaceReviewDirectoryAuthority {
	if !runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceItemV1) ||
		(source.directoryRoot != "" && source.directoryRoot != source.binding.WorkDir) {
		return nil
	}
	directory := newWorkspaceFileDirectory(runtime, source.binding)
	allowed := source.fileOperationsAllowed
	if source.binding.ProjectResourceID != "" {
		allowed = (projectWorkspaceFileRequest{
			command: protocol.LocalReviewCommand{Scope: "directory", ActorID: actor}, source: source, directory: directory,
		}).operationsAuthorized()
	}
	return &workspaceReviewDirectoryAuthority{DirectoryID: directory.key, FileOperationsSupported: allowed}
}

func (h *Handler) workspaceReviewPeerRegisteredRoot(w http.ResponseWriter, r *http.Request, resourceID string) (string, bool) {
	id, ok := parseUUIDOrBadRequest(w, resourceID, "project_resource_id")
	if !ok {
		return "", false
	}
	resource, err := h.Queries.GetProjectResourceInWorkspace(r.Context(), db.GetProjectResourceInWorkspaceParams{
		ID: id, WorkspaceID: parseUUID(ctxWorkspaceID(r.Context())),
	})
	if err != nil || resource.ResourceType != "local_directory" {
		writeError(w, http.StatusNotFound, "project directory not found")
		return "", false
	}
	if _, ok := h.loadProjectForResource(w, r, uuidToString(resource.ProjectID)); !ok {
		return "", false
	}
	var ref localDirectoryRef
	if json.Unmarshal(resource.ResourceRef, &ref) != nil || ref.LocalPath == "" {
		writeError(w, http.StatusBadRequest, "invalid project directory")
		return "", false
	}
	return ref.LocalPath, true
}
