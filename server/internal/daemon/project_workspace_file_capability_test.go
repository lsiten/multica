//go:build linux || darwin

package daemon

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestProjectWorkspaceFileOperationsCapabilityRequiresManagedRegistration(t *testing.T) {
	registered := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/register" {
			http.NotFound(w, r)
			return
		}
		registered <- r.Header.Get("X-Client-Capabilities")
		if _, err := w.Write([]byte("{}")); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	for _, managed := range []bool{false, true} {
		cfg := Config{ServerBaseURL: server.URL, WorkspacesRoot: t.TempDir()}
		if managed {
			cfg.ProcessServices = []string{"environment"}
		}
		d := New(cfg, slog.Default())
		_, err := d.client.Register(t.Context(), map[string]any{})
		require.NoError(t, err)
		capabilities := strings.Split(<-registered, ",")
		for _, capability := range []string{
			protocol.DaemonCapabilityProjectWorkspaceFileOperationsV1, protocol.DaemonCapabilityProjectWorkspaceFileAdmittedWritesV1,
			protocol.DaemonCapabilityWorkspaceItemV1,
		} {
			if managed {
				require.Contains(t, capabilities, capability)
			} else {
				require.NotContains(t, capabilities, capability)
			}
		}
	}
}
