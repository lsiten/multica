package appium

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d Driver) checkScenario(ctx context.Context, session string, request Request, launch time.Duration) (Outcome, error) {
	kinds := request.Scenario.Kinds("launch")
	outcome := Outcome{Steps: make([]protocol.E2EStepResult, len(kinds))}
	for i, kind := range kinds {
		outcome.Steps[i] = protocol.E2EStepResult{Kind: kind, Status: "skipped"}
	}
	outcome.Steps[0].Status = "passed"
	outcome.Steps[0].DurationMS = int(launch.Milliseconds())
	lastAssertion := ""
	for i, step := range request.Scenario.Steps {
		if request.Progress != nil {
			request.Progress(protocol.E2EActiveStep{Index: i + 2, Total: len(kinds), Kind: step.Kind})
		}
		start := time.Now()
		passed, matched, err := d.runScenarioStep(ctx, session, request, step)
		outcome.Steps[i+1].DurationMS = int(time.Since(start).Milliseconds())
		if !passed || err != nil {
			outcome.Steps[i+1].Status = "failed"
			return outcome, err
		}
		outcome.Steps[i+1].Status = "passed"
		if step.Kind == "assert_text" {
			lastAssertion = matched
		} else {
			lastAssertion = ""
		}
	}
	outcome.Found = true
	if request.Capture && lastAssertion != "" {
		var err error
		outcome.Screenshot, err = d.captureElement(ctx, session, request, lastAssertion)
		return outcome, err
	}
	return outcome, nil
}

func (d Driver) runScenarioStep(ctx context.Context, session string, request Request, step protocol.E2EStep) (bool, string, error) {
	stepCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		matches, err := d.find(stepCtx, session, request, step.Target, step.Kind == "click")
		if err != nil {
			if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
				return false, "", nil
			}
			return false, "", err
		}
		if len(matches) > 0 {
			switch step.Kind {
			case "assert_text":
				return true, matches[0], nil
			case "click":
				if len(matches) != 1 {
					return false, "", nil
				}
				if err := d.checkForeground(stepCtx, session, request); err != nil {
					return false, "", err
				}
				err := d.request(stepCtx, http.MethodPost, elementPath(session, matches[0])+"/click", map[string]string{}, nil)
				return err == nil, "", err
			default:
				return false, "", errors.New("unsupported native scenario step")
			}
		}
		select {
		case <-stepCtx.Done():
			return false, "", ctx.Err()
		case <-ticker.C:
		}
	}
}
