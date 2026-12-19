package handler

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type deviceLeaseRequest struct {
	DeviceID     string                `json:"device_id,omitempty"`
	Platform     string                `json:"platform"`
	Application  string                `json:"application"`
	ExpectedText string                `json:"expected_text,omitempty"`
	TapText      string                `json:"tap_text,omitempty"`
	Capture      bool                  `json:"capture,omitempty"`
	Mobile       bool                  `json:"-"`
	Scenario     *protocol.E2EScenario `json:"scenario,omitempty"`
}

func (r deviceLeaseRequest) valid() bool {
	knownPlatforms := []string{"android", "ios", "windows", "macos"}
	return slices.Contains(knownPlatforms, r.Platform) && !strings.HasPrefix(r.Application, "-") && devicepolicy.ValidApplicationForPlatform(r.Platform, r.Application) &&
		r.action().ValidateTest() == nil
}

func (r deviceLeaseRequest) action() protocol.TestDeviceAction {
	return protocol.TestDeviceAction{
		Platform: r.Platform, Application: r.Application, ExpectedText: r.ExpectedText,
		TapText: r.TapText, Capture: r.Capture, Scenario: r.Scenario, Mobile: r.Mobile,
	}
}

func (h *Handler) RunDeviceE2E(w http.ResponseWriter, r *http.Request) {
	h.runTestDeviceRequest(w, r, false)
}

func (h *Handler) OperateTestDevice(w http.ResponseWriter, r *http.Request) {
	h.runTestDeviceRequest(w, r, true)
}

func (h *Handler) runTestDeviceRequest(w http.ResponseWriter, r *http.Request, mobile bool) {
	actor, task, ok := h.loadE2ETask(w, r)
	if !ok {
		return
	}
	member, ok := h.requireWorkspaceMember(w, r, actor.WorkspaceID, "workspace not found")
	if !ok {
		return
	}
	input := deviceLeaseRequest{Mobile: mobile}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || !input.valid() {
		writeError(w, http.StatusBadRequest, "invalid test device selection")
		return
	}
	var selected pgtype.UUID
	if input.DeviceID != "" {
		selected, ok = parseUUIDOrBadRequest(w, input.DeviceID, "device_id")
		if !ok {
			return
		}
	}
	h.acquireTestDevice(w, r, testDeviceAdmission{
		workspace: parseUUID(actor.WorkspaceID), member: member, task: task, selection: selected, request: input,
	})
}

type testDeviceAdmission struct {
	workspace pgtype.UUID
	member    db.Member
	task      db.AgentTaskQueue
	selection pgtype.UUID
	request   deviceLeaseRequest
}

func (h *Handler) acquireTestDevice(w http.ResponseWriter, r *http.Request, admission testDeviceAdmission) {
	subscription := h.localReviewRelay.subscribeDeviceRelease(admission.workspace)
	defer subscription.close()
	signal := subscription.signal()
	if !h.tryAcquireTestDevice(w, r, admission) {
		return
	}
	defer h.localReviewRelay.beginTestDeviceWait(uuidToString(admission.task.ID))()

	wait := protocol.TestDeviceWaitTimeout
	continueWait := r.Header.Get(protocol.TestDeviceWaitHeader) == "continue"
	if continueWait {
		wait = protocol.TestDeviceWaitWindow
	}
	deadline := time.NewTimer(wait)
	defer deadline.Stop()
	retry := time.NewTicker(2 * time.Second)
	defer retry.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-deadline.C:
			if continueWait {
				writeJSON(w, http.StatusAccepted, map[string]string{"status": protocol.TestDevicePending})
			} else {
				writeError(w, http.StatusConflict, "timed out waiting for an authorized test device to become available")
			}
			return
		case <-signal:
			signal = subscription.signal()
		case <-retry.C:
		}
		actor, task, ok := h.loadE2ETask(w, r)
		if !ok {
			return
		}
		member, ok := h.requireWorkspaceMember(w, r, actor.WorkspaceID, "workspace not found")
		if !ok {
			return
		}
		admission.task, admission.member = task, member
		if !h.tryAcquireTestDevice(w, r, admission) {
			return
		}
	}
}

// tryAcquireTestDevice returns true when an eligible device could become available.
// Every terminal outcome, including an approval request, writes a response.
func (h *Handler) tryAcquireTestDevice(w http.ResponseWriter, r *http.Request, admission testDeviceAdmission) bool {
	ctx := r.Context()
	projects, err := projectaccess.TaskProjects(ctx, h.Queries, admission.task)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve test project")
		return false
	}
	principals := []devicepolicy.Principal{{Kind: "agent", ID: admission.task.AgentID.Bytes}, {Kind: "member", ID: admission.member.ID.Bytes}}
	for _, project := range projects {
		principals = append(principals, devicepolicy.Principal{Kind: "project", ID: project.Bytes})
	}
	rows, err := h.Queries.ListWorkspaceTestDevices(ctx, admission.workspace)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list test devices")
		return false
	}
	request := admission.request
	action := request.action()
	operations := []devicepolicy.Operation{devicepolicy.Launch, devicepolicy.ReadUI}
	if action.Interacts() {
		operations = append(operations, devicepolicy.Interact)
	}
	if request.Capture {
		operations = append(operations, devicepolicy.Screenshot)
	}
	slices.SortStableFunc(rows, func(a, b db.ListWorkspaceTestDevicesRow) int {
		if a.RuntimeID == admission.task.RuntimeID && b.RuntimeID != admission.task.RuntimeID {
			return -1
		}
		if b.RuntimeID == admission.task.RuntimeID && a.RuntimeID != admission.task.RuntimeID {
			return 1
		}
		return 0
	})
	now := time.Now()
	fresh := now.Add(-testDeviceObservationWindow)
	canWait := false
	for _, row := range rows {
		if (admission.selection.Valid && admission.selection != row.ID) || row.Platform != request.Platform || !row.RegisteredAt.Valid {
			continue
		}
		runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{ID: row.RuntimeID, WorkspaceID: admission.workspace})
		if err != nil || runtime.WorkspaceID != admission.workspace {
			continue
		}
		var policy devicepolicy.Policy
		if json.Unmarshal(row.Policy, &policy) != nil || policy.Validate() != nil {
			continue
		}
		authority := devicepolicy.Use{
			Principals: principals, Application: request.Application, Operations: operations,
			RuntimeAllowed: h.canUseRuntimeForAgent(r, admission.member, runtime), Automatic: !admission.selection.Valid,
		}
		authorization := policy.Authorize(authority)
		needsConfirmation := errors.Is(authorization, devicepolicy.ErrConfirmation)
		if authorization != nil && !needsConfirmation {
			continue
		}
		if row.LeasedTaskID.Valid || runtime.Status != "online" || (!row.DriverReady && !action.Mobile) ||
			row.LastObservedAt.Time.Before(fresh) || (row.Presence != "online" && row.Presence != "on_demand") {
			canWait = true
			continue
		}
		var approval pgtype.UUID
		if needsConfirmation {
			approved, handled := h.testDeviceApproval(w, r, admission, row)
			if handled {
				return false
			}
			approval = approved
			authority.Confirmed = approval.Valid
			authorization = policy.Authorize(authority)
		}
		if authorization != nil {
			continue
		}
		ops := make([]string, 0, len(operations))
		for _, operation := range operations {
			ops = append(ops, string(operation))
		}
		keyBytes := make([]byte, 32)
		if _, err := rand.Read(keyBytes); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to allocate a test connection")
			return false
		}
		key := hex.EncodeToString(keyBytes)
		digest := sha256.Sum256([]byte(key))
		action.Fingerprint, action.Backend = row.Fingerprint, protocol.TestDeviceBackend(row.Backend)
		encodedAction, err := json.Marshal(action)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to prepare a test action")
			return false
		}
		lease, err := h.admitTestDeviceLease(ctx, db.AcquireWorkspaceTestDeviceLeaseParams{
			WorkspaceID: admission.workspace, DeviceID: row.ID, TaskID: admission.task.ID, AgentID: admission.task.AgentID,
			LeaseID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, PolicyRevision: row.PolicyRevision,
			Application: request.Application, Operations: ops, MemberUserID: admission.member.UserID,
			BridgeDigest: hex.EncodeToString(digest[:]), BridgeAction: encodedAction, SkipE2eDriverCheck: action.Mobile,
			ExpiresAt: pgtype.Timestamptz{Time: now.Add(90 * time.Second), Valid: true}, FreshAfter: pgtype.Timestamptz{Time: fresh, Valid: true},
		}, approval)
		if errors.Is(err, pgx.ErrNoRows) {
			canWait = true
			continue
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reserve test device")
			return false
		}
		if request.Mobile {
			h.operateReservedTestDevice(w, r, admission.task.RuntimeID, lease, hex.EncodeToString(digest[:]))
		} else {
			h.executeNativeE2E(w, r, admission.task, lease, key, request.Scenario)
		}
		return false
	}
	if !canWait {
		writeError(w, http.StatusConflict, "no registered test device with the required authorization")
	}
	return canWait
}
