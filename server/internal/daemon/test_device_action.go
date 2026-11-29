package daemon

import (
	"context"
	"errors"
	"strings"

	"github.com/multica-ai/multica/server/internal/sandboxtest/appium"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errTestDeviceGone = errors.New("the selected test device is no longer available")
	errTestDeviceBusy = errors.New("the test host is already operating this device")
)

func (d *Daemon) handleTestDeviceActionQuery(ctx context.Context, query protocol.TestDeviceActionQuery,
	enqueue func([]byte) (*wsOutbound, error), generation mirrorConnectionGeneration) {
	if !d.mirrorEnvelopeCurrent(query.RuntimeEnvelope, generation) || query.Action.Validate() != nil ||
		!devicepolicy.ValidApplicationForPlatform(query.Action.Platform, query.Action.Application) {
		return
	}
	result := protocol.TestDeviceActionResult{RuntimeEnvelope: query.RuntimeEnvelope}
	ctx, cancel := context.WithTimeout(ctx, query.Action.Timeout())
	defer cancel()
	progress := func(update protocol.TestDeviceActionProgress) {
		update.RuntimeEnvelope = query.RuntimeEnvelope
		if err := d.sendVscreen(enqueue, generation, protocol.EventTestDeviceActionProgress, update); err != nil {
			d.logger.Debug("test device action progress dropped", "error", err)
		}
	}
	err := d.executeTestDeviceAction(ctx, query.Action, progress, &result)
	if err != nil {
		result.Error = err.Error()
	}
	if err := d.sendVscreen(enqueue, generation, protocol.EventTestDeviceActionResult, result); err != nil {
		d.logger.Debug("test device action result dropped", "error", err)
	}
}

func (d *Daemon) executeTestDeviceAction(ctx context.Context, action protocol.TestDeviceAction, progress func(protocol.TestDeviceActionProgress), result *protocol.TestDeviceActionResult) error {
	if _, busy := d.testDeviceActions.LoadOrStore(action.Fingerprint, struct{}{}); busy {
		return errTestDeviceBusy
	}
	defer d.testDeviceActions.Delete(action.Fingerprint)
	for _, device := range d.discoverTestDevices(ctx).Devices {
		if device.Fingerprint != action.Fingerprint || device.Backend != action.Backend || device.Platform != action.Platform ||
			(device.Presence != protocol.TestDeviceOnline && device.Presence != protocol.TestDeviceOnDemand) {
			continue
		}
		if action.Mobile {
			controls, err := d.inspectMobileDevice(ctx, device, action, progress)
			result.Controls = controls
			return err
		}
		if !device.DriverReady {
			return appium.ErrDriverUnavailable
		}
		request := appium.Request{Platform: action.Platform, NativeID: device.NativeID,
			Application: action.Application, ExpectedText: action.ExpectedText, TapText: action.TapText, Capture: action.Capture, Scenario: action.Scenario, Progress: func(step protocol.E2EActiveStep) { progress(protocol.TestDeviceActionProgress{Step: step}) },
		}
		if device.Backend == protocol.TestDeviceAndroid {
			activity, err := d.resolveAndroidTestActivity(ctx, device.NativeID, action.Application)
			if err != nil {
				return err
			}
			request.AndroidActivity = activity
		}
		outcome, err := d.deviceAppium(ctx, action.Platform).Check(ctx, request)
		result.Found, result.Screenshot, result.Steps = outcome.Found, outcome.Screenshot, outcome.Steps
		return err
	}
	return errTestDeviceGone
}

func (d *Daemon) resolveAndroidTestActivity(ctx context.Context, id, application string) (string, error) {
	adb := d.testDeviceADB()
	if adb == "" {
		return "", errTestDeviceGone
	}
	output, err := probeTestDevices(ctx, adb, "-s", id, "shell", "cmd", "package", "resolve-activity", "--brief", "--components", "--user", "current",
		"-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-p", application)
	if err == nil {
		for line := range strings.Lines(string(output)) {
			activity, ok := strings.CutPrefix(strings.TrimSpace(line), application+"/")
			if ok && devicepolicy.ValidApplicationForPlatform("android", activity) {
				return activity, nil
			}
		}
	}
	return "", errors.New("the authorized Android package has no available launcher activity")
}
