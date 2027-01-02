package handler

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) resolveMirrorSource(
	w http.ResponseWriter,
	r *http.Request,
	rt db.AgentRuntime,
	source protocol.MirrorSource,
	generation string,
) (protocol.MirrorSourceBinding, string, bool) {
	if source.Kind == protocol.MirrorSourceWindow {
		writeMirrorReason(w, http.StatusForbidden, "window_source_forbidden")
		return protocol.MirrorSourceBinding{}, "", false
	}
	catalog, err := h.DaemonHub.QueryMirrorSources(r.Context(), uuidToString(rt.WorkspaceID), uuidToString(rt.ID), rt.DaemonID.String)
	if err != nil {
		writeMirrorError(w, err)
		return protocol.MirrorSourceBinding{}, "", false
	}
	if catalog.Reason != "" {
		writeMirrorReason(w, http.StatusConflict, string(catalog.Reason))
		return protocol.MirrorSourceBinding{}, "", false
	}
	stale := false
	for _, descriptor := range catalog.Sources {
		binding := descriptor.MirrorSourceBinding
		if binding.Source != source {
			continue
		}
		if generation != "" && binding.Generation != generation {
			stale = true
			continue
		}
		return binding, catalog.DaemonGeneration, true
	}
	if stale {
		writeMirrorReason(w, http.StatusConflict, "stale_generation")
	} else {
		writeMirrorReason(w, http.StatusConflict, "source_unavailable")
	}
	return protocol.MirrorSourceBinding{}, "", false
}

func (h *Handler) configureMirrorGrant(w http.ResponseWriter, r *http.Request, rt db.AgentRuntime, req createMirrorSessionRequest, payload *protocol.MirrorOfferPayload) (string, bool) {
	managed := runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityMirrorViewerGrantV1)
	if !managed {
		if req.ProtocolVersion > 1 || req.Source != nil || req.Transport != "" || req.SourceGeneration != "" || req.TaskID != "" {
			writeMirrorReason(w, http.StatusNotImplemented, "upgrade_required")
			return "", false
		}
		return "", true
	}
	credential, ok := middleware.ViewerCredentialFromContext(r.Context())
	if !ok || credential.UserID != payload.UserID {
		writeMirrorReason(w, http.StatusForbidden, "viewer_credential_required")
		return "", false
	}
	if req.ProtocolVersion != 0 && req.ProtocolVersion != 1 && req.ProtocolVersion != 2 {
		writeMirrorReason(w, http.StatusBadRequest, "invalid_mirror_protocol")
		return "", false
	}
	if req.ProtocolVersion == 2 && (req.Transport != "video" || req.Source == nil || !runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityScreenMirrorVideoV2)) {
		writeMirrorReason(w, http.StatusBadRequest, "invalid_mirror_protocol")
		return "", false
	}
	if req.ProtocolVersion != 2 && (req.Source != nil || req.Transport != "" || req.SourceGeneration != "" || req.TaskID != "") {
		writeMirrorReason(w, http.StatusBadRequest, "invalid_mirror_protocol")
		return "", false
	}
	windowSource := req.Source != nil && req.Source.Kind == protocol.MirrorSourceWindow
	if windowSource {
		if req.TaskID != "" {
			writeMirrorReason(w, http.StatusForbidden, "window_task_forbidden")
			return "", false
		}
		if !isWindowMirrorOwnerRequest(r, rt) || credential.UserID != uuidToString(rt.OwnerID) {
			writeMirrorReason(w, http.StatusForbidden, "window_owner_required")
			return "", false
		}
		if req.Source.Validate() != nil {
			writeMirrorReason(w, http.StatusBadRequest, "invalid_mirror_protocol")
			return "", false
		}
	}
	catalog, err := h.DaemonHub.QueryMirrorSourcesWithWindows(
		r.Context(), payload.WorkspaceID, payload.RuntimeID, payload.DaemonID, windowSource,
	)
	if err != nil {
		writeMirrorError(w, err)
		return "", false
	}
	if catalog.Reason != "" {
		writeMirrorReason(w, http.StatusConflict, string(catalog.Reason))
		return "", false
	}
	var selected *protocol.MirrorSourceBinding
	staleGeneration := false
	for _, descriptor := range catalog.Sources {
		binding := descriptor.MirrorSourceBinding
		if windowSource {
			if binding.Primary || binding.Source.Kind != protocol.MirrorSourceWindow {
				continue
			}
		}
		if req.ProtocolVersion == 2 {
			if binding.Source == *req.Source && binding.Generation != req.SourceGeneration {
				staleGeneration = true
			}
			if binding.Source == *req.Source && binding.Generation == req.SourceGeneration {
				selected = &binding
				break
			}
		} else if binding.Primary {
			selected = &binding
			break
		}
	}
	if selected == nil {
		if staleGeneration {
			writeMirrorReason(w, http.StatusConflict, "stale_generation")
			return "", false
		}
		writeMirrorReason(w, http.StatusConflict, "source_unavailable")
		return "", false
	}
	now := time.Now()
	expiry := now.Add(30 * time.Second)
	if !credential.ExpiresAt.IsZero() && credential.ExpiresAt.Before(expiry) {
		expiry = credential.ExpiresAt
	}
	grant := protocol.MirrorViewerGrant{GrantID: uuid.NewString(), SessionID: payload.SessionID, WorkspaceID: payload.WorkspaceID, RuntimeID: payload.RuntimeID, UserID: payload.UserID, ViewerID: payload.ViewerID, NativeEpoch: selected.NativeEpoch, Source: selected.Source, SourceGeneration: selected.Generation, ExpiresAt: expiry}
	record := mirror.ViewerGrantRecord{Grant: grant, TaskID: req.TaskID, DaemonID: payload.DaemonID, DaemonGeneration: catalog.DaemonGeneration, CredentialHash: credential.Hash, CredentialKind: credential.Kind, CredentialExpiry: credential.ExpiresAt, Legacy: req.ProtocolVersion != 2}
	if err := h.refreshViewerCredential(r.Context(), &record); err != nil {
		writeMirrorReason(w, http.StatusForbidden, "viewer_revoked")
		return "", false
	}
	if !record.CredentialExpiry.IsZero() && record.CredentialExpiry.Before(grant.ExpiresAt) {
		grant.ExpiresAt = record.CredentialExpiry
	}
	record.Grant = grant
	if err := h.MirrorGrants.Add(record, time.Now()); err != nil {
		h.writeMirrorSessionError(w, err)
		return "", false
	}
	payload.ViewerGrant = &grant
	payload.DaemonGeneration = catalog.DaemonGeneration
	if req.ProtocolVersion == 2 {
		payload.ProtocolVersion = 2
		payload.Transport = "video"
		payload.Source = &selected.Source
		payload.SourceGeneration = selected.Generation
		payload.NativeEpoch = selected.NativeEpoch
	}
	return catalog.DaemonGeneration, true
}

// RenewMirrorSession rechecks the authenticated viewer and current runtime read gate.
func (h *Handler) RenewMirrorSession(w http.ResponseWriter, r *http.Request) {
	rt, _, ok := h.requireRuntimeReadAccess(w, r, "mirror_renew", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	record, err := h.MirrorGrants.Lookup(chi.URLParam(r, "sessionId"), requestUserID(r), uuidToString(rt.ID), time.Now())
	if err != nil {
		h.writeMirrorSessionError(w, err)
		return
	}
	credential, ok := middleware.ViewerCredentialFromContext(r.Context())
	if !ok || credential.Hash != record.CredentialHash || credential.UserID != record.Grant.UserID || !record.Active {
		writeMirrorReason(w, http.StatusForbidden, "viewer_not_active")
		return
	}
	renewed, err := h.renewViewerGrant(r.Context(), record)
	if err != nil {
		if viewerGrantCheckInterrupted(err) {
			writeMirrorError(w, err)
			return
		}
		h.revokeViewerGrant(record)
		if errors.Is(err, errMirrorControlReplaced) {
			writeMirrorReason(w, http.StatusConflict, "transport")
			return
		}
		writeMirrorReason(w, http.StatusForbidden, "viewer_revoked")
		return
	}
	writeJSON(w, http.StatusOK, renewed.Grant)
}

func (h *Handler) revokeViewerGrant(record mirror.ViewerGrantRecord) {
	if _, ok := h.MirrorGrants.RemoveIfCurrent(record); !ok {
		return
	}
	h.sendViewerRevoke(record)
}

func (h *Handler) sendViewerRevoke(record mirror.ViewerGrantRecord) {
	if record.Grant.SessionID != "" && h.mirrorControls != nil {
		grant := record.Grant
		h.mirrorControls.cancelRequest(grant.RuntimeID, grant.UserID, grant.SessionID)
		if lease := h.mirrorControls.end(grant.RuntimeID, grant.UserID, grant.SessionID); lease != nil {
			// Do not block the viewer sweep on an offline daemon. Only the revoked lease may be stopped.
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				_, _ = h.DaemonHub.StopAgentDesktopControl(ctx, lease.WorkspaceID, lease.RuntimeID, lease.DaemonID, lease.ID)
			}()
		}
	}
	h.DaemonHub.SendViewerRevoke(record.DaemonID, protocol.MirrorViewerRevokePayload{WorkspaceID: record.Grant.WorkspaceID, RuntimeID: record.Grant.RuntimeID, DaemonGeneration: record.DaemonGeneration, SessionID: record.Grant.SessionID, ViewerID: record.Grant.ViewerID, GrantID: record.Grant.GrantID})
}
