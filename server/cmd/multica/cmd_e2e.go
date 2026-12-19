package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/spf13/cobra"
)

func init() {
	rootCmd.AddCommand(newSandboxCommand())
	command := &cobra.Command{GroupID: groupRuntime, Use: "e2e", Short: "Run end-to-end tests in OpenSandbox"}
	command.AddCommand(&cobra.Command{
		Use: "web <url> <expected-text>", Short: "Assert visible text on an approved Web target", Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runWebE2ECommand(cmd, protocol.SandboxWebTestRequest{TargetURL: args[0], ExpectedText: args[1]})
		},
	})
	command.AddCommand(&cobra.Command{
		Use: "web-scenario <file.json>", Short: "Run a versioned Web test scenario on an approved origin", Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var input protocol.SandboxWebTestRequest
			if err := readE2EScenarioFile(args[0], &input); err != nil {
				return err
			}
			if input.Scenario == nil {
				return errors.New("invalid Web scenario file")
			}
			return runWebE2ECommand(cmd, input)
		},
	})
	var deviceID, tapText string
	var capture bool
	device := &cobra.Command{
		Use: "device <platform> <application-id> <expected-text>", Short: "Assert a control in an authorized native app", Args: cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runDeviceE2ECommand(cmd, nativeE2EInput{
				Platform: args[0], Application: args[1], ExpectedText: args[2], DeviceID: deviceID, TapText: tapText, Capture: capture,
			})
		},
	}
	device.Flags().StringVar(&deviceID, "device", "", "Use this registered test device UUID")
	device.Flags().StringVar(&tapText, "tap-text", "", "Tap one visible control before asserting the result")
	device.Flags().BoolVar(&capture, "screenshot", false, "Save a screenshot of the matched control when permitted")
	command.AddCommand(device)
	command.AddCommand(newE2ESuiteCommand())
	command.AddCommand(&cobra.Command{
		Use: "device-scenario <file.json>", Short: "Run a versioned scenario on an authorized test device", Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var input nativeE2EInput
			if err := readE2EScenarioFile(args[0], &input); err != nil {
				return err
			}
			if input.Scenario == nil {
				return errors.New("invalid native scenario file")
			}
			return runDeviceE2ECommand(cmd, input)
		},
	})
	command.AddCommand(&cobra.Command{
		Use: "reports <task-id> [report-id]", Short: "List a task's test reports or retrieve one report with its evidence", Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := newAPIClient(cmd)
			if err != nil {
				return err
			}
			var reports json.RawMessage
			path := "/api/e2e/tasks/" + url.PathEscape(args[0]) + "/reports"
			if len(args) == 2 {
				path += "/" + url.PathEscape(args[1])
			}
			if err := client.GetJSON(cmd.Context(), path, &reports); err != nil {
				return err
			}
			return cli.PrintJSON(cmd.OutOrStdout(), reports)
		},
	})
	rootCmd.AddCommand(command)
}

type nativeE2EInput struct {
	Platform     string                `json:"platform"`
	Application  string                `json:"application"`
	ExpectedText string                `json:"expected_text,omitempty"`
	DeviceID     string                `json:"device_id,omitempty"`
	TapText      string                `json:"tap_text,omitempty"`
	Capture      bool                  `json:"capture,omitempty"`
	Scenario     *protocol.E2EScenario `json:"scenario,omitempty"`
}

func runDeviceE2ECommand(cmd *cobra.Command, input nativeE2EInput) error {
	test := protocol.TestDeviceAction{ExpectedText: input.ExpectedText, TapText: input.TapText, Scenario: input.Scenario}
	if err := test.ValidateTest(); err != nil {
		return err
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	if client.TaskID == "" {
		return errors.New("an active Multica agent task is required")
	}
	client.HTTPClient.Timeout = protocol.TestDeviceClientTimeout
	var result json.RawMessage
	if err := client.PostDeviceOperation(cmd.Context(), "/api/e2e/device", input, &result); err != nil {
		return err
	}
	return cli.PrintJSON(cmd.OutOrStdout(), result)
}

func readE2EScenarioFile(path string, input any) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, protocol.MaxE2EScenarioBytes+1))
	if err != nil {
		return err
	}
	if len(data) > protocol.MaxE2EScenarioBytes {
		return errors.New("E2E scenario file exceeds its supported size")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(input); err != nil {
		return err
	}
	if decoder.Decode(new(json.RawMessage)) != io.EOF {
		return errors.New("E2E scenario file must contain exactly one JSON object")
	}
	return nil
}

func runWebE2ECommand(cmd *cobra.Command, input protocol.SandboxWebTestRequest) error {
	if err := input.Validate(); err != nil {
		return err
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	if client.TaskID == "" {
		return errors.New("an active Multica agent task is required")
	}
	client.HTTPClient.Timeout = 48 * time.Second
	if input.Scenario != nil {
		client.HTTPClient.Timeout = protocol.WebScenarioClientBudget
	}
	var result json.RawMessage
	if err := client.PostJSON(cmd.Context(), "/api/e2e/web", input, &result); err != nil {
		return err
	}
	return cli.PrintJSON(cmd.OutOrStdout(), result)
}

func newSandboxCommand() *cobra.Command {
	command := &cobra.Command{GroupID: groupRuntime, Use: "sandbox", Short: "Run isolated commands from an active Multica task"}
	var desktop bool
	run := &cobra.Command{
		Use: "run -- <command> [args...]", Args: cobra.MinimumNArgs(1), Short: "Execute a command in a disposable OpenSandbox sandbox",
		RunE: func(cmd *cobra.Command, args []string) error {
			client, err := newAPIClient(cmd)
			if err != nil {
				return err
			}
			if client.TaskID == "" {
				return errors.New("an active Multica agent task is required")
			}
			client.HTTPClient.Timeout = 48 * time.Second
			var result json.RawMessage
			if err := client.PostJSON(cmd.Context(), "/api/sandbox/run", protocol.SandboxExecutionRequest{Argv: args, Desktop: desktop}, &result); err != nil {
				return err
			}
			return cli.PrintJSON(cmd.OutOrStdout(), result)
		},
	}
	run.Flags().BoolVar(&desktop, "desktop", false, "Run with a private Linux display and enable task previews")
	command.AddCommand(run)
	return command
}
