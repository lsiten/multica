package localreview

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestGitHandoffRoundTripsSHA256Repository(t *testing.T) {
	f := gitHandoffFixture{source: t.TempDir(), target: t.TempDir(), staging: t.TempDir(), scratch: t.TempDir()}
	run(t, f.source, "init", "--object-format=sha256", "-b", "main")
	run(t, f.source, "config", "user.name", "Review Test")
	run(t, f.source, "config", "user.email", "review@example.test")
	write(t, f.source, "app.txt", "before\n")
	run(t, f.source, "add", "app.txt")
	run(t, f.source, "commit", "-m", "base")
	run(t, f.source, "checkout", "-b", "feature")
	f = f.prepare(t)
	require.Len(t, f.selected, 64)

	ref, err := ImportGitHandoff(t.Context(), f.request(f.target), f.export(t))

	require.NoError(t, err)
	require.Equal(t, f.selected, run(t, f.target, "rev-parse", ref))
	require.Equal(t, f.base, run(t, f.target, "rev-parse", "HEAD"))
	gitHandoffRequireEmptyDir(t, f.scratch)
}
