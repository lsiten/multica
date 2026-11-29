package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/sandboxtest"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type webE2EOutcome struct {
	ID     pgtype.UUID        `json:"id"`
	Status string             `json:"status"`
	Report sandboxtest.Result `json:"result"`
	Error  string             `json:"error,omitempty"`
}

func (h *Handler) RunWebE2E(w http.ResponseWriter, r *http.Request) {
	actor, task, ok := h.loadE2ETask(w, r)
	if !ok {
		return
	}
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, actor.RuntimeID)
	if !ok {
		return
	}
	if uuidToString(runtime.WorkspaceID) != actor.WorkspaceID {
		writeError(w, http.StatusNotFound, "runtime not found in selected workspace")
		return
	}
	h.executeWebE2E(w, r, task, runtime)
}

func (h *Handler) loadE2ETask(w http.ResponseWriter, r *http.Request) (auth.TaskActor, db.AgentTaskQueue, bool) {
	actor, active := auth.TaskActorFromContext(r.Context())
	if !active || !actor.Bound || actor.WorkspaceID != ctxWorkspaceID(r.Context()) || actor.RuntimeID == "" {
		writeError(w, http.StatusForbidden, "an authenticated running agent task is required")
		return actor, db.AgentTaskQueue{}, false
	}
	taskID, ok := parseUUIDOrBadRequest(w, actor.TaskID, "task_id")
	if !ok {
		return actor, db.AgentTaskQueue{}, false
	}
	task, err := h.Queries.GetAgentTask(r.Context(), taskID)
	if err != nil || task.Status != "running" || uuidToString(task.AgentID) != actor.AgentID || uuidToString(task.RuntimeID) != actor.RuntimeID ||
		!task.DispatchedAt.Valid || !task.DispatchedAt.Time.Equal(actor.DispatchedAt) {
		writeError(w, http.StatusForbidden, "task execution is no longer active")
		return actor, db.AgentTaskQueue{}, false
	}
	return actor, task, true
}

func (h *Handler) executeWebE2E(w http.ResponseWriter, r *http.Request, task db.AgentTaskQueue, runtime db.AgentRuntime) {
	var input protocol.SandboxWebTestRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, protocol.MaxE2EScenarioBytes))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || input.Validate() != nil {
		writeError(w, http.StatusBadRequest, "invalid Web E2E test")
		return
	}
	timeout := 40 * time.Second
	if input.Scenario != nil {
		timeout = protocol.WebScenarioRequestBudget
	}
	h.dispatchE2E(w, r, e2eDispatch{Task: task, Runtime: runtime, Command: protocol.EnvironmentCommand{Action: "sandbox_web_test", WebTest: &input}, Timeout: timeout})
}

type e2eDispatch struct {
	Task    db.AgentTaskQueue
	Runtime db.AgentRuntime
	Device  pgtype.UUID
	Command protocol.EnvironmentCommand
	Timeout time.Duration
}

func (h *Handler) dispatchE2E(w http.ResponseWriter, r *http.Request, run e2eDispatch) bool {
	ctx, cancel := context.WithTimeout(r.Context(), run.Timeout)
	defer cancel()
	job, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: uuidToString(run.Runtime.WorkspaceID), RuntimeID: uuidToString(run.Runtime.ID), ActorID: uuidToString(run.Runtime.OwnerID),
		Action: "environment", Environment: &run.Command, PreviewTaskID: uuidToString(run.Task.ID),
	})
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "sandbox runtime relay is busy")
		return true
	}
	result, err := h.localReviewRelay.wait(ctx, job)
	reconciled := err == nil
	outcome := webE2EOutcome{ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}}
	switch {
	case err != nil:
		outcome.Status, outcome.Error = "error", "sandbox runtime did not finish the test"
	case result.Error != "":
		outcome.Status, outcome.Error = "error", result.Error
	case json.Unmarshal(result.Page, &outcome.Report) != nil || outcome.Report.SandboxID == "" || !json.Valid(outcome.Report.Report):
		outcome.Status, outcome.Error = "error", "sandbox returned an invalid test report"
	default:
		outcome.Status = e2eReportStatus(outcome.Report)
		if outcome.Status == "error" {
			outcome.Error = "the test did not reach a conclusive assertion; review its report for details"
		}
	}
	payload, err := json.Marshal(outcome)
	if err != nil {
		writeError(w, http.StatusBadGateway, "invalid sandbox test outcome")
		return reconciled
	}
	saveCtx, saveCancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer saveCancel()
	if err := h.Queries.InsertWorkspaceE2ERun(saveCtx, db.InsertWorkspaceE2ERunParams{
		ID: outcome.ID, WorkspaceID: run.Runtime.WorkspaceID, TaskID: run.Task.ID, AgentID: run.Task.AgentID,
		RuntimeID: run.Runtime.ID, DeviceID: run.Device, Status: outcome.Status, Result: payload,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to record test result")
		return reconciled
	}
	w.Header().Set("Cache-Control", "no-store")
	outcome.Report.Screenshot = nil
	writeJSON(w, http.StatusOK, outcome)
	return reconciled
}

func e2eReportStatus(result sandboxtest.Result) string {
	var report struct {
		Run struct {
			Status string `json:"status"`
		} `json:"run"`
	}
	if json.Unmarshal(result.Report, &report) == nil {
		switch report.Run.Status {
		case "passed":
			if result.ExitCode == 0 {
				return "passed"
			}
		case "failed":
			if result.ExitCode == 1 {
				return "failed"
			}
		}
	}
	return "error"
}
