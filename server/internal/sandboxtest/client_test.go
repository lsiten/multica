package sandboxtest

import (
	"context"
	"io"
	"net/http"
	"testing"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
	"github.com/stretchr/testify/require"
)

func TestReclaimSandboxSurvivesProviderRestart(t *testing.T) {
	attempts := 0
	err := reclaimSandbox(t.Context(), func(context.Context) error {
		attempts++
		if attempts == 1 {
			return io.ErrUnexpectedEOF
		}
		return &opensandbox.APIError{StatusCode: http.StatusNotFound}
	})
	require.NoError(t, err)
	require.Equal(t, 2, attempts)
}
