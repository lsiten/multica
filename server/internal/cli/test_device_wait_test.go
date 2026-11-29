package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestDeviceWaitContinuesOnlyFromPendingAdmission(t *testing.T) {
	var calls atomic.Int32
	var failed atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(protocol.TestDeviceWaitHeader) != "continue" {
			t.Error("device wait continuation was not negotiated")
		}
		var body struct{ Application string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Application != "com.example.qa" {
			t.Errorf("wait window changed the operation: %#v, %v", body, err)
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/unknown" {
			failed.Add(1)
			http.Error(w, "unknown outcome", http.StatusBadGateway)
		} else if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"status":"waiting_for_device"}`))
		} else {
			_, _ = w.Write([]byte(`{"status":"passed"}`))
		}
	}))
	defer server.Close()
	c := NewAPIClient(server.URL, "workspace", "test")
	body := map[string]string{"application": "com.example.qa"}
	var result json.RawMessage
	if err := c.PostDeviceOperation(t.Context(), "/device", body, &result); err != nil || string(result) != `{"status":"passed"}` || calls.Load() != 2 {
		t.Fatalf("expected the original operation to resume, got %s, calls=%d, %v", result, calls.Load(), err)
	}
	if err := c.PostDeviceOperation(t.Context(), "/unknown", body, &result); err == nil || failed.Load() != 1 {
		t.Fatalf("unknown operation outcome was retried: calls=%d, error=%v", failed.Load(), err)
	}
}
