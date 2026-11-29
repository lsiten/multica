package handler

import (
	"bytes"
	"image/png"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type mobilePreviewScope struct {
	workspace, runtime, task pgtype.UUID
}

func (relay *localReviewRelay) beginMobilePreview(runtime pgtype.UUID, lease db.WorkspaceTestDeviceLease) (func(protocol.TestDeviceActionProgress), func()) {
	scope := mobilePreviewScope{lease.WorkspaceID, runtime, lease.TaskID}
	preview := &taskOperationPreview{ID: uuidToString(lease.LeaseID), Kind: "device"}
	canCapture := slices.Contains(lease.Operations, string(devicepolicy.Screenshot))
	relay.mu.Lock()
	if relay.mobilePreviews == nil {
		relay.mobilePreviews = make(map[mobilePreviewScope]*taskOperationPreview)
	}
	relay.mobilePreviews[scope] = preview
	relay.mu.Unlock()
	record := func(update protocol.TestDeviceActionProgress) {
		relay.mu.Lock()
		defer relay.mu.Unlock()
		if relay.mobilePreviews[scope] != preview || (preview.Step != nil && preview.Step.Index > update.Step.Index) {
			return
		}
		preview.Step = &update.Step
		if canCapture && len(update.Screenshot) > 0 && len(update.Screenshot) <= protocol.MaxTestDeviceScreenshotBytes {
			config, err := png.DecodeConfig(bytes.NewReader(update.Screenshot))
			if err == nil && config.Width <= 1600 && config.Height <= 1600 {
				preview.Frame = &protocol.E2EPreviewFrame{PNG: update.Screenshot, CapturedAt: time.Now().UTC()}
				preview.device = &testDevicePreviewPermission{deviceID: lease.DeviceID, memberID: lease.MemberUserID, revision: lease.PolicyRevision, expires: lease.ExpiresAt.Time}
			}
		}
	}
	end := func() {
		// Allow one final preview poll to see the result of a short operation.
		time.AfterFunc(5*time.Second, func() {
			relay.mu.Lock()
			defer relay.mu.Unlock()
			if relay.mobilePreviews[scope] == preview {
				delete(relay.mobilePreviews, scope)
			}
		})
	}
	return record, end
}
