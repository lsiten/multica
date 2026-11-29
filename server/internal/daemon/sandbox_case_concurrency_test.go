package daemon

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSandboxTestSlotsAllowTwoCasesAndProtectExclusiveOperations(t *testing.T) {
	d := &Daemon{}
	require.True(t, d.tryBeginSandboxCase())
	require.True(t, d.tryBeginSandboxCase())
	require.False(t, d.tryBeginSandboxCase())
	require.False(t, d.sandboxExecutionMu.TryLock(), "exclusive operations must wait for both cases")
	d.finishSandboxCase()
	require.True(t, d.tryBeginSandboxCase(), "a case can occupy the released slot")
	d.finishSandboxCase()
	d.finishSandboxCase()

	require.True(t, d.sandboxExecutionMu.TryLock())
	require.False(t, d.tryBeginSandboxCase(), "exclusive operations block new test cases")
	d.sandboxExecutionMu.Unlock()
}
