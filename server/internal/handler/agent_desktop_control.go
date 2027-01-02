package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var errMirrorControlDaemonUnavailable = errors.New("mirror control daemon unavailable")

type mirrorControlStatusResponse struct {
	CanManage         bool   `json:"can_manage,omitempty"`
	RequestExpiresAt  string `json:"request_expires_at,omitempty"`
	OrderedMoves      bool   `json:"ordered_moves,omitempty"`
	OrderedScroll     bool   `json:"ordered_scroll,omitempty"`
	State             string `json:"state"`
	ControlID         string `json:"control_id,omitempty"`
	RequestID         string `json:"request_id,omitempty"`
	ControllerID      string `json:"controller_id,omitempty"`
	RequesterID       string `json:"requester_id,omitempty"`
	LeaseExpiresAt    string `json:"lease_expires_at,omitempty"`
	LeaseMaxExpiresAt string `json:"lease_max_expires_at,omitempty"`
}

// Mobile controls are bound to the live video viewer, including when the
// viewer was opened directly from a runtime. Task viewers also need task access.
func (h *Handler) viewerControlAllowed(r *http.Request, rt db.AgentRuntime, member db.Member, source *protocol.MirrorSource) bool {
	sessionID := chi.URLParam(r, "sessionId")
	if sessionID == "" {
		return true
	}
	record, err := h.MirrorGrants.Lookup(sessionID, requestUserID(r), uuidToString(rt.ID), time.Now())
	credential, ok := middleware.ViewerCredentialFromContext(r.Context())
	return err == nil && ok && record.Active && !record.Legacy && record.DaemonID == rt.DaemonID.String &&
		record.Grant.Source.Kind != protocol.MirrorSourceWindow &&
		record.Grant.WorkspaceID == uuidToString(rt.WorkspaceID) &&
		credential.Hash == record.CredentialHash && credential.UserID == record.Grant.UserID &&
		(source == nil || record.Grant.Source == *source) &&
		(record.TaskID == "" || h.validateTaskMirrorAccess(r.Context(), member, rt, record) == nil)
}

func (h *Handler) RequestAgentDesktopControl(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_request", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if !h.viewerControlAllowed(r, rt, member, nil) {
		writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
		return
	}
	userID := requestUserID(r)
	now := time.Now()
	if h.canEditRuntime(r, member, rt) {
		existing := h.mirrorControls.status(uuidToString(rt.ID), userID, chi.URLParam(r, "sessionId"), true, now)
		if existing.State != "view_only" {
			writeJSON(w, http.StatusOK, mirrorControlResponse(existing))
			return
		}
		status, err := h.startAgentDesktopControl(r, rt, userID, now, nil)
		if err != nil {
			writeMirrorError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, status)
		return
	}
	status := h.mirrorControls.request(
		uuidToString(rt.ID),
		uuidToString(rt.WorkspaceID),
		userID,
		chi.URLParam(r, "sessionId"),
		now,
	)
	writeJSON(w, http.StatusOK, mirrorControlResponse(status))
}

func (h *Handler) GetAgentDesktopControl(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_status", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	status := h.mirrorControls.status(
		uuidToString(rt.ID),
		requestUserID(r),
		chi.URLParam(r, "sessionId"),
		h.canEditRuntime(r, member, rt),
		time.Now(),
	)
	if status.State == "ended" && status.Lease != nil {
		_, _ = h.DaemonHub.StopAgentDesktopControl(
			r.Context(),
			status.Lease.WorkspaceID,
			status.Lease.RuntimeID,
			status.Lease.DaemonID,
			status.Lease.ID,
		)
	}
	response := mirrorControlResponse(status)
	response.CanManage = h.canEditRuntime(r, member, rt)
	writeJSON(w, http.StatusOK, response)
}

func (h *Handler) ApproveAgentDesktopControl(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_approve", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if !h.canEditRuntime(r, member, rt) {
		writeError(w, http.StatusForbidden, "only runtime owners and workspace admins can approve control")
		return
	}
	request, ok := h.mirrorControls.pending(
		uuidToString(rt.ID),
		chi.URLParam(r, "requestId"),
		time.Now(),
	)
	if !ok {
		writeError(w, http.StatusNotFound, "control request not found")
		return
	}
	if request.SessionID != "" {
		record, err := h.MirrorGrants.Lookup(request.SessionID, request.UserID, request.RuntimeID, time.Now())
		if err != nil || !record.Active || record.Legacy || record.DaemonID != rt.DaemonID.String ||
			record.Grant.Source.Kind == protocol.MirrorSourceWindow ||
			record.Grant.WorkspaceID != uuidToString(rt.WorkspaceID) || h.validateViewerCredential(r.Context(), record) != nil {
			h.mirrorControls.deny(request.RuntimeID, request.ID, time.Now())
			writeMirrorReason(w, http.StatusConflict, "viewer_not_active")
			return
		}
	}
	status, err := h.startAgentDesktopControl(r, rt, request.UserID, time.Now(), request)
	if err != nil {
		writeMirrorError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (h *Handler) DenyAgentDesktopControl(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_deny", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if !h.canEditRuntime(r, member, rt) {
		writeError(w, http.StatusForbidden, "only runtime owners and workspace admins can deny control")
		return
	}
	if !h.mirrorControls.deny(uuidToString(rt.ID), chi.URLParam(r, "requestId"), time.Now()) {
		writeError(w, http.StatusNotFound, "control request not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) SendAgentDesktopControlInput(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_input", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	var body struct {
		protocol.AgentDesktopControlInput
		MoveOrder *struct {
			ControlID   string    `json:"control_id"`
			Stream      uuid.UUID `json:"stream"`
			Sequence    uint64    `json:"sequence"`
			ScrollBatch uint64    `json:"scroll_batch,omitempty"`
		} `json:"move_order,omitempty"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 80*1024)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid control input")
		return
	}
	input := body.AgentDesktopControlInput
	order := body.MoveOrder
	controlID := r.Header.Get("X-Mirror-Control-ID")
	sessionID := chi.URLParam(r, "sessionId")
	if order != nil {
		move := input.Action == protocol.AgentDesktopControlMove && order.ScrollBatch == 0
		scroll := input.Action == protocol.AgentDesktopControlScroll && order.ScrollBatch > 0 && order.ScrollBatch <= order.Sequence
		if (!move && !scroll) || order.Sequence == 0 || order.Stream == uuid.Nil || order.ControlID == "" ||
			((sessionID != "" || controlID != "") && controlID != order.ControlID) {
			writeError(w, http.StatusBadRequest, "invalid move order")
			return
		}
		controlID = order.ControlID
	}
	if err := input.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, "invalid control input")
		return
	}
	if input.Upload != nil && chi.URLParam(r, "sessionId") == "" {
		record, err := h.MirrorGrants.Lookup(r.Header.Get("X-Mirror-Viewer"), requestUserID(r), uuidToString(rt.ID), time.Now())
		credential, valid := middleware.ViewerCredentialFromContext(r.Context())
		if err != nil || !record.Active || record.TaskID != "" || record.Grant.Source != input.Source || record.Grant.Source.Kind == protocol.MirrorSourceWindow || record.DaemonID != rt.DaemonID.String || !valid || credential.Hash != record.CredentialHash || credential.UserID != record.Grant.UserID {
			writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
			return
		}
	}
	if !h.viewerControlAllowed(r, rt, member, &input.Source) {
		writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
		return
	}
	lease, ok := h.mirrorControls.touch(uuidToString(rt.ID), requestUserID(r), sessionID, controlID, time.Now())
	if !ok {
		writeMirrorReason(w, http.StatusConflict, "control_not_active")
		return
	}
	if order != nil {
		fresh, full := lease.moves.record(order.Stream, order.Sequence)
		if full {
			writeMirrorReason(w, http.StatusTooManyRequests, "control_unavailable")
			return
		}
		if !fresh || !lease.moves.lockCurrent(order.Stream, order.Sequence) {
			writeJSON(w, http.StatusOK, map[string]any{"clipboard": nil})
			return
		}
		defer lease.moves.dispatch.Unlock()
		if r.Context().Err() != nil {
			return
		}
		if !h.viewerControlAllowed(r, rt, member, &input.Source) {
			writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
			return
		}
		if _, active := h.mirrorControls.touch(lease.RuntimeID, lease.UserID, sessionID, lease.ID, time.Now()); !active {
			writeMirrorReason(w, http.StatusConflict, "control_not_active")
			return
		}
		if order.ScrollBatch != 0 && !lease.moves.scrollDelta(order.Stream, order.ScrollBatch, &input) {
			writeError(w, http.StatusBadRequest, "invalid scroll batch")
			return
		}
	}
	if input.Action == protocol.AgentDesktopControlScroll && input.DX == 0 && input.DY == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"clipboard": nil})
		return
	}
	result, err := h.DaemonHub.SendAgentDesktopControlInput(
		r.Context(),
		lease.WorkspaceID,
		lease.RuntimeID,
		lease.DaemonID,
		lease.ID,
		input,
	)
	if err != nil || result.State != "ok" {
		writeMirrorReason(w, http.StatusServiceUnavailable, "control_unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"clipboard": result.Clipboard, "text_target": result.TextTarget})
}

func (h *Handler) StopAgentDesktopControl(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, "agent_desktop_control_stop", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	sessionID := chi.URLParam(r, "sessionId")
	expected := r.URL.Query().Get("expected_control_id")
	requestID := r.URL.Query().Get("expected_request_id")
	runtimeID, userID := uuidToString(rt.ID), requestUserID(r)
	if expected == "" && requestID == "" {
		// Old clients cannot identify the lease they saw. A stale viewer
		// close must not stop the current lease or withdraw a new request.
		if current := h.mirrorControls.status(runtimeID, userID, sessionID, false, time.Now()); current.State == "controlling" || current.State == "waiting_for_approval" {
			writeError(w, http.StatusConflict, "control identity required")
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if expected != "" && requestID != "" {
		writeError(w, http.StatusBadRequest, "specify either a control lease or a pending request")
		return
	}
	if !h.viewerControlAllowed(r, rt, member, nil) {
		writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
		return
	}
	if requestID != "" {
		if !h.mirrorControls.withdraw(runtimeID, userID, sessionID, requestID) {
			writeError(w, http.StatusConflict, "the control request has changed")
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var lease *mirrorControlLease
	if sessionID == "" && h.canEditRuntime(r, member, rt) {
		lease = h.mirrorControls.takeBack(runtimeID, expected, time.Now())
	} else {
		lease = h.mirrorControls.release(runtimeID, userID, sessionID, expected, time.Now())
	}
	if lease == nil {
		writeError(w, http.StatusConflict, "the control session has changed")
		return
	}
	result, err := h.DaemonHub.StopAgentDesktopControl(
		r.Context(),
		lease.WorkspaceID,
		lease.RuntimeID,
		lease.DaemonID,
		lease.ID,
	)

	if err != nil || result.State != "ended" {
		writeMirrorReason(w, http.StatusServiceUnavailable, "control_stop_unconfirmed")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) startAgentDesktopControl(
	r *http.Request,
	rt db.AgentRuntime,
	userID string,
	now time.Time,
	request *mirrorControlRequest,
) (mirrorControlStatusResponse, error) {
	if !rt.DaemonID.Valid || rt.Status != "online" {
		return mirrorControlStatusResponse{}, errMirrorControlDaemonUnavailable
	}
	controlID := "mc-" + uuid.NewString()
	result, err := h.DaemonHub.StartAgentDesktopControl(
		r.Context(),
		uuidToString(rt.WorkspaceID),
		uuidToString(rt.ID),
		rt.DaemonID.String,
		controlID,
		"multica mirror control "+strings.TrimSpace(userID),
	)
	if err != nil {
		return mirrorControlStatusResponse{}, err
	}
	if result.State != "started" {
		return mirrorControlStatusResponse{}, errors.New("agent-desktop control failed to start")
	}
	var lease *mirrorControlLease
	var activated bool
	if request != nil {
		lease, activated = h.mirrorControls.activate(request, rt.DaemonID.String, controlID, now)
	} else {
		lease, activated = h.mirrorControls.activateDirect(
			uuidToString(rt.WorkspaceID),
			uuidToString(rt.ID),
			rt.DaemonID.String,
			userID,
			controlID,
			chi.URLParam(r, "sessionId"),
			now,
		)
	}
	if !activated {
		_, _ = h.DaemonHub.StopAgentDesktopControl(
			r.Context(),
			uuidToString(rt.WorkspaceID),
			uuidToString(rt.ID),
			rt.DaemonID.String,
			controlID,
		)
		return mirrorControlStatusResponse{}, errors.New("another controller is active")
	}
	return mirrorControlResponse(mirrorControlStatus{State: "controlling", Lease: lease}), nil
}

func mirrorControlResponse(status mirrorControlStatus) mirrorControlStatusResponse {
	response := mirrorControlStatusResponse{State: status.State}
	if status.Lease != nil {
		response.OrderedMoves = status.State == "controlling"
		response.OrderedScroll = response.OrderedMoves
		response.ControlID = status.Lease.ID
		response.ControllerID = status.Lease.UserID
		response.LeaseExpiresAt = status.Lease.LastActive.Add(mirrorControlIdleTimeout).UTC().Format(time.RFC3339)
		response.LeaseMaxExpiresAt = status.Lease.StartedAt.Add(mirrorControlMaxLease).UTC().Format(time.RFC3339)
	}
	if status.Request != nil {
		response.RequestExpiresAt = status.Request.CreatedAt.Add(mirrorControlRequestTTL).UTC().Format(time.RFC3339Nano)
		response.RequestID = status.Request.ID
		response.RequesterID = status.Request.UserID
	}
	return response
}
