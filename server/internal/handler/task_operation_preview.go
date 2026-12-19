package handler

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type taskOperationPreview struct {
	ChatSessionID    string                        `json:"chat_session_id,omitempty"`
	AgentName        string                        `json:"agent_name,omitempty"`
	RuntimeName      string                        `json:"runtime_name,omitempty"`
	ID               string                        `json:"id"`
	Kind             string                        `json:"kind"`
	Source           *protocol.MirrorSourceBinding `json:"source,omitempty"`
	Frame            *protocol.E2EPreviewFrame     `json:"frame,omitempty"`
	Step             *protocol.E2EActiveStep       `json:"step,omitempty"`
	WaitingForDevice bool                          `json:"waiting_for_device,omitempty"`
	device           *testDevicePreviewPermission
}

type testDevicePreviewPermission struct {
	deviceID pgtype.UUID
	memberID pgtype.UUID
	revision int64
	expires  time.Time
}

func (h *Handler) GetTaskOperationPreview(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	workspace, taskID, ok := h.requireTaskE2EReportAccess(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	task, err := h.Queries.GetAgentTask(ctx, taskID)
	if err != nil || task.Status != "running" || !task.RuntimeID.Valid {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, uuidToString(task.RuntimeID))
	if !ok {
		return
	}
	if runtime.WorkspaceID != workspace || runtime.Status != "online" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if preview := h.localReviewRelay.sandboxPreview(workspace, runtime.ID, taskID, r.URL.Query().Get("frame") == "1"); preview != nil {
		if preview.Frame != nil && preview.device != nil && !h.canViewNativePreview(r, workspace, *preview.device) {
			preview.Frame = nil
		}
		writeJSON(w, http.StatusOK, preview)
		return
	}
	var binding protocol.MirrorChatTaskContext
	if json.Unmarshal(task.Context, &binding) == nil && binding.Validate() == nil &&
		binding.Source.Resource.RuntimeID == uuidToString(runtime.ID) && binding.Source.Resource.WorkspaceID == uuidToString(workspace) {
		preview := taskOperationPreview{ID: uuidToString(task.ID), Kind: "desktop", Source: &binding.Source, RuntimeName: runtime.Name}
		if task.ChatSessionID.Valid {
			if session, err := h.Queries.GetChatSession(ctx, task.ChatSessionID); err == nil && uuidToString(session.CreatorID) == requestUserID(r) && session.WorkspaceID == workspace && session.AgentID == task.AgentID {
				if agent, err := h.Queries.GetAgent(ctx, task.AgentID); err == nil && agent.RuntimeID == task.RuntimeID && !agent.ArchivedAt.Valid {
					preview.ChatSessionID = uuidToString(session.ID)
					preview.AgentName = agent.Name
				}
			}
		}
		writeJSON(w, http.StatusOK, preview)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (relay *localReviewRelay) sandboxPreview(workspace, runtime, task pgtype.UUID, viewFrame bool) *taskOperationPreview {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	var selected *localReviewExchange
	for _, exchange := range relay.pending {
		command := exchange.command
		if exchange.completed || command.Environment == nil || command.WorkspaceID != uuidToString(workspace) ||
			command.RuntimeID != uuidToString(runtime) || command.PreviewTaskID != uuidToString(task) {
			continue
		}
		if !command.Environment.ProducesSandboxPreview() && command.Environment.Action != "sandbox_device_test" {
			continue
		}
		if selected == nil || exchange.sequence > selected.sequence {
			selected = exchange
		}
	}
	if selected == nil {
		taskID := uuidToString(task)
		if relay.testDeviceWaits[taskID] > 0 {
			return &taskOperationPreview{ID: taskID, Kind: "device", WaitingForDevice: true}
		}
		if mobile := relay.mobilePreviews[mobilePreviewScope{workspace, runtime, task}]; mobile != nil {
			preview := *mobile
			if !viewFrame {
				preview.Frame = nil
			}
			return &preview
		}
		return nil
	}
	preview := &taskOperationPreview{ID: selected.command.ID, Kind: "web", Step: selected.previewStep}
	switch selected.command.Environment.Action {
	case "sandbox_device_test":
		preview.Kind = "device"
	case "sandbox_execute":
		preview.Kind = "sandbox_desktop"
	}
	if viewFrame {
		selected.previewUntil = time.Now().Add(5 * time.Second)
		preview.Frame, preview.device = selected.preview, selected.previewDevice
	}
	return preview
}

func (h *Handler) canViewNativePreview(r *http.Request, workspace pgtype.UUID, permission testDevicePreviewPermission) bool {
	if requestUserID(r) != uuidToString(permission.memberID) || !permission.expires.After(time.Now()) {
		return false
	}
	ctx := r.Context()
	device, err := h.Queries.GetWorkspaceTestDevice(ctx, db.GetWorkspaceTestDeviceParams{WorkspaceID: workspace, ID: permission.deviceID})
	if err != nil || device.PolicyRevision != permission.revision || !device.RegisteredAt.Valid ||
		(device.Presence != "online" && device.Presence != "on_demand") || device.LastObservedAt.Time.Before(time.Now().Add(-testDeviceObservationWindow)) {
		return false
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: workspace, UserID: permission.memberID})
	if err != nil {
		return false
	}
	rt, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{WorkspaceID: workspace, ID: device.RuntimeID})
	return err == nil && rt.Status == "online" && h.canUseRuntimeForAgent(r, member, rt)
}

func (relay *localReviewRelay) recordNativePreview(lease db.WorkspaceTestDeviceLease, screenshot []byte) {
	if len(screenshot) == 0 || len(screenshot) > protocol.MaxTestDeviceScreenshotBytes {
		return
	}
	relay.mu.Lock()
	defer relay.mu.Unlock()
	exchange := relay.findNativePreviewLocked(lease)
	if exchange == nil || !exchange.command.Environment.DeviceTest.Capture {
		return
	}
	exchange.preview = &protocol.E2EPreviewFrame{PNG: screenshot, CapturedAt: time.Now().UTC()}
	exchange.previewDevice = &testDevicePreviewPermission{deviceID: lease.DeviceID, memberID: lease.MemberUserID, revision: lease.PolicyRevision, expires: lease.ExpiresAt.Time}
}

func (relay *localReviewRelay) recordNativeStep(lease db.WorkspaceTestDeviceLease, step protocol.E2EActiveStep) {
	relay.mu.Lock()
	defer relay.mu.Unlock()
	exchange := relay.findNativePreviewLocked(lease)
	if exchange != nil && step.MatchesSteps(exchange.command.Environment.DeviceTest.ScenarioKinds) &&
		(exchange.previewStep == nil || step.Index > exchange.previewStep.Index) {
		exchange.previewStep = &step
	}
}

func (relay *localReviewRelay) findNativePreviewLocked(lease db.WorkspaceTestDeviceLease) *localReviewExchange {
	for _, exchange := range relay.pending {
		command := exchange.command
		if exchange.claimed && !exchange.completed && command.PreviewTaskID == uuidToString(lease.TaskID) &&
			command.WorkspaceID == uuidToString(lease.WorkspaceID) && command.Environment != nil && command.Environment.DeviceTest != nil &&
			command.Environment.DeviceTest.LeaseID == uuidToString(lease.LeaseID) {
			return exchange
		}
	}
	return nil
}

func (h *Handler) ReportSandboxPreviewFrame(w http.ResponseWriter, r *http.Request) {
	runtime, ok := h.localReviewRuntime(w, r)
	if !ok {
		return
	}
	var frame protocol.E2EPreviewFrame
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 750<<10))
	if decoder.Decode(&frame) != nil || frame.ClaimToken == "" || len(frame.PNG) > protocol.MaxE2EPreviewFrameBytes {
		writeError(w, http.StatusBadRequest, "invalid preview frame")
		return
	}
	if len(frame.PNG) > 0 {
		config, err := png.DecodeConfig(bytes.NewReader(frame.PNG))
		if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 2560 || config.Height > 1600 {
			writeError(w, http.StatusBadRequest, "invalid preview image")
			return
		}
	}
	relay := h.localReviewRelay
	relay.mu.Lock()
	exchange := relay.pending[chi.URLParam(r, "commandId")]
	accepted := exchange != nil && exchange.claimed && !exchange.completed && exchange.command.PreviewTaskID != "" &&
		exchange.command.WorkspaceID == uuidToString(runtime.WorkspaceID) && exchange.command.RuntimeID == uuidToString(runtime.ID) &&
		exchange.command.ClaimToken == frame.ClaimToken && exchange.command.Environment.ProducesSandboxPreview()
	watching := accepted && exchange.previewUntil.After(time.Now())
	if watching && frame.Step != nil && exchange.command.Environment.WebTest != nil &&
		frame.Step.MatchesWebScenario(exchange.command.Environment.WebTest.Scenario) &&
		(exchange.previewStep == nil || frame.Step.Index >= exchange.previewStep.Index) {
		exchange.previewStep = frame.Step
	}
	if watching && len(frame.PNG) > 0 {
		frame.ClaimToken = ""
		frame.CapturedAt = time.Now().UTC()
		frame.Step = nil
		exchange.preview = &frame
	}
	relay.mu.Unlock()
	if !accepted {
		writeError(w, http.StatusGone, "preview run expired or is not owned by runtime")
		return
	}
	writeJSON(w, http.StatusOK, protocol.E2EPreviewDemand{Watching: watching})
}
