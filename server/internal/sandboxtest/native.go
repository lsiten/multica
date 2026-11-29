package sandboxtest

import (
	"context"
	"net/url"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
)

type NativeTest struct {
	BridgeURL     string
	BridgeToken   string
	Capture       bool
	ScenarioKinds []string
}

func (c *Client) RunNative(ctx context.Context, test NativeTest) (Result, error) {
	bridge, err := url.Parse(test.BridgeURL)
	if err != nil || bridge.Scheme != "https" || bridge.User != nil || bridge.Hostname() == "" || test.BridgeToken == "" {
		return Result{}, ErrInvalidEndpoint
	}
	return c.run(ctx, runnerCommand{
		capture:     test.Capture,
		nativeSteps: test.ScenarioKinds,
		files:       []string{"--config", "native.config.ts", "tests/native.e2e.ts"},
		rules:       []opensandbox.NetworkRule{{Action: "allow", Target: bridge.Hostname()}},
		env:         map[string]string{"MULTICA_E2E_BRIDGE_URL": test.BridgeURL, "MULTICA_E2E_BRIDGE_TOKEN": test.BridgeToken},
	})
}
