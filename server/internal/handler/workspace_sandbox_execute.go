package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/sandboxtest"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) ExecuteTaskSandbox(w http.ResponseWriter, r *http.Request) {
	actor, _, ok := h.loadE2ETask(w, r)
	if !ok {
		return
	}
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, actor.RuntimeID)
	if !ok {
		return
	}
	if uuidToString(runtime.WorkspaceID) != actor.WorkspaceID {
		writeError(w, http.StatusNotFound, "sandbox runtime not found")
		return
	}
	var input protocol.SandboxExecutionRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || input.Validate() != nil {
		writeError(w, http.StatusBadRequest, "invalid sandbox command")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 40*time.Second)
	defer cancel()
	job, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: actor.WorkspaceID, RuntimeID: actor.RuntimeID, ActorID: uuidToString(runtime.OwnerID),
		PreviewTaskID: actor.TaskID,
		Action:        "environment", Environment: &protocol.EnvironmentCommand{Action: "sandbox_execute", Execution: &input},
	})
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "sandbox runtime relay is busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, job)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "sandbox command timed out")
		return
	}
	if result.Error != "" {
		writeError(w, http.StatusConflict, result.Error)
		return
	}
	var execution sandboxtest.Result
	if err := json.Unmarshal(result.Page, &execution); err != nil || execution.SandboxID == "" {
		writeError(w, http.StatusBadGateway, "sandbox returned an invalid command result")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, execution)
}
