package sandboxtest

import (
	"context"
	"errors"
	"fmt"
	"strings"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
)

// Execute runs a command with no workspace mount, host credentials, or network grants.
func (c *Client) Execute(ctx context.Context, argv []string) (Result, error) {
	return c.execute(ctx, opensandbox.RunCommandRequest{Argv: argv}, nil)
}

func (c *Client) ExecuteDesktop(ctx context.Context, argv []string, preview PreviewPublisher) (Result, error) {
	command := opensandbox.RunCommandRequest{
		Argv: append([]string{"xvfb-run", "-a", "-s", "-screen 0 960x540x24 -nolisten tcp",
			"/bin/sh", runnerDirectory + "/desktop-preview.sh"}, argv...),
		Cwd: runnerDirectory,
	}
	if preview != nil {
		command.Envs = map[string]string{"MULTICA_E2E_PREVIEW": "1"}
	}
	return c.execute(ctx, command, preview)
}

func (c *Client) execute(ctx context.Context, command opensandbox.RunCommandRequest, preview PreviewPublisher) (result Result, err error) {
	sandbox, err := c.create(ctx, nil)
	if err != nil {
		return result, err
	}
	result.SandboxID = sandbox.ID()
	defer func() { err = errors.Join(err, cleanupSandbox(ctx, sandbox)) }()
	if preview != nil {
		defer startRunnerPreview(ctx, sandbox, preview, nil)()
	}
	var output strings.Builder
	command.Timeout = runTimeout.Milliseconds()
	execution, err := sandbox.RunCommandWithOpts(ctx, command,
		&opensandbox.ExecutionHandlers{OnStdout: logOutput(&output), OnStderr: logOutput(&output)})
	result.Output = output.String()
	if err != nil {
		return result, fmt.Errorf("execute command in sandbox: %w", err)
	}
	if execution.ExitCode == nil {
		return result, ErrNoExitStatus
	}
	result.ExitCode = *execution.ExitCode
	return result, nil
}

func logOutput(output *strings.Builder) func(opensandbox.OutputMessage) error {
	return func(message opensandbox.OutputMessage) error {
		if len(message.Text) >= outputLimit-output.Len() {
			return ErrOutputLimit
		}
		output.WriteString(message.Text)
		if !strings.HasSuffix(message.Text, "\n") {
			output.WriteByte('\n')
		}
		return nil
	}
}
