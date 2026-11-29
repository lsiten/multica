package daemonws

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type TestDeviceRuntime struct {
	WorkspaceID string
	RuntimeID   string
	DaemonID    string
}

func (h *Hub) QueryTestDeviceAction(ctx context.Context, scope TestDeviceRuntime, action protocol.TestDeviceAction, progress func(protocol.TestDeviceActionProgress)) (protocol.TestDeviceActionResult, error) {
	query := runtimeQuery{
		workspaceID: scope.WorkspaceID, runtimeID: scope.RuntimeID, daemonID: scope.DaemonID,
		event: protocol.EventTestDeviceActionQuery, resultEvent: protocol.EventTestDeviceActionResult, timeout: action.Timeout() + 5*time.Second,
		payload: func(envelope protocol.RuntimeEnvelope) (json.RawMessage, error) {
			return json.Marshal(protocol.TestDeviceActionQuery{RuntimeEnvelope: envelope, Action: action})
		},
	}
	var steps []string
	switch {
	case action.Mobile:
		steps = action.MobileSteps()
	case action.Scenario != nil:
		steps = action.Scenario.Kinds("launch")
	}
	if len(steps) != 0 && progress != nil {
		query.progress = func(update protocol.TestDeviceActionProgress) {
			if !update.Step.MatchesSteps(steps) ||
				(len(update.Screenshot) != 0 && (!action.Mobile || !action.Capture || len(update.Screenshot) > protocol.MaxTestDeviceScreenshotBytes)) {
				return
			}
			progress(update)
		}
	}
	raw, err := h.queryRuntime(ctx, query)
	if err != nil {
		return protocol.TestDeviceActionResult{}, err
	}
	var result protocol.TestDeviceActionResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return protocol.TestDeviceActionResult{}, err
	}
	if len(result.Screenshot) > protocol.MaxTestDeviceScreenshotBytes || (!action.Capture && len(result.Screenshot) != 0) {
		return protocol.TestDeviceActionResult{}, errors.New("test host returned unauthorized screenshot evidence")
	}
	if len(result.Controls) > protocol.MaxTestDeviceControls || (!action.Mobile && len(result.Controls) != 0) {
		return protocol.TestDeviceActionResult{}, errors.New("test host returned unauthorized accessibility data")
	}
	for _, control := range result.Controls {
		if len(control.Label) == 0 || len(control.Label) > 512 || len(control.Kind) == 0 || len(control.Kind) > 64 {
			return protocol.TestDeviceActionResult{}, errors.New("invalid test device accessibility data")
		}
	}
	if action.Scenario != nil && result.Error == "" {
		if !protocol.ValidE2EStepResults(result.Steps, action.Scenario.Kinds("launch"), result.Found) {
			return protocol.TestDeviceActionResult{}, errors.New("the test host did not return valid scenario steps")
		}
		for i, step := range action.Scenario.Steps {
			result.Steps[i+1].Target = step.Target
		}
	}
	return result, nil
}
