package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/mirror"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceGitHandoffStart struct {
	workspaceGitHandoffSelection
	ID          string                      `json:"id"`
	Source      workspaceGitHandoffEndpoint `json:"source"`
	Destination workspaceGitHandoffEndpoint `json:"destination"`
}

type workspaceGitHandoffResponse struct {
	ID          string                              `json:"id"`
	State       string                              `json:"state"`
	IsolatedRef string                              `json:"isolated_ref,omitempty"`
	Error       string                              `json:"error,omitempty"`
	Progress    *protocol.WorkspaceTransferProgress `json:"progress,omitempty"`
}

func (h *Handler) MountWorkspaceGitHandoffRoutes(r chi.Router) {
	r.Post("/git-handoffs", h.StartWorkspaceGitHandoff)
	r.Get("/git-handoffs/{id}", h.GetWorkspaceGitHandoff)
	r.Delete("/git-handoffs/{id}", h.CancelWorkspaceGitHandoff)
}

func (h *Handler) StartWorkspaceGitHandoff(w http.ResponseWriter, r *http.Request) {
	key, ok := workspaceHandoffRequestKey(w, r, "")
	if !ok {
		return
	}
	input, ok := readWorkspaceGitHandoffStart(w, r)
	if !ok {
		return
	}
	// The decoder accepts only canonical UUIDs, so the normalized request hash
	// cannot change based on alternate spellings of a runtime or resource.
	key.ID = parseUUID(input.ID)
	encoded, err := json.Marshal(input)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid Git handoff request")
		return
	}
	hash := workspaceFileDigest("git_handoff\x00" + string(encoded))
	ctx := r.Context()
	previous, err := h.Queries.GetWorkspaceHandoff(ctx, key)
	if !errors.Is(err, pgx.ErrNoRows) {
		h.respondWorkspaceGitHandoffReplay(w, r, previous, hash, err)
		return
	}

	if input.Source.RuntimeID == input.Destination.RuntimeID {
		writeErrorCode(w, http.StatusConflict, "workspace_git_handoff_same_runtime", "Git handoff requires distinct runtimes")
		return
	}

	actor := uuidToString(key.ActorID)
	source, sourceRuntime, ok := h.resolveWorkspaceGitHandoffSide(w, r, workspaceGitHandoffLookup{
		actor: actor, endpoint: input.Source, selection: input.workspaceGitHandoffSelection,
	})
	if !ok {
		return
	}
	destination, targetRuntime, ok := h.resolveWorkspaceGitHandoffSide(w, r, workspaceGitHandoffLookup{
		actor: actor, endpoint: input.Destination, selection: input.workspaceGitHandoffSelection, destination: true,
	})
	if !ok {
		return
	}
	if gitHandoffOrigin(source.Git.RepoURL) != gitHandoffOrigin(destination.Git.RepoURL) {
		writeErrorCode(w, http.StatusConflict, "workspace_git_handoff_repository_mismatch", "Git handoff endpoints must use the same repository")
		return
	}
	if !workspaceGitHandoffRuntimeReady(w, sourceRuntime) || !workspaceGitHandoffRuntimeReady(w, targetRuntime) {
		return
	}
	plan, ok := h.runtimeMirrorPlan(w, r, sourceRuntime)
	if !ok {
		return
	}
	ice := plan.Protocol()
	if ice.ICETransportPolicy == mirror.NetworkTransportPolicyRelay && !ice.TURNConfigured {
		writeErrorCode(w, http.StatusConflict, "workspace_git_handoff_relay_unavailable", "configured relay is unavailable")
		return
	}
	sides := workspaceHandoffSides{source: source, destination: destination}
	row, admitted, err := h.admitWorkspaceHandoff(ctx, workspaceHandoffAdmission{key: key, hash: hash, sides: sides})
	if !admitted {
		h.respondWorkspaceGitHandoffReplay(w, r, row, hash, err)
		return
	}
	setup, stop := context.WithDeadline(context.WithoutCancel(ctx), row.ExpiresAt.Time)
	defer stop()
	windowed := runtimeHasCapability(sourceRuntime.Metadata, protocol.DaemonCapabilityWorkspaceHandoffWindowV1) &&
		runtimeHasCapability(targetRuntime.Metadata, protocol.DaemonCapabilityWorkspaceHandoffWindowV1)
	row, err = h.startWorkspaceGitHandoffPeers(setup, row, workspaceGitHandoffSetup{sides: sides, ice: ice, request: r, windowed: windowed})
	writeWorkspaceGitHandoffResponse(w, row, err)
}

func readWorkspaceGitHandoffStart(w http.ResponseWriter, r *http.Request) (workspaceGitHandoffStart, bool) {
	var input workspaceGitHandoffStart
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || !errors.Is(decoder.Decode(&struct{}{}), io.EOF) ||
		!canonicalGitHandoffUUID(input.ID) || !input.workspaceGitHandoffSelection.valid() ||
		!input.Source.valid() || !input.Destination.valid() {
		writeError(w, http.StatusBadRequest, "invalid Git handoff request")
		return workspaceGitHandoffStart{}, false
	}
	return input, true
}

func (endpoint workspaceGitHandoffEndpoint) valid() bool {
	if !validWorkspaceHandoffEndpoint(endpoint.workspaceHandoffEndpoint) ||
		!canonicalGitHandoffUUID(endpoint.RuntimeID) || !canonicalGitHandoffUUID(endpoint.RepositoryResourceID) ||
		(endpoint.Path != "" && !isAbsoluteLocalPath(endpoint.Path)) {
		return false
	}
	if endpoint.TaskID != "" {
		return canonicalGitHandoffUUID(endpoint.TaskID)
	}
	return canonicalGitHandoffUUID(endpoint.ProjectResourceID)
}

func workspaceGitHandoffRuntimeReady(w http.ResponseWriter, runtime db.AgentRuntime) bool {
	if runtime.Status != "online" || strings.TrimSpace(runtime.DaemonID.String) == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_git_handoff_runtime_offline", "Git handoff runtime is offline")
		return false
	}
	if !runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceGitHandoffV1) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_git_handoff_unsupported", "runtime does not support Git handoff")
		return false
	}
	return true
}

func (h *Handler) GetWorkspaceGitHandoff(w http.ResponseWriter, r *http.Request) {
	h.respondWorkspaceGitHandoff(w, r, false)
}

func (h *Handler) CancelWorkspaceGitHandoff(w http.ResponseWriter, r *http.Request) {
	h.respondWorkspaceGitHandoff(w, r, true)
}

func (h *Handler) respondWorkspaceGitHandoff(w http.ResponseWriter, r *http.Request, cancel bool) {
	key, ok := workspaceHandoffRequestKey(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	row, err := h.Queries.GetWorkspaceHandoff(r.Context(), key)
	if err != nil {
		writeWorkspaceGitHandoffResponse(w, row, err)
		return
	}
	sides, ok := h.reauthorizeWorkspaceGitHandoff(w, r, row, !cancel)
	if !ok {
		return
	}
	ctx := r.Context()
	if cancel {
		ctx = context.WithoutCancel(ctx)
	}
	control, stop := context.WithTimeout(ctx, workspaceHandoffControlTTL)
	defer stop()
	result := h.syncHandoffStatus(control, row, sides, cancel, h.syncWorkspaceGitHandoff)
	writeWorkspaceGitHandoffStatus(w, result.row, result.err, result.progress)
}

func (h *Handler) respondWorkspaceGitHandoffReplay(w http.ResponseWriter, r *http.Request, row db.WorkspaceHandoff, hash string, err error) {
	if err != nil {
		writeWorkspaceGitHandoffResponse(w, row, err)
		return
	}
	if _, git := gitHandoffStoredSides(row); !git {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_id_reused", "handoff ID belongs to another request")
		return
	}
	if _, ok := h.reauthorizeWorkspaceGitHandoff(w, r, row, false); !ok {
		return
	}
	if row.RequestHash != hash {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_id_reused", "handoff ID belongs to another request")
		return
	}
	writeWorkspaceGitHandoffResponse(w, row, nil)
}

func writeWorkspaceGitHandoffResponse(w http.ResponseWriter, row db.WorkspaceHandoff, err error) {
	writeWorkspaceGitHandoffStatus(w, row, err, protocol.WorkspaceTransferProgress{})
}

func writeWorkspaceGitHandoffStatus(w http.ResponseWriter, row db.WorkspaceHandoff, err error, progress protocol.WorkspaceTransferProgress) {
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, workspaceGitHandoffNotFound)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Git handoff status unavailable")
		return
	}
	response := workspaceGitHandoffResponse{ID: uuidToString(row.ID), State: row.State, Error: row.ErrorCode}
	status := http.StatusOK
	switch row.State {
	case workspaceHandoffStarting:
		status = http.StatusAccepted
	case workspaceHandoffReceiving:
		status = http.StatusAccepted
		if progress.Valid() {
			response.Progress = &progress
		}
	case workspaceHandoffCopied:
		// The state transition verifies this deterministic ref in the target
		// receipt before persisting copied. Replay is independent of the peer.
		response.IsolatedRef = workspaceGitHandoffRef(row)
	}
	writeJSON(w, status, response)
}

func workspaceGitHandoffRef(row db.WorkspaceHandoff) string {
	return "refs/multica/handoffs/" + uuidToString(row.ID)
}
