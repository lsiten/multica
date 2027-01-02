package handler

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func isWindowMirrorOwnerRequest(r *http.Request, rt db.AgentRuntime) bool {
	return rt.OwnerID.Valid && !isTaskTokenRequest(r) && requestUserID(r) == uuidToString(rt.OwnerID)
}

// GetMirrorSources returns the current daemon's authorized, read-only display
// catalog. Window metadata is queried only when the runtime owner explicitly
// opts in with include_windows=1. The catalog grants no input capability.
func (h *Handler) GetMirrorSources(w http.ResponseWriter, r *http.Request) {
	rt, _, ok := h.requireRuntimeReadAccess(w, r, "mirror_sources", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if !rt.DaemonID.Valid || rt.Status != "online" {
		writeMirrorReason(w, http.StatusServiceUnavailable, "daemon_unavailable")
		return
	}
	includeWindows := r.URL.Query().Get("include_windows") == "1" && isWindowMirrorOwnerRequest(r, rt)
	result, err := h.DaemonHub.QueryMirrorSourcesWithWindows(
		r.Context(), uuidToString(rt.WorkspaceID), uuidToString(rt.ID), rt.DaemonID.String, includeWindows,
	)
	if err != nil {
		writeMirrorError(w, err)
		return
	}
	if result.Reason != "" {
		writeMirrorReason(w, http.StatusConflict, string(result.Reason))
		return
	}
	writeJSON(w, http.StatusOK, result)
}
