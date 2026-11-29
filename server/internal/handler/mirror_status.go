package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const mirrorStatusAnswerWait = 10 * time.Second

func (h *Handler) GetMirrorSession(w http.ResponseWriter, r *http.Request) {
	const source = "mirror_session_status"
	statusOnly := r.URL.Query().Get("status_only") == "1"
	if statusOnly {
		w.Header().Set("Cache-Control", "no-store")
	}
	runtimeID := chi.URLParam(r, "runtimeId")
	rt, _, ok := h.requireRuntimeReadAccess(w, r, source, runtimeID)
	if !ok {
		return
	}
	scope := mirror.ViewerSessionScope{
		SessionID: strings.TrimSpace(chi.URLParam(r, "sessionId")), WorkspaceID: uuidToString(rt.WorkspaceID),
		RuntimeID: uuidToString(rt.ID), UserID: requestUserID(r),
	}
	if statusOnly {
		h.getMirrorPlaybackStatus(w, r, scope)
		return
	}
	var maxWait time.Duration
	if r.URL.Query().Get("wait_for_answer") == "1" {
		maxWait = mirrorStatusAnswerWait
	}
	managed := runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityMirrorViewerGrantV1)
	metadata, waited, err := h.MirrorSessions.ViewerMetadata(r.Context(), scope, maxWait)
	if writeRequestCancellation(w, r, r.Context().Err()) {
		return
	}
	var icePlan mirror.ICEPlan
	if err == nil {
		icePlan, ok = h.runtimeMirrorPlan(w, r, rt)
		if !ok {
			return
		}
	}
	if waited {
		// Runtime visibility and membership may have changed while the GET was open.
		rt, _, ok = h.requireRuntimeReadAccess(w, r, source, runtimeID)
		if !ok {
			return
		}
		if uuidToString(rt.WorkspaceID) != scope.WorkspaceID {
			h.writeMirrorSessionError(w, mirror.ErrSessionNotFound)
			return
		}
		managed = managed || runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityMirrorViewerGrantV1)
	}
	if err != nil {
		h.writeMirrorSessionError(w, err)
		return
	}
	response := mirrorSessionResponse{SessionMetadata: metadata, ICEConfig: icePlan.Protocol()}
	var record mirror.ViewerGrantRecord
	var grantErr error
	if maxWait > 0 && managed && (metadata.State == mirror.SessionStateOffered || metadata.State == mirror.SessionStateAnswered) {
		record, grantErr = h.authorizedMirrorStatusGrant(r.Context(), scope)
		if writeQueryCancellation(w, r, grantErr) {
			return
		}
		if grantErr != nil {
			writeMirrorReason(w, http.StatusForbidden, "viewer_revoked")
			return
		}
	} else {
		record, grantErr = h.MirrorGrants.Lookup(metadata.ID, metadata.UserID, metadata.RuntimeID, time.Now())
	}
	if grantErr == nil {
		response.ViewerGrant = &record.Grant
	}
	if metadata.State == mirror.SessionStateAnswered {
		answer, answerErr := h.MirrorSessions.Answer(r.Context(), metadata.ID, mirror.SessionIdentity{
			WorkspaceID: metadata.WorkspaceID, RuntimeID: metadata.RuntimeID, UserID: metadata.UserID,
			DaemonID: metadata.DaemonID, ViewerID: metadata.ViewerID,
		})
		if answerErr != nil {
			h.writeMirrorSessionError(w, answerErr)
			return
		}
		response.Answer = &answer
	}
	writeJSON(w, http.StatusOK, response)
}

type mirrorPlaybackStatusResponse struct {
	ID            string                      `json:"id"`
	WorkspaceID   string                      `json:"workspace_id"`
	RuntimeID     string                      `json:"runtime_id"`
	UserID        string                      `json:"user_id"`
	ViewerID      string                      `json:"viewer_id"`
	State         mirror.SessionState         `json:"state"`
	FailureReason string                      `json:"failure_reason,omitempty"`
	ViewerGrant   *protocol.MirrorViewerGrant `json:"viewer_grant,omitempty"`
}

func (h *Handler) getMirrorPlaybackStatus(w http.ResponseWriter, r *http.Request, scope mirror.ViewerSessionScope) {
	ctx := r.Context()
	metadata, _, err := h.MirrorSessions.ViewerMetadata(ctx, scope, 0)
	if writeRequestCancellation(w, r, ctx.Err()) {
		return
	}
	signalingEnded := errors.Is(err, mirror.ErrSessionNotFound) || errors.Is(err, mirror.ErrSessionExpired)
	if err != nil && !signalingEnded {
		h.writeMirrorSessionError(w, err)
		return
	}
	response := mirrorPlaybackStatusResponse{
		ID: scope.SessionID, WorkspaceID: scope.WorkspaceID, RuntimeID: scope.RuntimeID,
		UserID: scope.UserID, ViewerID: metadata.ViewerID, State: metadata.State, FailureReason: metadata.FailureReason,
	}
	if signalingEnded || metadata.State == mirror.SessionStateOffered || metadata.State == mirror.SessionStateAnswered {
		record, grantErr := h.authorizedMirrorStatusGrant(ctx, scope)
		if writeQueryCancellation(w, r, grantErr) {
			return
		}
		if grantErr != nil || (signalingEnded && !record.Active) {
			writeMirrorReason(w, http.StatusForbidden, "viewer_revoked")
			return
		}
		response.ViewerGrant = &record.Grant
		// The playback lease outlives the one-time SDP exchange.
		if signalingEnded {
			response.ViewerID = record.Grant.ViewerID
			response.State = mirror.SessionStateAnswered
		}
	}
	writeJSON(w, http.StatusOK, response)
}

func (h *Handler) authorizedMirrorStatusGrant(ctx context.Context, scope mirror.ViewerSessionScope) (mirror.ViewerGrantRecord, error) {
	lookup := func() (mirror.ViewerGrantRecord, error) {
		record, err := h.MirrorGrants.Lookup(scope.SessionID, scope.UserID, scope.RuntimeID, time.Now())
		if err == nil && record.Grant.WorkspaceID != scope.WorkspaceID {
			return mirror.ViewerGrantRecord{}, mirror.ErrSessionIdentityMismatch
		}
		return record, err
	}
	record, err := lookup()
	if err != nil {
		return mirror.ViewerGrantRecord{}, err
	}
	if err := h.validateViewerCredential(ctx, record); err != nil {
		return mirror.ViewerGrantRecord{}, err
	}
	// The lease can be removed while the credential checks are in flight.
	return lookup()
}
