package sandboxtest

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWebTestReturnsFailedAssertionReportAndReclaimsSandbox(t *testing.T) {
	var reclaimed atomic.Bool
	client := testingClient(t, &reclaimed, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"stdout\",\"text\":\"assertion failed\"}\n\n")
		fmt.Fprint(w, "data: {\"type\":\"execution_complete\",\"exit_code\":1}\n\n")
	})

	result, err := client.RunWeb(t.Context(), WebTest{
		TargetURL:    "https://preview.example.test/orders",
		ExpectedText: "Your order is ready",
	})

	require.NoError(t, err)
	require.Equal(t, 1, result.ExitCode)
	require.Contains(t, result.Output, "assertion failed")
	require.JSONEq(t, `{"failures":1}`, string(result.Report))
	require.True(t, reclaimed.Load(), "failed tests must release their sandbox")
}

func TestCanceledWebTestStillReclaimsSandbox(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var reclaimed atomic.Bool
	client := testingClient(t, &reclaimed, func(_ http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Error(err)
		}
		cancel()
		<-r.Context().Done()
	})

	_, err := client.Check(ctx)

	require.ErrorIs(t, err, context.Canceled)
	require.True(t, reclaimed.Load(), "sandbox cleanup must survive test cancellation")
}

func testingClient(t *testing.T, reclaimed *atomic.Bool, run http.HandlerFunc) *Client {
	t.Helper()
	execd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ping":
			w.WriteHeader(http.StatusOK)
		case "/command":
			run(w, r)
		case "/files/download":
			if r.URL.Query().Get("path") != "/opt/multica-e2e/.e2e/report.json" {
				http.NotFound(w, r)
				return
			}
			fmt.Fprint(w, `{"failures":1}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(execd.Close)
	lifecycle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /v1/sandboxes", "GET /v1/sandboxes/test-sandbox":
			fmt.Fprint(w, `{"id":"test-sandbox","status":{"state":"Running"}}`)
		case "GET /v1/sandboxes/test-sandbox/endpoints/44772":
			if err := json.NewEncoder(w).Encode(map[string]string{"endpoint": execd.URL}); err != nil {
				t.Error(err)
			}
		case "DELETE /v1/sandboxes/test-sandbox":
			reclaimed.Store(true)
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(lifecycle.Close)
	client, err := NewClient(Config{Endpoint: lifecycle.URL, Image: "multica-e2e-runner:0.24.0"})
	require.NoError(t, err)
	return client
}
