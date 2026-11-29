package devicepolicy

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestAuthorizationRequiresRuntimeDeviceAndApplicationScope(t *testing.T) {
	agent := Principal{Kind: "agent", ID: uuid.New()}
	policy := Policy{Grants: []Grant{{Principal: agent, Applications: []string{"com.example.test"}, Operations: []Operation{Launch, ReadUI}}}}
	use := Use{Principals: []Principal{agent}, Application: "com.example.test", Operations: []Operation{Launch, ReadUI}, RuntimeAllowed: true}
	require.NoError(t, policy.Authorize(use))

	use.RuntimeAllowed = false
	require.ErrorIs(t, policy.Authorize(use), ErrOutsidePolicy)
	use.RuntimeAllowed = true
	use.Application = "com.example.personal"
	require.ErrorIs(t, policy.Authorize(use), ErrOutsidePolicy)
	use.Application = "com.example.test"
	use.Operations = append(use.Operations, Screenshot)
	require.ErrorIs(t, policy.Authorize(use), ErrOutsidePolicy)
}

func TestConfirmationDoesNotGrantAdditionalOperations(t *testing.T) {
	agent := Principal{Kind: "agent", ID: uuid.New()}
	policy := Policy{RequiresConfirmation: true, Grants: []Grant{{Principal: agent, Applications: []string{"com.example.test"}, Operations: []Operation{ReadUI}}}}
	use := Use{Principals: []Principal{agent}, Application: "com.example.test", Operations: []Operation{ReadUI}, RuntimeAllowed: true}
	require.ErrorIs(t, policy.Authorize(use), ErrConfirmation)
	use.Confirmed = true
	require.NoError(t, policy.Authorize(use))
	use.Operations = []Operation{Screenshot}
	require.ErrorIs(t, policy.Authorize(use), ErrOutsidePolicy)
	use.Operations = []Operation{ReadUI}
	use.Automatic = true
	require.ErrorIs(t, policy.Authorize(use), ErrOutsidePolicy)
}

func TestWindowsGrantAcceptsAnExactLocalExecutable(t *testing.T) {
	application := `C:\Program Files (x86)\Example\Application.exe`
	require.True(t, ValidApplicationForPlatform("windows", application))
	require.False(t, ValidApplicationForPlatform("macos", application))
	require.False(t, ValidApplicationForPlatform("windows", `C:\Example\..\Program.exe`))
	require.False(t, ValidApplicationForPlatform("windows", `\\test-host\apps\Program.exe`))
	require.False(t, ValidApplicationForPlatform("windows", "Root"))
}
