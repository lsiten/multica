package daemon

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"time"

	"github.com/multica-ai/multica/server/internal/sandboxtest"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errSandboxTestUnverified = errors.New("run the OpenSandbox browser self-check before starting tests")
	errSandboxTestOrigin     = errors.New("the OpenSandbox owner has not approved this Web test origin")
	errSandboxTestBusy       = errors.New("the sandbox runtime is already running a command or test")
)

func isSandboxExecutionCommand(action string) bool {
	switch action {
	case "sandbox_web_test", "sandbox_device_test", "sandbox_execute", "sandbox_check":
		return true
	default:
		return false
	}
}

type sandboxPreviewPublisherKey struct{}

func (d *Daemon) runSandboxReviewCommand(ctx context.Context, base string, command protocol.LocalReviewCommand) {
	if command.PreviewTaskID != "" && command.Environment.ProducesSandboxPreview() {
		ctx = context.WithValue(ctx, sandboxPreviewPublisherKey{}, sandboxtest.PreviewPublisher(func(frameCtx context.Context, frame protocol.E2EPreviewFrame) bool {
			frame.ClaimToken = command.ClaimToken
			var demand protocol.E2EPreviewDemand
			if err := d.client.postJSON(frameCtx, base+"/"+command.ID+"/preview", frame, &demand); err != nil {
				return false
			}
			return demand.Watching
		}))
	}
	result, report := d.runClaimedReview(ctx, command)
	if report {
		d.reportLocalReview(ctx, base+"/"+command.ID+"/result", command.ID, result)
	}
}

func (d *Daemon) runSandboxWebTest(ctx context.Context, test protocol.SandboxWebTestRequest) (sandboxtest.Result, error) {
	if !d.tryBeginSandboxCase() {
		return sandboxtest.Result{}, errSandboxTestBusy
	}
	defer d.finishSandboxCase()
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil {
		return sandboxtest.Result{}, errSandboxTestUnverified
	}
	if settings.Disabled || settings.E2EDisabled {
		return sandboxtest.Result{}, errSandboxTestDisabled
	}
	if d.sandboxTestCheckedAt(settings) == nil {
		return sandboxtest.Result{}, errSandboxTestUnverified
	}
	origin, err := sandboxtest.WebOrigin(test.TargetURL)
	if err != nil || !slices.Contains(settings.WebOrigins, origin) {
		return sandboxtest.Result{}, errSandboxTestOrigin
	}
	client, err := settings.client()
	if err != nil {
		return sandboxtest.Result{}, err
	}
	budget := 22 * time.Second
	if test.Scenario != nil {
		budget = protocol.WebScenarioRuntimeBudget
	}
	runCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	publish, _ := ctx.Value(sandboxPreviewPublisherKey{}).(sandboxtest.PreviewPublisher)
	return client.RunWeb(runCtx, sandboxtest.WebTest{TargetURL: test.TargetURL, ExpectedText: test.ExpectedText, Scenario: test.Scenario, Preview: publish})
}

func (d *Daemon) runSandboxDeviceTest(ctx context.Context, test protocol.SandboxDeviceTestRequest) (sandboxtest.Result, error) {
	if !d.tryBeginSandboxCase() {
		return sandboxtest.Result{}, errSandboxTestBusy
	}
	defer d.finishSandboxCase()
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil {
		return sandboxtest.Result{}, errSandboxTestUnverified
	}
	if settings.Disabled || settings.E2EDisabled {
		return sandboxtest.Result{}, errSandboxTestDisabled
	}
	if d.sandboxTestCheckedAt(settings) == nil {
		return sandboxtest.Result{}, errSandboxTestUnverified
	}
	client, err := settings.client()
	if err != nil {
		return sandboxtest.Result{}, err
	}
	endpoint, err := url.JoinPath(d.cfg.ServerBaseURL, "/api/e2e/device-bridge", test.WorkspaceID, test.DeviceID, test.LeaseID)
	if err != nil {
		return sandboxtest.Result{}, err
	}
	budget := 45 * time.Second
	if len(test.ScenarioKinds) > 0 {
		budget = 62 * time.Second
	}
	runCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	return client.RunNative(runCtx, sandboxtest.NativeTest{BridgeURL: endpoint, BridgeToken: test.BridgeToken, Capture: test.Capture, ScenarioKinds: test.ScenarioKinds})
}

func (d *Daemon) tryBeginSandboxCase() bool {
	if !d.sandboxExecutionMu.TryRLock() {
		return false
	}
	if d.sandboxE2ECases.Add(1) <= protocol.MaxParallelE2ECases {
		return true
	}
	d.finishSandboxCase()
	return false
}

func (d *Daemon) finishSandboxCase() {
	d.sandboxE2ECases.Add(-1)
	d.sandboxExecutionMu.RUnlock()
}

func (d *Daemon) executeSandboxCommand(ctx context.Context, request protocol.SandboxExecutionRequest) (sandboxtest.Result, error) {
	if !d.sandboxExecutionMu.TryLock() {
		return sandboxtest.Result{}, errSandboxTestBusy
	}
	defer d.sandboxExecutionMu.Unlock()
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil {
		return sandboxtest.Result{}, errSandboxTestUnverified
	}
	if settings.Disabled {
		return sandboxtest.Result{}, errSandboxTestDisabled
	}
	client, err := settings.client()
	if err != nil {
		return sandboxtest.Result{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	if request.Desktop {
		publish, _ := ctx.Value(sandboxPreviewPublisherKey{}).(sandboxtest.PreviewPublisher)
		return client.ExecuteDesktop(ctx, request.Argv, publish)
	}
	return client.Execute(ctx, request.Argv)
}
