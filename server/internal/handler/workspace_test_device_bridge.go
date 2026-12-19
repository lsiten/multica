package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/daemonws"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) executeNativeE2E(w http.ResponseWriter, r *http.Request, task db.AgentTaskQueue, lease db.WorkspaceTestDeviceLease, key string, scenario *protocol.E2EScenario) {
	release := true
	defer func() {
		if !release {
			return
		}
		h.releaseTestDeviceLease(r.Context(), lease)
	}()
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, uuidToString(task.RuntimeID))
	if !ok {
		return
	}
	if runtime.WorkspaceID != lease.WorkspaceID {
		writeError(w, http.StatusNotFound, "sandbox runtime not found in selected workspace")
		return
	}
	request := protocol.SandboxDeviceTestRequest{
		WorkspaceID: uuidToString(lease.WorkspaceID), DeviceID: uuidToString(lease.DeviceID),
		LeaseID: uuidToString(lease.LeaseID), BridgeToken: key,
		Capture: slices.Contains(lease.Operations, string(devicepolicy.Screenshot)),
	}
	timeout := 56 * time.Second
	if scenario != nil {
		request.ScenarioKinds = scenario.Kinds("launch")
		timeout = protocol.TestDeviceRunTimeout
	}
	release = h.dispatchE2E(w, r, e2eDispatch{
		Task: task, Runtime: runtime, Device: lease.DeviceID, Timeout: timeout,
		Command: protocol.EnvironmentCommand{Action: "sandbox_device_test", DeviceTest: &request},
	})
}

func (h *Handler) releaseTestDeviceLease(ctx context.Context, lease db.WorkspaceTestDeviceLease) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	released, err := h.Queries.ReleaseWorkspaceTestDeviceLease(ctx, db.ReleaseWorkspaceTestDeviceLeaseParams{
		WorkspaceID: lease.WorkspaceID, DeviceID: lease.DeviceID, LeaseID: lease.LeaseID, TaskID: lease.TaskID,
	})
	if err == nil && released > 0 && h.localReviewRelay != nil {
		h.localReviewRelay.notifyDeviceRelease(lease.WorkspaceID)
	}
}

func (h *Handler) operateReservedTestDevice(w http.ResponseWriter, r *http.Request, taskRuntimeID pgtype.UUID, lease db.WorkspaceTestDeviceLease, digest string) {
	if h.dispatchReservedTestDevice(w, r, lease.WorkspaceID, lease.DeviceID, lease.LeaseID, digest, taskRuntimeID) {
		h.releaseTestDeviceLease(r.Context(), lease)
	}
}

// BridgeTestDeviceAction consumes one reservation from the sandbox without
// forwarding the agent's workspace credential into the sandbox.
func (h *Handler) BridgeTestDeviceAction(w http.ResponseWriter, r *http.Request) {
	token, present := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !present || !protocol.ValidEnvironmentIdentity(token) {
		writeError(w, http.StatusUnauthorized, "test device reservation required")
		return
	}
	workspace, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "workspaceId"), "workspace_id")
	if !ok {
		return
	}
	deviceID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "deviceId"), "device_id")
	if !ok {
		return
	}
	leaseID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "leaseId"), "lease_id")
	if !ok {
		return
	}
	digest := sha256.Sum256([]byte(token))
	h.dispatchReservedTestDevice(w, r, workspace, deviceID, leaseID, hex.EncodeToString(digest[:]), pgtype.UUID{})
}

// An unanswered device call retains its reservation until expiry because the host may still be acting.
func (h *Handler) dispatchReservedTestDevice(w http.ResponseWriter, r *http.Request, workspace, deviceID, leaseID pgtype.UUID, digest string, taskRuntimeID pgtype.UUID) bool {
	mobile := taskRuntimeID.Valid
	ctx := r.Context()
	lease, err := h.Queries.ClaimWorkspaceTestDeviceBridge(ctx, db.ClaimWorkspaceTestDeviceBridgeParams{
		WorkspaceID: workspace, DeviceID: deviceID, LeaseID: leaseID, BridgeDigest: digest, SkipE2eDriverCheck: mobile,
		FreshAfter: pgtype.Timestamptz{Time: time.Now().Add(-testDeviceObservationWindow), Valid: true},
	})
	if err != nil {
		writeError(w, http.StatusForbidden, "test device reservation is unavailable")
		return true
	}
	device, err := h.Queries.GetWorkspaceTestDevice(ctx, db.GetWorkspaceTestDeviceParams{WorkspaceID: workspace, ID: deviceID})
	if err != nil || device.PolicyRevision != lease.PolicyRevision || !device.RegisteredAt.Valid {
		writeError(w, http.StatusForbidden, "test device authorization has changed")
		return true
	}
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{WorkspaceID: workspace, ID: device.RuntimeID})
	if err != nil || !runtime.DaemonID.Valid || runtime.Status != "online" {
		writeError(w, http.StatusConflict, "test device runtime is offline")
		return true
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{WorkspaceID: workspace, UserID: lease.MemberUserID})
	if err != nil || !h.canUseRuntimeForAgent(r, member, runtime) {
		writeError(w, http.StatusForbidden, "test device runtime permission was revoked")
		return true
	}
	var action protocol.TestDeviceAction
	if json.Unmarshal(lease.BridgeAction, &action) != nil || action.Validate() != nil || action.Mobile != mobile || action.Application != lease.Application ||
		!slices.Contains(lease.Operations, string(devicepolicy.Launch)) || !slices.Contains(lease.Operations, string(devicepolicy.ReadUI)) ||
		(action.Interacts() && !slices.Contains(lease.Operations, string(devicepolicy.Interact))) ||
		(action.Capture && !slices.Contains(lease.Operations, string(devicepolicy.Screenshot))) {
		writeError(w, http.StatusForbidden, "test action is outside the device authorization")
		return true
	}
	onProgress := func(update protocol.TestDeviceActionProgress) {
		if h.localReviewRelay != nil {
			h.localReviewRelay.recordNativeStep(lease, update.Step)
		}
	}
	if mobile && h.localReviewRelay != nil {
		mobileProgress, endPreview := h.localReviewRelay.beginMobilePreview(taskRuntimeID, lease)
		defer endPreview()
		onProgress = mobileProgress
	}
	result, err := h.DaemonHub.QueryTestDeviceAction(ctx, daemonws.TestDeviceRuntime{
		WorkspaceID: uuidToString(workspace), RuntimeID: uuidToString(runtime.ID), DaemonID: runtime.DaemonID.String,
	}, action, onProgress)
	if err != nil {
		writeError(w, http.StatusBadGateway, "test host did not respond")
		return false
	}
	if result.Error != "" {
		writeError(w, http.StatusConflict, result.Error)
		return true
	}
	if action.Mobile {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, struct {
			Status   string                       `json:"status"`
			DeviceID string                       `json:"device_id"`
			Controls []protocol.TestDeviceControl `json:"controls"`
		}{"completed", uuidToString(deviceID), result.Controls})
		return true
	}
	if h.localReviewRelay != nil && action.Capture {
		h.localReviewRelay.recordNativePreview(lease, result.Screenshot)
	}
	writeJSON(w, http.StatusOK, struct {
		Found      bool                     `json:"found"`
		Screenshot []byte                   `json:"screenshot,omitempty"`
		Steps      []protocol.E2EStepResult `json:"steps,omitempty"`
	}{result.Found, result.Screenshot, result.Steps})
	return true
}
