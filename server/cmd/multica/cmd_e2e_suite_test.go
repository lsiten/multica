package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestE2ESuiteReportsFailuresAndStopsAtDeviceApproval(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch req.URL.Path {
		case "/api/e2e/device":
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"confirmation_required","request_id":"approval"}`))
		case "/api/e2e/web":
			var test protocol.SandboxWebTestRequest
			if err := json.NewDecoder(req.Body).Decode(&test); err != nil {
				t.Errorf("decode Web request: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			status := "passed"
			if test.Scenario.Steps[0].Target == "First fixture" {
				status = "failed"
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"status": status})
		default:
			http.NotFound(w, req)
		}
	}))
	defer server.Close()
	t.Setenv("MULTICA_SERVER_URL", server.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "workspace")
	t.Setenv("MULTICA_TOKEN", "mat_e2e-test")
	t.Setenv("MULTICA_TASK_ID", "task")
	t.Setenv("MULTICA_AGENT_ID", "agent")

	filename := filepath.Join(t.TempDir(), "suite.json")
	require.NoError(t, os.WriteFile(filename, []byte(`{"version":1,"cases":[
		{"id":"web-first","web":{"target_url":"https://example.test","scenario":{"version":1,"steps":[{"kind":"assert_text","target":"First fixture"}]}}},
		{"id":"device-order","device":{"platform":"macos","application":"com.example.app","scenario":{"version":1,"steps":[{"kind":"assert_text","target":"Ready"}]}}},
		{"id":"web-later","web":{"target_url":"https://example.test","scenario":{"version":1,"steps":[{"kind":"assert_text","target":"Later fixture"}]}}}
	]}`), 0600))

	run := func(args ...string) []e2eSuiteResult {
		cmd := newE2ESuiteCommand()
		var output bytes.Buffer
		cmd.SetOut(&output)
		cmd.SetArgs(append([]string{filename}, args...))
		require.NoError(t, cmd.Execute())
		var response struct {
			Cases []e2eSuiteResult `json:"cases"`
		}
		require.NoError(t, json.Unmarshal(output.Bytes(), &response))
		return response.Cases
	}

	all := run()
	require.Len(t, all, 3)
	require.Equal(t, "failed", all[0].Status)
	require.Equal(t, "confirmation_required", all[1].Status)
	require.Equal(t, "skipped", all[2].Status)
	retry := run("--case", "web-later")
	require.Len(t, retry, 1)
	require.Equal(t, "web-later", retry[0].ID)
	require.Equal(t, "passed", retry[0].Status)
}

func TestE2ESuiteRunsIndependentCasesInParallelAndKeepsOutputOrder(t *testing.T) {
	var admitted atomic.Int32
	both := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var test protocol.SandboxWebTestRequest
		if err := json.NewDecoder(req.Body).Decode(&test); err != nil {
			t.Errorf("decode Web case: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if admitted.Add(1) == 2 {
			close(both)
		}
		select {
		case <-both:
		case <-time.After(2 * time.Second):
			t.Error("the second case did not start while the first was running")
			w.WriteHeader(http.StatusGatewayTimeout)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"status": "passed", "target": test.TargetURL})
	}))
	defer server.Close()
	t.Setenv("MULTICA_SERVER_URL", server.URL)
	t.Setenv("MULTICA_WORKSPACE_ID", "workspace")
	t.Setenv("MULTICA_TOKEN", "mat_e2e-test")
	t.Setenv("MULTICA_TASK_ID", "task")

	filename := filepath.Join(t.TempDir(), "suite.json")
	require.NoError(t, os.WriteFile(filename, []byte(`{"version":1,"cases":[
		{"id":"first","web":{"target_url":"https://example.test/first","scenario":{"version":1,"steps":[{"kind":"assert_text","target":"Ready"}]}}},
		{"id":"second","web":{"target_url":"https://example.test/second","scenario":{"version":1,"steps":[{"kind":"assert_text","target":"Ready"}]}}}
	]}`), 0600))
	cmd := newE2ESuiteCommand()
	var output bytes.Buffer
	cmd.SetOut(&output)
	cmd.SetArgs([]string{filename, "--parallel", "2"})
	require.NoError(t, cmd.Execute())
	var response struct {
		Cases []e2eSuiteResult `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(output.Bytes(), &response))
	require.Len(t, response.Cases, 2)
	require.Equal(t, "first", response.Cases[0].ID)
	require.Equal(t, "second", response.Cases[1].ID)
	require.JSONEq(t, `{"status":"passed","target":"https://example.test/first"}`, string(response.Cases[0].Response))
	require.JSONEq(t, `{"status":"passed","target":"https://example.test/second"}`, string(response.Cases[1].Response))
}
