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

func TestWorkspaceReviewPeerCapabilityRequiresManagedRegistration(t *testing.T) {
	registered := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/register" {
			http.NotFound(w, r)
			return
		}
		registered <- r.Header.Get("X-Client-Capabilities")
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
		capabilities := strings.Split(<-registered, ",")
		require.Equal(t, managed, slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceReviewPeerV1))
		require.Equal(t, managed && workspacefiles.SupportsHandoff(),
			slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceReviewPreviewV1))
		require.Equal(t, managed && workspacefiles.SupportsHandoff(),
			slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceReviewPreviewRangesV1))
		require.Equal(t, managed && workspacefiles.SupportsHandoff(),
			slices.Contains(capabilities, protocol.DaemonCapabilityWorkspaceReviewSearchV1))
	}
	t.Log("the real registration HTTP request advertises peer support only with a managed environment owner")
}
