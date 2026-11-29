package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"sync"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/spf13/cobra"
)

var e2eCaseID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

type e2eSuiteInput struct {
	Version int            `json:"version"`
	Cases   []e2eSuiteCase `json:"cases"`
}

type e2eSuiteCase struct {
	ID     string                          `json:"id"`
	Web    *protocol.SandboxWebTestRequest `json:"web,omitempty"`
	Device *nativeE2EInput                 `json:"device,omitempty"`
}

type e2eSuiteResult struct {
	ID       string          `json:"id"`
	Status   string          `json:"status"`
	Response json.RawMessage `json:"response,omitempty"`
	Error    string          `json:"error,omitempty"`
}

func newE2ESuiteCommand() *cobra.Command {
	var selected []string
	var parallel int
	command := &cobra.Command{
		Use:   "suite <file.json>",
		Short: "Run versioned Web and device scenarios",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var suite e2eSuiteInput
			if err := readE2EScenarioFile(args[0], &suite); err != nil {
				return err
			}
			cases, err := suite.selectCases(selected)
			if err != nil {
				return err
			}
			if parallel < 1 || parallel > protocol.MaxParallelE2ECases {
				return fmt.Errorf("parallel must be between 1 and %d", protocol.MaxParallelE2ECases)
			}
			return runE2ESuite(cmd, cases, parallel)
		},
	}
	command.Flags().StringSliceVar(&selected, "case", nil, "Run only the named case IDs in suite order")
	command.Flags().IntVar(&parallel, "parallel", 1, "Run up to two independent cases at a time")
	return command
}

func (s e2eSuiteInput) selectCases(selected []string) ([]e2eSuiteCase, error) {
	if s.Version != 1 || len(s.Cases) < 1 || len(s.Cases) > 16 {
		return nil, errors.New("E2E suite version 1 requires one to sixteen cases")
	}
	seen := make(map[string]bool, len(s.Cases))
	cases := make([]e2eSuiteCase, 0, len(s.Cases))
	for _, test := range s.Cases {
		if !e2eCaseID.MatchString(test.ID) || seen[test.ID] {
			return nil, errors.New("each E2E suite case needs a unique ID containing letters, digits, dots, underscores or dashes")
		}
		seen[test.ID] = true
		if err := test.validate(); err != nil {
			return nil, fmt.Errorf("E2E case %q: %w", test.ID, err)
		}
		if len(selected) == 0 || slices.Contains(selected, test.ID) {
			cases = append(cases, test)
		}
	}
	for _, id := range selected {
		if !seen[id] {
			return nil, fmt.Errorf("unknown E2E case %q", id)
		}
	}
	return cases, nil
}

func (c e2eSuiteCase) validate() error {
	switch {
	case c.Web != nil && c.Device == nil:
		if c.Web.Scenario == nil {
			return errors.New("a Web scenario is required")
		}
		return c.Web.Validate()
	case c.Device != nil && c.Web == nil:
		if c.Device.Scenario == nil {
			return errors.New("a native scenario is required")
		}
		if !slices.Contains([]string{"android", "ios", "windows", "macos"}, c.Device.Platform) ||
			!devicepolicy.ValidApplicationForPlatform(c.Device.Platform, c.Device.Application) {
			return errors.New("a supported native platform and application are required")
		}
		test := protocol.TestDeviceAction{ExpectedText: c.Device.ExpectedText, TapText: c.Device.TapText, Scenario: c.Device.Scenario}
		return test.ValidateTest()
	default:
		return errors.New("provide one Web or native scenario")
	}
}

func runE2ESuite(cmd *cobra.Command, cases []e2eSuiteCase, parallel int) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	if client.TaskID == "" {
		return errors.New("an active Multica agent task is required")
	}
	results := make([]e2eSuiteResult, 0, len(cases))
	status := "passed"
	for index := 0; index < len(cases); index += parallel {
		if err := cmd.Context().Err(); err != nil {
			status = "cancelled"
			results = appendSkippedCases(results, cases[index:])
			break
		}
		next := min(index+parallel, len(cases))
		batch := runE2ESuiteBatch(cmd.Context(), client, cases[index:next])
		results = append(results, batch...)
		if cmd.Context().Err() != nil {
			results = appendSkippedCases(results, cases[next:])
			status = "cancelled"
			break
		}
		confirmation := false
		for _, result := range batch {
			switch result.Status {
			case "confirmation_required":
				confirmation = true
			case "error":
				status = "error"
			case "failed":
				if status == "passed" {
					status = "failed"
				}
			}
		}
		if confirmation {
			status = "confirmation_required"
			results = appendSkippedCases(results, cases[next:])
			break
		}
	}
	if err := cli.PrintJSON(cmd.OutOrStdout(), struct {
		Status string           `json:"status"`
		Cases  []e2eSuiteResult `json:"cases"`
	}{Status: status, Cases: results}); err != nil {
		return err
	}
	if status == "cancelled" {
		return cmd.Context().Err()
	}
	if status == "failed" || status == "error" {
		return errors.New("the E2E suite did not pass")
	}
	return nil
}

func runE2ESuiteBatch(ctx context.Context, client *cli.APIClient, cases []e2eSuiteCase) []e2eSuiteResult {
	results := make([]e2eSuiteResult, len(cases))
	var running sync.WaitGroup
	for index, test := range cases {
		running.Go(func() {
			results[index] = test.run(ctx, client)
			if ctx.Err() != nil && results[index].Status == "error" {
				results[index].Status = "cancelled"
			}
		})
	}
	running.Wait()
	return results
}

func appendSkippedCases(results []e2eSuiteResult, cases []e2eSuiteCase) []e2eSuiteResult {
	for _, test := range cases {
		results = append(results, e2eSuiteResult{ID: test.ID, Status: "skipped"})
	}
	return results
}

func (c e2eSuiteCase) run(ctx context.Context, client *cli.APIClient) e2eSuiteResult {
	path, body, budget := "/api/e2e/web", any(c.Web), protocol.WebScenarioClientBudget
	if c.Device != nil {
		path, body, budget = "/api/e2e/device", c.Device, protocol.TestDeviceClientTimeout
	}
	call := *client
	httpClient := *client.HTTPClient
	httpClient.Timeout = budget
	call.HTTPClient = &httpClient
	result := e2eSuiteResult{ID: c.ID}
	var err error
	if c.Device != nil {
		err = call.PostDeviceOperation(ctx, path, body, &result.Response)
	} else {
		err = call.PostJSON(ctx, path, body, &result.Response)
	}
	if err != nil {
		result.Status, result.Error = "error", err.Error()
		return result
	}
	var response struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(result.Response, &response) != nil ||
		!slices.Contains([]string{"passed", "failed", "error", "confirmation_required"}, response.Status) {
		result.Status, result.Error = "error", "invalid E2E scenario result"
		return result
	}
	result.Status = response.Status
	return result
}
