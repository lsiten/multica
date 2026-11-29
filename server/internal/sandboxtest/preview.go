package sandboxtest

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"time"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const activeStepPath = runnerDirectory + "/.e2e/multica-active-step.json"

type PreviewPublisher func(context.Context, protocol.E2EPreviewFrame) bool

func startRunnerPreview(ctx context.Context, sandbox *opensandbox.Sandbox, publish PreviewPublisher, scenario *protocol.E2EScenario) func() {
	previewCtx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		publishRunnerPreview(previewCtx, sandbox, publish, scenario)
	}()
	return func() { stop(); <-done }
}

func publishRunnerPreview(ctx context.Context, sandbox *opensandbox.Sandbox, publish PreviewPublisher, scenario *protocol.E2EScenario) {
	ticker := time.NewTicker(750 * time.Millisecond)
	defer ticker.Stop()
	var previous [sha256.Size]byte
	var previousStep int
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			frameCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			if publish(frameCtx, protocol.E2EPreviewFrame{}) {
				update := protocol.E2EPreviewFrame{}
				if scenario != nil {
					data, err := readRunnerFile(frameCtx, sandbox, activeStepPath)
					var step protocol.E2EActiveStep
					if err == nil && json.Unmarshal(data, &step) == nil && step.MatchesWebScenario(scenario) && step.Index > previousStep {
						update.Step = &step
					}
				}
				frame, err := readRunnerFile(frameCtx, sandbox, previewPath)
				digest := sha256.Sum256(frame)
				if err == nil && len(frame) > 0 && len(frame) <= protocol.MaxE2EPreviewFrameBytes && digest != previous {
					update.PNG = frame
				}
				if (update.Step != nil || len(update.PNG) > 0) && publish(frameCtx, update) {
					if update.Step != nil {
						previousStep = update.Step.Index
					}
					if len(update.PNG) > 0 {
						previous = digest
					}
				}
			}
			cancel()
		}
	}
}
