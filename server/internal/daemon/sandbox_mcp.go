package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/multica-ai/multica/server/internal/agentdesktop"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const sandboxMCPName = agentdesktop.ServerName

var errSandboxMCPToolUnavailable = errors.New("the sandbox tool is unavailable in this task")

func (d *Daemon) startTaskSandboxMCP(ctx context.Context, task Task) (json.RawMessage, *applicationMCPSet, error) {
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil || settings.Disabled || settings.Endpoint == "" {
		return nil, nil, nil
	}
	broker := d.mcpBroker()
	if broker == nil {
		return nil, nil, nil
	}
	token, err := taskScopedAuthToken(task)
	if err != nil {
		return nil, nil, err
	}
	pathToken, err := randomBrokerToken()
	if err != nil {
		return nil, nil, err
	}
	client := cli.NewAPIClient(d.client.baseURL, task.WorkspaceID, token)
	client.AgentID, client.TaskID = task.AgentID, task.ID
	client.HTTPClient.Timeout = protocol.WebScenarioClientBudget
	deviceHTTPClient := *client.HTTPClient
	deviceHTTPClient.Timeout = protocol.TestDeviceClientTimeout
	deviceClient := *client
	deviceClient.HTTPClient = &deviceHTTPClient
	tools, routes := sandboxMCPTools(!settings.E2EDisabled)
	serviceCtx, cancel := context.WithCancel(ctx)
	endpoint, unregister := broker.register("/"+pathToken, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if serviceCtx.Err() != nil {
			http.NotFound(w, r)
			return
		}
		callCtx, stopCall := context.WithCancel(r.Context())
		stop := context.AfterFunc(serviceCtx, stopCall)
		defer func() { stop(); stopCall() }()
		serveTaskToolMCPWithTimeout(w, r.WithContext(callCtx), sandboxMCPName, tools, protocol.TestDeviceToolTimeout, func(ctx context.Context, name string, args json.RawMessage) (any, error) {
			path, ok := routes[name]
			if !ok || len(args) == 0 || !json.Valid(args) {
				return nil, errSandboxMCPToolUnavailable
			}
			var result json.RawMessage
			callClient := client
			if path == "/api/e2e/device" || path == "/api/e2e/device/mobile" {
				callClient = &deviceClient
			}
			var err error
			if callClient == &deviceClient {
				err = callClient.PostDeviceOperation(ctx, path, args, &result)
			} else {
				err = callClient.PostJSON(ctx, path, args, &result)
			}
			if err != nil {
				return nil, err
			}
			return result, nil
		})
	}))
	if endpoint == "" {
		cancel()
		return nil, nil, errSandboxMCPToolUnavailable
	}
	set := &applicationMCPSet{unregister: unregister, cancel: cancel}
	set.stop = context.AfterFunc(ctx, func() { cancel(); unregister() })
	config, err := json.Marshal(map[string]any{"mcpServers": map[string]any{sandboxMCPName: map[string]string{"type": "http", "url": endpoint}}})
	if err != nil {
		set.Close()
		return nil, nil, err
	}
	return config, set, nil
}

func sandboxMCPTools(e2e bool) ([]map[string]any, map[string]string) {
	stringField := map[string]string{"type": "string"}
	tool := func(name, description string, properties map[string]any, required []string) map[string]any {
		return map[string]any{"name": name, "description": description, "inputSchema": map[string]any{
			"type": "object", "properties": properties, "required": required, "additionalProperties": false,
		}}
	}
	routes := map[string]string{"multica_sandbox_execute": "/api/sandbox/run"}
	tools := []map[string]any{tool("multica_sandbox_execute", "Run a bounded command in a disposable OpenSandbox sandbox without mounted source or network access.",
		map[string]any{
			"argv":    map[string]any{"type": "array", "items": stringField, "minItems": 1, "maxItems": 64},
			"desktop": map[string]any{"type": "boolean", "description": "Provide a disposable Linux display and an authorized task preview."},
		}, []string{"argv"})}
	if e2e {
		routes["multica_device_mobile"] = "/api/e2e/device/mobile"
		routes["multica_e2e_web"] = "/api/e2e/web"
		routes["multica_e2e_web_scenario"] = "/api/e2e/web"
		routes["multica_e2e_device"] = "/api/e2e/device"
		routes["multica_e2e_device_scenario"] = "/api/e2e/device"
		tools = append(tools,
			tool("multica_device_mobile", "Open an authorized iOS or Android app and read its visible controls using Agent Device. Optionally tap a single uniquely labeled control, then read the resulting screen. Set capture to show a cropped preview when the device grants screenshot access. Use a native E2E scenario to verify a workflow and save a report.", map[string]any{
				"platform": map[string]any{"type": "string", "enum": []string{"android", "ios"}}, "application": stringField, "device_id": stringField, "tap_text": stringField, "capture": map[string]string{"type": "boolean"},
			}, []string{"platform", "application"}),
			tool("multica_e2e_web", "Check exact visible text on an approved Web test origin. Returns a saved task report.", map[string]any{
				"target_url": stringField, "expected_text": stringField,
			}, []string{"target_url", "expected_text"}),
			tool("multica_e2e_web_scenario", "Run a versioned Web scenario on an approved origin and save step-by-step evidence. Use test data for fill values.", map[string]any{
				"target_url": stringField,
				"scenario":   e2eMCPScenarioSchema(true),
			}, []string{"target_url", "scenario"}),
			tool("multica_e2e_device", "Check a native test application on an authorized device. Waits for an eligible device while the current task is active. Optional tap and screenshot require corresponding device grants.", map[string]any{
				"platform": map[string]any{"type": "string", "enum": []string{"android", "ios", "windows", "macos"}}, "application": stringField,
				"expected_text": stringField, "device_id": stringField, "tap_text": stringField, "capture": map[string]string{"type": "boolean"},
			}, []string{"platform", "application", "expected_text"}),
			tool("multica_e2e_device_scenario", "Run ordered taps and text assertions on an authorized native app. The last step must assert visible text.", map[string]any{
				"platform":    map[string]any{"type": "string", "enum": []string{"android", "ios", "windows", "macos"}},
				"application": stringField, "device_id": stringField, "capture": map[string]string{"type": "boolean"},
				"scenario": e2eMCPScenarioSchema(false),
			}, []string{"platform", "application", "scenario"}),
		)
	}
	return tools, routes
}

func e2eMCPScenarioSchema(web bool) map[string]any {
	kinds := []string{"click", "assert_text"}
	properties := map[string]any{"target": map[string]string{"type": "string", "description": "Exact visible text."}}
	if web {
		kinds = append(kinds, "fill")
		properties["target"] = map[string]string{"type": "string", "description": "Exact visible text, or the exact field label for fill."}
		properties["value"] = map[string]string{"type": "string", "description": "Required for fill only."}
	}
	properties["kind"] = map[string]any{"type": "string", "enum": kinds}
	return map[string]any{
		"type": "object", "required": []string{"version", "steps"}, "additionalProperties": false,
		"properties": map[string]any{
			"version": map[string]any{"type": "integer", "enum": []int{1}},
			"steps": map[string]any{"type": "array", "minItems": 1, "maxItems": 8, "items": map[string]any{
				"type": "object", "required": []string{"kind", "target"}, "additionalProperties": false,
				"properties": properties,
			}},
		},
	}
}
