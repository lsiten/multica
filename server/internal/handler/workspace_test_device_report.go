package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) ReportTestDeviceDiscovery(w http.ResponseWriter, r *http.Request) {
	runtime, ok := h.requireDaemonRuntimeAccess(w, r, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	decoder.DisallowUnknownFields()
	var discovery protocol.TestDeviceDiscovery
	if decoder.Decode(&discovery) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || discovery.Validate() != nil {
		writeError(w, http.StatusBadRequest, "invalid test device discovery")
		return
	}
	if err := h.recordTestDeviceDiscovery(r.Context(), runtime, discovery, time.Now()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record test device discovery")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
