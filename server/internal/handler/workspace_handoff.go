package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/mirror"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceHandoffSetupTTL = 45 * time.Second

type workspaceHandoffResponse struct {
	ID       string                                `json:"id"`
	State    string                                `json:"state"`
	Error    string                                `json:"error,omitempty"`
	Result   *protocol.WorkspaceLocalHandoffResult `json:"result,omitempty"`
	Progress *protocol.WorkspaceTransferProgress   `json:"progress,omitempty"`
}

func (h *Handler) MountWorkspaceHandoffRoutes(r chi.Router) {
	r.Post("/workspace-handoffs", h.StartWorkspaceHandoff)
	r.Get("/workspace-handoffs/{id}", h.GetWorkspaceHandoff)
	r.Delete("/workspace-handoffs/{id}", h.CancelWorkspaceHandoff)
	r.Post("/workspace-handoffs/{id}/complete-move", h.CompleteWorkspaceHandoffMove)
}

func (h *Handler) StartWorkspaceHandoff(w http.ResponseWriter, r *http.Request) {
	key, ok := workspaceHandoffRequestKey(w, r, "")
	if !ok {
		return
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	var input workspaceHandoffStart
	if err := decoder.Decode(&input); err != nil || !errors.Is(decoder.Decode(&struct{}{}), io.EOF) ||
		!validWorkspaceHandoffEndpoint(input.Source.workspaceHandoffEndpoint) || !validWorkspaceHandoffEndpoint(input.Destination.workspaceHandoffEndpoint) ||
		!protocol.ValidWorkspaceOperationPath(input.Destination.RelativePath) || len(input.Source.SnapshotID) > 64 {
		writeError(w, http.StatusBadRequest, "invalid workspace handoff request")
		return
	}
	key.ID, ok = parseUUIDOrBadRequest(w, input.ID, "id")
	if !ok {
		return
	}
	fileID, ok := parseUUIDOrBadRequest(w, input.Source.FileID, "file_id")
	if !ok {
		return
	}
	input.ID, input.Source.FileID = uuidToString(key.ID), uuidToString(fileID)
	encoded, err := json.Marshal(input)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid workspace handoff request")
		return
	}
	move := r.URL.Query().Get("intent") == "move"
	legacyHash := workspaceFileDigest(string(encoded))
	requestHash := legacyHash
	if move {
		requestHash = workspaceFileDigest("move\x00" + string(encoded))
	}
	ctx := r.Context()
	previous, err := h.Queries.GetWorkspaceHandoff(ctx, key)
	if !errors.Is(err, pgx.ErrNoRows) {
		if move && previous.RequestHash == legacyHash {
			requestHash = legacyHash
		}
		h.respondWorkspaceHandoffReplay(w, r, previous, requestHash, err)
		return
	}
	actor := uuidToString(key.ActorID)
	source, sourceFiles, ok := h.resolveWorkspaceHandoffSide(w, r, workspaceHandoffLookup{actor: actor, endpoint: input.Source.workspaceHandoffEndpoint})
	if !ok {
		return
	}
	destination, destinationFiles, ok := h.resolveWorkspaceHandoffSide(w, r, workspaceHandoffLookup{actor: actor, endpoint: input.Destination.workspaceHandoffEndpoint, destination: true})
	if !ok {
		return
	}
	sides := workspaceHandoffSides{source: source, destination: destination}
	if sides.sameDaemon() {
		if !workspaceHandoffLocalReady(w, actor, sourceFiles.runtime, destinationFiles.runtime) {
			return
		}
		file, err := h.captureWorkspaceHandoffLocalSource(ctx, workspaceHandoffFileDirectories{source: sourceFiles, destination: destinationFiles}, input.Source.FileID)
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		sides.source.FileID, sides.source.SnapshotID = input.Source.FileID, input.Source.SnapshotID
		sides.source.RelativePath, sides.source.SourceDirectory = file.RelativePath, &file.Directory
		sides.destination.RelativePath = input.Destination.RelativePath
		if input.PrepareFolderMove && !workspaceFolderMoveReady(w, sourceFiles.runtime, destinationFiles.runtime, actor, file.Directory && input.Source.SnapshotID == "") {
			return
		}
		sides.source.PrepareFolderMove = input.PrepareFolderMove
		admission := workspaceHandoffAdmission{key: key, hash: requestHash, sides: sides}
		if move && (!file.Directory || input.PrepareFolderMove) &&
			runtimeHasCapability(sourceFiles.runtime.Metadata, protocol.DaemonCapabilityWorkspaceLocalAtomicMoveV1) {
			admission.localMove = &workspaceHandoffFileDirectories{source: sourceFiles, destination: destinationFiles}
		}
		h.startWorkspaceLocalHandoff(w, r, admission)
		return
	}
	if source.Endpoint.RuntimeID == destination.Endpoint.RuntimeID {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_same_host", "cross-runtime copy requires two daemon hosts")
		return
	}
	source.FileID, source.SnapshotID = input.Source.FileID, input.Source.SnapshotID
	sourceFiles.expectedFileID = source.FileID
	sourceFiles, directory, err := h.captureWorkspaceHandoffSource(ctx, sourceFiles)
	if err != nil {
		writeWorkspaceFileCoordinationError(w, err)
		return
	}
	if !protocol.ValidWorkspaceOperationPath(sourceFiles.binding.RelativePath) {
		writeWorkspaceFileCoordinationError(w, errWorkspaceFileUnavailable)
		return
	}
	sourceCapability := protocol.DaemonCapabilityWorkspaceTransferDownloadV1
	destinationCapability := protocol.DaemonCapabilityWorkspaceTransferReceiveV1
	if directory {
		if source.SnapshotID != "" {
			writeError(w, http.StatusBadRequest, "workspace folder copy does not accept a file snapshot")
			return
		}
		source.SourceDirectory = &directory
		sourceCapability, destinationCapability = protocol.DaemonCapabilityWorkspaceFolderHandoffV1, protocol.DaemonCapabilityWorkspaceFolderHandoffV1
	}
	if !workspaceHandoffRuntimeReady(w, sourceFiles.runtime, sourceCapability) ||
		!workspaceHandoffRuntimeReady(w, destinationFiles.runtime, destinationCapability) {
		return
	}
	if input.PrepareFolderMove && !workspaceFolderMoveReady(w, sourceFiles.runtime, destinationFiles.runtime, actor, directory) {
		return
	}
	source.PrepareFolderMove = input.PrepareFolderMove
	source.RelativePath, destination.RelativePath = sourceFiles.binding.RelativePath, input.Destination.RelativePath
	plan, ok := h.runtimeMirrorPlan(w, r, sourceFiles.runtime)
	if !ok {
		return
	}
	ice := plan.Protocol()
	if ice.ICETransportPolicy == mirror.NetworkTransportPolicyRelay && !ice.TURNConfigured {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_relay_unavailable", "configured relay is unavailable")
		return
	}
	sides = workspaceHandoffSides{source: source, destination: destination}
	row, admitted, err := h.admitWorkspaceHandoff(ctx, workspaceHandoffAdmission{key: key, hash: requestHash, sides: sides})
	if !admitted {
		if move && row.RequestHash == legacyHash {
			requestHash = legacyHash
		}
		h.respondWorkspaceHandoffReplay(w, r, row, requestHash, err)
		return
	}
	setup, cancel := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffSetupTTL)
	defer cancel()
	checkAccess := func(ctx context.Context, admitted db.WorkspaceHandoff) bool {
		_, authorized := h.reauthorizeWorkspaceHandoff(&rpcResponseCapture{}, r.WithContext(ctx), admitted, false)
		return authorized
	}
	windowed := runtimeHasCapability(sourceFiles.runtime.Metadata, protocol.DaemonCapabilityWorkspaceHandoffWindowV1) &&
		runtimeHasCapability(destinationFiles.runtime.Metadata, protocol.DaemonCapabilityWorkspaceHandoffWindowV1)
	row, err = h.startWorkspaceHandoffPeers(setup, row, workspaceHandoffSetup{sides: sides, ice: ice, checkAccess: checkAccess, windowed: windowed})
	writeWorkspaceHandoffResponse(w, row, err)
}

func workspaceFolderMoveReady(w http.ResponseWriter, source, destination db.AgentRuntime, actor string, directory bool) bool {
	if !directory {
		writeError(w, http.StatusBadRequest, "a folder without a file snapshot is required")
		return false
	}
	if uuidToString(source.OwnerID) != actor {
		writeError(w, http.StatusForbidden, "only the source runtime owner can move its folder")
		return false
	}
	return workspaceHandoffRuntimeReady(w, source, protocol.DaemonCapabilityWorkspaceVerifiedFolderMoveV1) &&
		workspaceHandoffRuntimeReady(w, destination, protocol.DaemonCapabilityWorkspaceVerifiedFolderMoveV1)
}

func workspaceHandoffRuntimeReady(w http.ResponseWriter, runtime db.AgentRuntime, capability string) bool {
	if runtime.Status != "online" || strings.TrimSpace(runtime.DaemonID.String) == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_runtime_offline", "workspace handoff runtime is offline")
		return false
	}
	if !runtimeHasCapability(runtime.Metadata, capability) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_handoff_unsupported", "runtime does not support the requested workspace handoff")
		return false
	}
	return true
}

func workspaceHandoffRequestKey(w http.ResponseWriter, r *http.Request, rawID string) (db.GetWorkspaceHandoffParams, bool) {
	w.Header().Set("Cache-Control", "no-store")
	actor, ok := requireUserID(w, r)
	if !ok {
		return db.GetWorkspaceHandoffParams{}, false
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return db.GetWorkspaceHandoffParams{}, false
	}
	workspace := ctxWorkspaceID(r.Context())
	if workspace == "" {
		writeError(w, http.StatusBadRequest, "workspace required")
		return db.GetWorkspaceHandoffParams{}, false
	}
	key := db.GetWorkspaceHandoffParams{WorkspaceID: parseUUID(workspace), ActorID: parseUUID(actor)}
	if rawID != "" {
		key.ID, ok = parseUUIDOrBadRequest(w, rawID, "id")
	}
	return key, ok
}

func (h *Handler) GetWorkspaceHandoff(w http.ResponseWriter, r *http.Request) {
	h.respondWorkspaceHandoff(w, r, false)
}

func (h *Handler) CancelWorkspaceHandoff(w http.ResponseWriter, r *http.Request) {
	h.respondWorkspaceHandoff(w, r, true)
}

func (h *Handler) respondWorkspaceHandoff(w http.ResponseWriter, r *http.Request, cancel bool) {
	key, ok := workspaceHandoffRequestKey(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	row, err := h.Queries.GetWorkspaceHandoff(r.Context(), key)
	if err != nil {
		writeWorkspaceHandoffResponse(w, row, err)
		return
	}
	sides, ok := h.reauthorizeWorkspaceHandoff(w, r, row, !cancel)
	if !ok {
		return
	}
	ctx := r.Context()
	if cancel {
		ctx = context.WithoutCancel(ctx)
	}
	control, stop := context.WithTimeout(ctx, workspaceHandoffControlTTL)
	defer stop()
	if !cancel && row.State == workspaceHandoffCopied {
		row, err = h.recoverWorkspaceHandoffMove(control, row, sides)
		writeWorkspaceHandoffResponse(w, row, err)
		return
	}
	if sides.sameDaemon() {
		row, err = h.syncWorkspaceLocalHandoff(control, row)
		if err == nil && !cancel && row.State == workspaceHandoffUnknown && sides.sourceMoveProof && sides.source.AtomicMoveClaim != "" {
			row, err = h.recoverWorkspaceAtomicMove(control, row, sides)
		}
	} else {
		result := h.syncHandoffStatus(control, row, sides, cancel, h.syncWorkspaceHandoff)
		writeWorkspaceHandoffStatus(w, result.row, result.err, result.progress)
		return
	}
	writeWorkspaceHandoffResponse(w, row, err)
}
