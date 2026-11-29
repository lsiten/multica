package daemonws

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestTestDeviceActionReturnsLargeScreenshotFromSelectedRuntime(t *testing.T) {
	hub := NewHub()
	dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "sandbox-host", WorkspaceID: "ws", RuntimeIDs: []string{"sandbox"}})
	device := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "device-host", WorkspaceID: "ws", RuntimeIDs: []string{"device"}})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	type response struct {
		result protocol.TestDeviceActionResult
		err    error
	}
	responses := make(chan response, 1)
	action := protocol.TestDeviceAction{Application: "com.example.qa", ExpectedText: "Ready", Capture: true}
	go func() {
		result, err := hub.QueryTestDeviceAction(ctx, TestDeviceRuntime{WorkspaceID: "ws", RuntimeID: "device", DaemonID: "device-host"}, action, nil)
		responses <- response{result: result, err: err}
	}()

	require.NoError(t, device.SetReadDeadline(time.Now().Add(2*time.Second)))
	var frame protocol.Message
	require.NoError(t, device.ReadJSON(&frame))
	require.Equal(t, protocol.EventTestDeviceActionQuery, frame.Type)
	var query protocol.TestDeviceActionQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	require.Equal(t, "device", query.RuntimeID)
	require.Equal(t, action, query.Action)

	screenshot := bytes.Repeat([]byte{0x89, 'P', 'N', 'G'}, protocol.MaxTestDeviceScreenshotBytes/4)
	reply := protocol.TestDeviceActionResult{RuntimeEnvelope: query.RuntimeEnvelope, Found: true, Screenshot: screenshot}
	require.NoError(t, device.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionResult, Payload: mustMarshalRaw(reply)}))
	got := <-responses
	require.NoError(t, got.err)
	require.True(t, got.result.Found)
	require.True(t, bytes.Equal(screenshot, got.result.Screenshot))
}

func TestTestDeviceActionPublishesProgressOnlyFromSelectedRuntime(t *testing.T) {
	hub := NewHub()
	other := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "sandbox-host", WorkspaceID: "ws", RuntimeIDs: []string{"sandbox"}})
	device := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "device-host", WorkspaceID: "ws", RuntimeIDs: []string{"device"}})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	progress := make(chan protocol.E2EActiveStep, 4)
	finished := make(chan error, 1)
	action := protocol.TestDeviceAction{Application: "com.example.qa", Scenario: &protocol.E2EScenario{
		Version: 1, Steps: []protocol.E2EStep{{Kind: "assert_text", Target: "Ready"}},
	}}
	go func() {
		_, err := hub.QueryTestDeviceAction(ctx, TestDeviceRuntime{WorkspaceID: "ws", RuntimeID: "device", DaemonID: "device-host"}, action, func(update protocol.TestDeviceActionProgress) {
			step := update.Step
			progress <- step
		})
		finished <- err
	}()
	require.NoError(t, device.SetReadDeadline(time.Now().Add(2*time.Second)))
	var frame protocol.Message
	require.NoError(t, device.ReadJSON(&frame))
	var query protocol.TestDeviceActionQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	first := protocol.TestDeviceActionProgress{RuntimeEnvelope: query.RuntimeEnvelope,
		Step: protocol.E2EActiveStep{Index: 1, Total: 2, Kind: "launch"}}
	require.NoError(t, other.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionProgress, Payload: mustMarshalRaw(first)}))
	invalid := first
	invalid.Step.Kind = "click"
	require.NoError(t, device.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionProgress, Payload: mustMarshalRaw(invalid)}))
	select {
	case unexpected := <-progress:
		t.Fatalf("received invalid progress: %+v", unexpected)
	case <-time.After(150 * time.Millisecond):
	}
	require.NoError(t, device.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionProgress, Payload: mustMarshalRaw(first)}))
	select {
	case update := <-progress:
		require.Equal(t, first.Step, update)
	case <-ctx.Done():
		t.Fatal("did not receive native scenario progress")
	}
	require.NoError(t, device.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionResult, Payload: mustMarshalRaw(protocol.TestDeviceActionResult{
		RuntimeEnvelope: query.RuntimeEnvelope, Found: true, Steps: []protocol.E2EStepResult{
			{Kind: "launch", Status: "passed"}, {Kind: "assert_text", Status: "passed"},
		},
	})}))
	require.NoError(t, <-finished)
}
