package daemon

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceGitHandoffCapabilityRequiresManagedRegistration(t *testing.T) {
	received := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/register" {
			http.NotFound(w, r)
			return
		}
		received <- r.Header.Get("X-Client-Capabilities")
		if _, err := io.WriteString(w, `{}`); err != nil {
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
		capabilities := strings.Split(<-received, ",")
		require.Equal(t, managed, slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceGitHandoffV1))
		require.Equal(t, managed || workspacefiles.SupportsHandoff(), slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceHandoffWindowV1))
	}
}
