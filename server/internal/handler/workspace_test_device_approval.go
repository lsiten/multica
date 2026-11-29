package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) testDeviceApproval(w http.ResponseWriter, r *http.Request, admission testDeviceAdmission, device db.ListWorkspaceTestDevicesRow) (pgtype.UUID, bool) {
	request := admission.request
	input := testDeviceApprovalInput(request, device)
	var previous struct {
		HumanResponse *struct {
			RequestID string `json:"request_id"`
			Revision  int64  `json:"revision"`
		} `json:"human_response"`
	}
	ctx := r.Context()
	if json.Unmarshal(admission.task.Context, &previous) == nil && previous.HumanResponse != nil {
		if id, err := util.ParseUUID(previous.HumanResponse.RequestID); err == nil {
			row, err := h.Queries.GetHumanRequest(ctx, db.GetHumanRequestParams{WorkspaceID: admission.workspace, ID: id})
			if err == nil && row.ResponseTaskID == admission.task.ID && row.AgentID == admission.task.AgentID && row.Revision == previous.HumanResponse.Revision && row.RequestKey == input.Key {
				var presented service.HumanRequestInput
				var answer service.HumanRequestAnswer
				if row.Status == "answered" && row.ExpiresAt.Time.After(time.Now()) && json.Unmarshal(row.Payload, &presented) == nil &&
					presented.Details == input.Details && presented.Title == input.Title && presented.Kind == input.Kind && presented.ActionLabel == input.ActionLabel &&
					presented.Impact == input.Impact && presented.Next == input.Next && presented.ResponseMode == input.ResponseMode &&
					json.Unmarshal(row.Response, &answer) == nil && answer.Decision == "approve" && answer.Revision == row.Revision {
					return row.ID, false
				}
				writeError(w, http.StatusForbidden, "test device authorization was declined or has expired")
				return pgtype.UUID{}, true
			}
		}
	}
	row, err := h.TaskService.CreateHumanRequest(ctx, admission.task, admission.workspace, input)
	if err != nil {
		humanRequestError(w, err)
		return pgtype.UUID{}, true
	}
	writeJSON(w, http.StatusAccepted, struct {
		Status    string      `json:"status"`
		RequestID pgtype.UUID `json:"request_id"`
		DeviceID  pgtype.UUID `json:"device_id"`
	}{"confirmation_required", row.ID, device.ID})
	return pgtype.UUID{}, true
}

func testDeviceApprovalInput(test deviceLeaseRequest, device db.ListWorkspaceTestDevicesRow) service.HumanRequestInput {
	name := device.DisplayName
	if name == "" {
		name = device.Name
	}
	var description strings.Builder
	fmt.Fprintf(&description, "Device: %s\nApplication: %s", name, test.Application)
	if test.Mobile {
		description.WriteString("\nRead visible accessibility control labels.")
		if test.TapText != "" {
			fmt.Fprintf(&description, "\nControl to tap: %s", test.TapText)
		}
	} else if test.Scenario == nil {
		fmt.Fprintf(&description, "\nExpected visible text: %s", test.ExpectedText)
		if test.TapText != "" {
			fmt.Fprintf(&description, "\nControl to tap: %s", test.TapText)
		}
	} else {
		for i, step := range test.Scenario.Steps {
			action := "Check visible text"
			if step.Kind == "click" {
				action = "Tap control"
			}
			fmt.Fprintf(&description, "\n%d. %s: %s", i+1, action, step.Target)
		}
	}
	if test.Capture && test.Mobile {
		description.WriteString("\nShare cropped frames of the authorized app in the task preview.")
	} else if test.Capture {
		description.WriteString("\nCapture a screenshot of the matched control.")
	}
	details := description.String()
	digest := sha256.Sum256([]byte(fmt.Sprintf("%s\n%d\n%s", uuidToString(device.ID), device.PolicyRevision, details)))
	if test.Mobile {
		impact := "The task opens the app and reads its visible accessibility labels."
		if test.TapText != "" {
			impact = "The task opens the app, taps the named control once, and reads the resulting screen."
		}
		return service.HumanRequestInput{
			Key: "e2e-device-" + hex.EncodeToString(digest[:]), Kind: "confirmation", Title: "Allow this task to use a mobile device",
			ActionLabel: "Allow mobile operation", Next: "Perform the specified operation in the app.",
			Impact:  impact,
			Details: details, ResponseMode: "card_only", ExpiresInSeconds: 900,
		}
	}
	return service.HumanRequestInput{
		Key: "e2e-device-" + hex.EncodeToString(digest[:]), Kind: "confirmation", Title: "Allow this test to use a device",
		ActionLabel: "Allow this test", Next: "Continue the test on the selected device.",
		Impact:  "The test opens the specified application and reads its visible controls. When a control is listed, it also taps that control.",
		Details: details, ResponseMode: "card_only", ExpiresInSeconds: 900,
	}
}

func (h *Handler) admitTestDeviceLease(ctx context.Context, params db.AcquireWorkspaceTestDeviceLeaseParams, approval pgtype.UUID) (db.WorkspaceTestDeviceLease, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return db.WorkspaceTestDeviceLease{}, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	// Take the lock before the lease statement so its snapshot sees any alias reservation that just committed.
	if err := q.LockWorkspaceTestDeviceAliases(ctx, db.LockWorkspaceTestDeviceAliasesParams{
		WorkspaceID: params.WorkspaceID, DeviceID: params.DeviceID,
	}); err != nil {
		return db.WorkspaceTestDeviceLease{}, err
	}
	lease, err := q.AcquireWorkspaceTestDeviceLease(ctx, params)
	if err != nil {
		return lease, err
	}
	if approval.Valid {
		rows, err := q.ConsumeWorkspaceTestDeviceApproval(ctx, db.ConsumeWorkspaceTestDeviceApprovalParams{WorkspaceID: params.WorkspaceID, RequestID: approval})
		if err != nil {
			return lease, err
		}
		if rows != 1 {
			return lease, pgx.ErrNoRows
		}
	}
	return lease, tx.Commit(ctx)
}
