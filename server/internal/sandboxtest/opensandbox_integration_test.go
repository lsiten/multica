//go:build opensandboxintegration

package sandboxtest

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"os"
	"testing"
	"time"

	e2erunner "github.com/multica-ai/multica/server/deploy/e2e-runner"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestManagedDockerStartsProviderAndRunsE2E(t *testing.T) {
	docker, err := OpenDocker(t.Context(), DockerOptions{Owner: rand.Text()})
	require.NoError(t, err)
	require.True(t, docker.HasImages(t.Context()), "prepare the managed images before running this test")
	key := rand.Text()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		owned, err := docker.ownsContainer(ctx)
		require.NoError(t, err)
		if owned {
			if t.Failed() {
				output, logErr := docker.command(ctx, nil, "logs", "--tail", "80", docker.name)
				t.Logf("OpenSandbox logs: %s (%v)", output, logErr)
			}
			_, err = docker.command(ctx, nil, "rm", "-f", docker.name)
			require.NoError(t, err)
		}
	})
	endpoint, err := docker.Start(t.Context(), key)
	require.NoError(t, err)
	client, err := NewClient(Config{Endpoint: endpoint, APIKey: key, Image: e2erunner.Image, UseServerProxy: true})
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		return client.CheckConnection(ctx) == nil
	}, 12*time.Second, 250*time.Millisecond)
	var frame []byte
	result, err := client.run(t.Context(), runnerCommand{
		files: []string{"tests/page.e2e.ts"}, capture: true,
		preview: func(_ context.Context, update protocol.E2EPreviewFrame) bool {
			if len(update.PNG) > 0 {
				frame = update.PNG
			}
			return true
		},
	})
	require.NoError(t, err, "E2E output: %s", result.Output)
	require.Zero(t, result.ExitCode, "E2E output: %s", result.Output)
	require.Contains(t, string(result.Report), "the target page displays the expected text")
	require.True(t, len(result.Screenshot) > 8 && string(result.Screenshot[:8]) == "\x89PNG\r\n\x1a\n")
	require.True(t, len(frame) > 8 && string(frame[:8]) == "\x89PNG\r\n\x1a\n", "preview must deliver a PNG before sandbox cleanup: %s", result.Output)
	frame = nil
	result, err = client.ExecuteDesktop(t.Context(), []string{"sh", "-c", "test -n \"$DISPLAY\" && sleep 4"}, func(_ context.Context, update protocol.E2EPreviewFrame) bool {
		if len(update.PNG) > 0 {
			frame = update.PNG
		}
		return true
	})
	require.NoError(t, err, "desktop output: %s", result.Output)
	require.Zero(t, result.ExitCode, "desktop output: %s", result.Output)
	require.True(t, len(frame) > 8 && string(frame[:8]) == "\x89PNG\r\n\x1a\n", "private Linux display must deliver a PNG")
	for _, test := range []struct {
		name     string
		expected string
		statuses []string
		exitCode int
	}{
		{"pass", "Saved Fixture", []string{"passed", "passed", "passed", "passed", "passed"}, 0},
		{"failure", "Saved wrong value", []string{"passed", "passed", "passed", "failed", "skipped"}, 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			value := "Fixture"
			scenario := protocol.E2EScenario{Version: 1, Steps: []protocol.E2EStep{
				{Kind: "fill", Target: "Order name", Value: &value},
				{Kind: "click", Target: "Save order"},
				{Kind: "assert_text", Target: test.expected},
				{Kind: "assert_text", Target: "Saved Fixture"},
			}}
			encoded, err := json.Marshal(scenario)
			require.NoError(t, err)
			var activeStep int
			result, err := client.run(t.Context(), runnerCommand{
				files: []string{"tests/page.e2e.ts"}, capture: true, scenario: &scenario,
				env: map[string]string{"MULTICA_WEB_SCENARIO": string(encoded)},
				preview: func(_ context.Context, update protocol.E2EPreviewFrame) bool {
					if update.Step != nil {
						activeStep = update.Step.Index
					}
					return true
				},
			})
			require.NoError(t, err, "E2E output: %s", result.Output)
			require.Equal(t, test.exitCode, result.ExitCode, "E2E output: %s", result.Output)
			var statuses []string
			for _, step := range result.Steps {
				statuses = append(statuses, step.Status)
			}
			require.Equal(t, test.statuses, statuses)
			require.Equal(t, test.expected, result.Steps[3].Target)
			require.True(t, len(result.Screenshot) > 8 && string(result.Screenshot[:8]) == "\x89PNG\r\n\x1a\n")
			if test.exitCode != 0 {
				require.Equal(t, 4, activeStep, "preview must expose the failing assertion step")
			}
		})
	}
	require.NoError(t, docker.Stop(t.Context()))
	_, err = docker.Endpoint(t.Context())
	require.Error(t, err, "a stopped service must not have a published port")
}

func TestOpenSandboxRunsRealChromiumE2E(t *testing.T) {
	endpoint := os.Getenv("MULTICA_TEST_OPENSANDBOX_ENDPOINT")
	if endpoint == "" {
		t.Fatal("MULTICA_TEST_OPENSANDBOX_ENDPOINT is required")
	}
	client, err := NewClient(Config{
		Endpoint:       endpoint,
		APIKey:         os.Getenv("MULTICA_TEST_OPENSANDBOX_KEY"),
		Image:          e2erunner.Image,
		UseServerProxy: true,
	})
	require.NoError(t, err)
	require.NoError(t, client.CheckConnection(t.Context()))

	result, err := client.Check(t.Context())
	require.NoError(t, err, "E2E output: %s", result.Output)
	require.Zero(t, result.ExitCode, "E2E output: %s", result.Output)
	require.Contains(t, string(result.Report), "the target page displays the expected text")
}
