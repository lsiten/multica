package sandboxtest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	ErrInvalidWebTest = errors.New("invalid Web E2E test")
	ErrOutputLimit    = errors.New("E2E command output exceeded its limit")
	ErrNoExitStatus   = errors.New("E2E command returned no exit status")
	ErrInvalidReport  = errors.New("E2E report is invalid")
)

const (
	runnerDirectory = "/opt/multica-e2e"
	reportPath      = runnerDirectory + "/.e2e/report.json"
	screenshotPath  = runnerDirectory + "/.e2e/multica-screenshot.png"
	previewPath     = runnerDirectory + "/.e2e/multica-preview.png"
	stepsPath       = runnerDirectory + "/.e2e/multica-steps.json"
	outputLimit     = 256 << 10
	reportLimit     = 2 << 20
)

type WebTest struct {
	TargetURL    string
	ExpectedText string
	Scenario     *protocol.E2EScenario
	Preview      PreviewPublisher
}

type Result struct {
	SandboxID  string                   `json:"sandbox_id"`
	ExitCode   int                      `json:"exit_code"`
	Output     string                   `json:"output"`
	Report     json.RawMessage          `json:"report,omitempty"`
	Screenshot []byte                   `json:"screenshot,omitempty"`
	Steps      []protocol.E2EStepResult `json:"steps,omitempty"`
}

// RunWeb checks a target whose origin has already been authorized by the caller.
func (c *Client) RunWeb(ctx context.Context, test WebTest) (result Result, err error) {
	target, err := url.Parse(test.TargetURL)
	if err != nil || target.User != nil || target.Hostname() == "" ||
		(target.Scheme != "http" && target.Scheme != "https") || strings.Contains(target.Hostname(), "*") ||
		(protocol.SandboxWebTestRequest{TargetURL: test.TargetURL, ExpectedText: test.ExpectedText, Scenario: test.Scenario}).Validate() != nil {
		return result, ErrInvalidWebTest
	}
	rule := opensandbox.NetworkRule{Action: "allow", Target: target.Hostname()}
	if ip := net.ParseIP(rule.Target); ip != nil {
		rule.Target = ip.String()
	}
	command := runnerCommand{capture: true, preview: test.Preview, scenario: test.Scenario, files: []string{"tests/page.e2e.ts"}, rules: []opensandbox.NetworkRule{rule}, env: map[string]string{
		"MULTICA_TEST_URL":  target.String(),
		"MULTICA_TEST_TEXT": test.ExpectedText,
	}}
	if test.Scenario != nil {
		encoded, err := json.Marshal(test.Scenario)
		if err != nil {
			return result, fmt.Errorf("encode Web scenario: %w", err)
		}
		command.env["MULTICA_WEB_SCENARIO"] = string(encoded)
	}
	return c.run(ctx, command)
}

func WebOrigin(value string) (string, error) {
	target, err := url.Parse(value)
	if err != nil || target.User != nil || target.Hostname() == "" || strings.Contains(target.Hostname(), "*") ||
		(target.Scheme != "http" && target.Scheme != "https") {
		return "", ErrInvalidWebTest
	}
	return target.Scheme + "://" + strings.ToLower(target.Host), nil
}

// Check runs the same test command against an in-sandbox fixture, with egress denied.
func (c *Client) Check(ctx context.Context) (Result, error) {
	return c.run(ctx, runnerCommand{files: []string{"tests/page.e2e.ts"}})
}

type runnerCommand struct {
	files       []string
	rules       []opensandbox.NetworkRule
	env         map[string]string
	capture     bool
	scenario    *protocol.E2EScenario
	nativeSteps []string
	preview     PreviewPublisher
}

func (c *Client) run(ctx context.Context, command runnerCommand) (result Result, err error) {
	ctx, cancel := context.WithTimeout(ctx, runTimeout+readyTimeout)
	defer cancel()
	sandbox, err := c.create(ctx, command.rules)
	if err != nil {
		return result, err
	}
	result.SandboxID = sandbox.ID()
	defer func() { err = errors.Join(err, cleanupSandbox(ctx, sandbox)) }()
	if command.preview != nil {
		if command.env == nil {
			command.env = make(map[string]string, 1)
		}
		command.env["MULTICA_E2E_PREVIEW"] = "1"
		defer startRunnerPreview(ctx, sandbox, command.preview, command.scenario)()
	}
	var output strings.Builder
	record := logOutput(&output)
	execution, err := sandbox.RunCommandWithOpts(ctx, opensandbox.RunCommandRequest{
		Argv:    append([]string{"./node_modules/.bin/e2e", "run", "--reporter", "list"}, command.files...),
		Cwd:     runnerDirectory,
		Timeout: runTimeout.Milliseconds(),
		Envs:    command.env,
	}, &opensandbox.ExecutionHandlers{OnStdout: record, OnStderr: record})
	result.Output = output.String()
	if err != nil {
		return result, fmt.Errorf("execute E2E in sandbox: %w", err)
	}
	if execution.ExitCode == nil {
		return result, ErrNoExitStatus
	}
	result.ExitCode = *execution.ExitCode
	result.Report, err = readRunnerFile(ctx, sandbox, reportPath)
	if err != nil {
		return result, fmt.Errorf("read E2E report: %w", err)
	}
	if !json.Valid(result.Report) {
		result.Report = nil
		return result, ErrInvalidReport
	}
	expectedSteps := command.nativeSteps
	if command.scenario != nil {
		expectedSteps = command.scenario.Kinds("open")
	}
	if len(expectedSteps) > 0 {
		result.Steps, err = readScenarioSteps(ctx, sandbox, expectedSteps, result.ExitCode)
		if err != nil {
			return result, err
		}
	}
	if command.scenario != nil {
		for i, step := range command.scenario.Steps {
			result.Steps[i+1].Target = step.Target
		}
	}
	if command.capture && result.ExitCode == 0 {
		result.Screenshot, err = readRunnerFile(ctx, sandbox, screenshotPath)
		if err != nil {
			return result, fmt.Errorf("retrieve E2E screenshot: %w", err)
		}
	}
	if command.scenario != nil && result.ExitCode != 0 {
		if screenshot, readErr := readRunnerFile(ctx, sandbox, screenshotPath); readErr == nil {
			result.Screenshot = screenshot
		}
	}
	return result, nil
}

func readScenarioSteps(ctx context.Context, sandbox *opensandbox.Sandbox, expected []string, exitCode int) ([]protocol.E2EStepResult, error) {
	data, err := readRunnerFile(ctx, sandbox, stepsPath)
	if err != nil {
		return nil, fmt.Errorf("read scenario results: %w", err)
	}
	var steps []protocol.E2EStepResult
	if json.Unmarshal(data, &steps) != nil || !protocol.ValidE2EStepResults(steps, expected, exitCode == 0) {
		return nil, ErrInvalidReport
	}
	return steps, nil
}

func readRunnerFile(ctx context.Context, sandbox *opensandbox.Sandbox, path string) ([]byte, error) {
	file, err := sandbox.DownloadFile(ctx, path, "")
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(file, reportLimit+1))
	err = errors.Join(err, file.Close())
	if len(data) > reportLimit {
		return nil, errors.Join(err, ErrOutputLimit)
	}
	return data, err
}
