package localreview

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestCheckoutSelectionReusesVerifiedBlobsWithoutGit(t *testing.T) {
	repo := repository(t)
	write(t, repo, "app.txt", "selected file change\n")
	run(t, repo, "commit", "-am", "change selected file")
	root := t.TempDir()
	store, err := OpenBlobStore(root, 1<<20)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close()) })
	parent, err := store.CaptureCheckout(t.Context(), CheckoutRequest{Path: repo, Scope: "branch", Target: "main", MetadataOnly: true})
	require.NoError(t, err)
	parentID, err := store.SaveVersion(t.Context(), parent)
	require.NoError(t, err)
	selected, id, err := store.SelectCheckoutFile(t.Context(), parentID, parent, "app.txt")
	require.NoError(t, err)
	require.Len(t, selected.Files, 1)
	require.NotNil(t, selected.Files[0].New)

	write(t, repo, "app.txt", "later committed content\n")
	run(t, repo, "commit", "-am", "advance the same file")
	later, err := store.CaptureCheckout(t.Context(), CheckoutRequest{Path: repo, Scope: "branch", Target: "main", MetadataOnly: true})
	require.NoError(t, err)
	laterID, err := store.SaveVersion(t.Context(), later)
	require.NoError(t, err)
	require.NotEqual(t, parentID, laterID)

	gitPath := os.Getenv("PATH")
	t.Setenv("PATH", t.TempDir())
	reopened, err := OpenBlobStore(root, 1<<20)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, reopened.Close()) })
	got, reused, err := reopened.SelectCheckoutFile(t.Context(), parentID, parent, "app.txt")
	require.NoError(t, err)
	require.Equal(t, id, reused)
	require.Equal(t, selected, got)
	_, _, err = reopened.SelectCheckoutFile(t.Context(), laterID, later, "app.txt")
	require.ErrorIs(t, err, errNotCheckoutRoot)

	newBlob := *selected.Files[0].New
	require.NoError(t, reopened.root.Remove(newBlob.ID))
	t.Setenv("PATH", gitPath)
	got, regenerated, err := reopened.SelectCheckoutFile(t.Context(), parentID, parent, "app.txt")
	require.NoError(t, err)
	require.Equal(t, id, regenerated)
	require.Equal(t, selected, got)
	require.NoError(t, reopened.root.WriteFile(newBlob.ID, []byte(strings.Repeat("x", int(newBlob.Size))), 0o600))
	_, _, err = reopened.SelectCheckoutFile(t.Context(), parentID, parent, "app.txt")
	require.ErrorIs(t, err, ErrSnapshotContentChanged)
}

func TestColdCheckoutSelectionRejectsAncestorGitRoot(t *testing.T) {
	outer := repository(t)
	inner := filepath.Join(outer, "nested")
	require.NoError(t, os.Rename(repository(t), inner))
	write(t, inner, "app.txt", "different selected bytes\n")
	run(t, inner, "commit", "-am", "change selected file")
	store, err := OpenBlobStore(t.TempDir(), 1<<20)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close()) })
	parent, err := store.CaptureCheckout(t.Context(), CheckoutRequest{Path: inner, Scope: "branch", Target: "main", MetadataOnly: true})
	require.NoError(t, err)
	parentID, err := store.SaveVersion(t.Context(), parent)
	require.NoError(t, err)

	require.NoError(t, os.Rename(filepath.Join(inner, ".git"), filepath.Join(t.TempDir(), ".git")))
	outerRoot, err := filepath.EvalSymlinks(outer)
	require.NoError(t, err)
	require.Equal(t, outerRoot, run(t, inner, "rev-parse", "--show-toplevel"))
	_, _, err = store.SelectCheckoutFile(t.Context(), parentID, parent, "app.txt")
	require.ErrorIs(t, err, errNotCheckoutRoot)
}
