package localreview

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const handoffTestOrigin = "https://git.example.test/project/repo.git"

type gitHandoffFixture struct {
	source, target, staging, scratch string
	base, selected, later            string
}

func newGitHandoffFixture(t *testing.T) gitHandoffFixture {
	t.Helper()
	return gitHandoffFixture{
		source:  repository(t),
		target:  t.TempDir(),
		staging: t.TempDir(),
		scratch: t.TempDir(),
	}.prepare(t)
}

func (f gitHandoffFixture) prepare(t *testing.T) gitHandoffFixture {
	t.Helper()
	t.Setenv("TMPDIR", f.scratch)
	run(t, f.source, "remote", "add", "origin", handoffTestOrigin)
	f.base = run(t, f.source, "rev-parse", "main")
	run(t, f.target, "clone", "--no-local", "--single-branch", "--branch", "main", "--", f.source, ".")
	run(t, f.target, "remote", "set-url", "origin", handoffTestOrigin)
	write(t, f.source, "app.txt", "selected commit\n")
	run(t, f.source, "commit", "-am", "selected")
	f.selected = run(t, f.source, "rev-parse", "HEAD")
	write(t, f.source, "app.txt", "later commit\n")
	run(t, f.source, "commit", "-am", "later")
	f.later = run(t, f.source, "rev-parse", "HEAD")
	return f
}

func (f gitHandoffFixture) request(root string) GitHandoffRequest {
	return GitHandoffRequest{
		Repository: GitHandoffRepository{
			Root: root, ProjectID: "project", RepositoryID: "repository",
			MatchesOrigin: func(origin string) bool { return origin == handoffTestOrigin },
		},
		Selection: GitHandoffSelection{
			ID: "handoff-1", ProjectID: "project", RepositoryID: "repository",
			BaseOID: f.base, HeadOID: f.selected,
		},
	}
}

func (f gitHandoffFixture) export(t *testing.T) GitHandoffArtifact {
	t.Helper()
	artifact, err := ExportGitHandoff(t.Context(), f.request(f.source), f.staging)
	require.NoError(t, err)
	return artifact
}

type gitHandoffCheckout struct {
	head, branch, refs string
	index, file, dirty []byte
}

func gitHandoffCheckoutState(t *testing.T, root string) gitHandoffCheckout {
	t.Helper()
	read := func(name string) []byte {
		content, err := os.ReadFile(filepath.Join(root, name))
		require.NoError(t, err)
		return content
	}
	return gitHandoffCheckout{
		head: run(t, root, "rev-parse", "HEAD"), branch: run(t, root, "symbolic-ref", "HEAD"),
		refs:  run(t, root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags"),
		index: read(".git/index"), file: read("app.txt"), dirty: read("untracked.txt"),
	}
}

func TestGitHandoffImportsSelectedCommitWithoutChangingCheckouts(t *testing.T) {
	f := newGitHandoffFixture(t)
	for _, root := range []string{f.source, f.target} {
		write(t, root, "app.txt", "staged\n")
		run(t, root, "add", "app.txt")
		write(t, root, "app.txt", "dirty worktree\n")
		write(t, root, "untracked.txt", "untracked\n")
	}
	sourceBefore := gitHandoffCheckoutState(t, f.source)
	targetBefore := gitHandoffCheckoutState(t, f.target)
	sourceRefs := run(t, f.source, "for-each-ref", "--format=%(refname) %(objectname)")
	require.Error(t, exec.Command("git", "-C", f.target, "cat-file", "-e", f.selected).Run())

	artifact := f.export(t)
	repeat := f.export(t)
	require.Equal(t, artifact.SHA256, repeat.SHA256)
	require.Equal(t, artifact.Size, repeat.Size)
	data, err := os.ReadFile(artifact.Path)
	require.NoError(t, err)
	require.Equal(t, int64(len(data)), artifact.Size)
	require.Equal(t, fmt.Sprintf("%x", sha256.Sum256(data)), artifact.SHA256)
	if runtime.GOOS != "windows" {
		info, err := os.Stat(artifact.Path)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o600), info.Mode().Perm())
	}

	const wantRef = "refs/multica/handoffs/handoff-1"
	ref, err := ImportGitHandoff(t.Context(), f.request(f.target), artifact)
	require.NoError(t, err)
	require.Equal(t, wantRef, ref)
	repeatedRef, err := ImportGitHandoff(t.Context(), f.request(f.target), artifact)
	require.NoError(t, err)
	require.Equal(t, wantRef, repeatedRef)
	require.Equal(t, f.selected, run(t, f.target, "rev-parse", wantRef))
	require.Equal(t, "selected commit", run(t, f.target, "show", wantRef+":app.txt"))
	require.Error(t, exec.Command("git", "-C", f.target, "cat-file", "-e", f.later).Run())
	require.Equal(t, sourceRefs, run(t, f.source, "for-each-ref", "--format=%(refname) %(objectname)"))
	require.Equal(t, sourceBefore, gitHandoffCheckoutState(t, f.source))
	require.Equal(t, targetBefore, gitHandoffCheckoutState(t, f.target))
	require.Equal(t, wantRef+" "+f.selected, run(t, f.target, "for-each-ref", "--format=%(refname) %(objectname)", "refs/multica"))
	for _, path := range []string{artifact.Path, repeat.Path} {
		require.NoError(t, os.Remove(path))
	}
	gitHandoffRequireEmptyDir(t, f.staging)
	gitHandoffRequireEmptyDir(t, f.scratch)
	t.Logf("bundle_bytes=%d sha256=%s base=%s selected=%s later=%s isolated_ref=%s", artifact.Size, artifact.SHA256, f.base, f.selected, f.later, ref)
}

func TestGitHandoffRequiresTargetHeadForFirstPublication(t *testing.T) {
	f := newGitHandoffFixture(t)
	request, artifact := f.request(f.target), f.export(t)
	const expected = "refs/multica/handoffs/handoff-1"
	run(t, f.target, "switch", "-c", "updated-target")
	run(t, f.target, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "target moved")
	updated := run(t, f.target, "rev-parse", "HEAD")
	require.NotEqual(t, f.base, updated)

	existingObject := request.Selection
	existingObject.HeadOID = updated
	git := gitHandoffCommand{path: f.target}
	require.Error(t, git.createHandoffRef(t.Context(), expected, existingObject, ""))
	_, err := GitHandoffCommonDirectory(t.Context(), request)
	require.ErrorIs(t, err, ErrGitHandoffBase)
	ref, err := ImportGitHandoff(t.Context(), request, artifact)
	require.ErrorIs(t, err, ErrGitHandoffBase)
	require.Empty(t, ref)
	require.Empty(t, run(t, f.target, "for-each-ref", "--format=%(refname)", expected))
	require.Equal(t, updated, run(t, f.target, "rev-parse", "HEAD"))

	run(t, f.target, "switch", "--detach", f.base)
	ref, err = ImportGitHandoff(t.Context(), request, artifact)
	require.NoError(t, err)
	require.Equal(t, expected, ref)
	run(t, f.target, "switch", "updated-target")
	repeat, err := ImportGitHandoff(t.Context(), request, artifact)
	require.NoError(t, err)
	require.Equal(t, ref, repeat)
	require.Equal(t, updated, run(t, f.target, "rev-parse", "HEAD"))
}

func TestGitHandoffRejectsUnverifiedArtifactsBeforePublishing(t *testing.T) {
	for _, fixture := range []struct {
		name string
		want error
	}{
		{"wrong origin sharing the exact base", ErrGitHandoffIdentity},
		{"wrong project", ErrGitHandoffIdentity},
		{"wrong repository ID", ErrGitHandoffIdentity},
		{"missing base", ErrGitHandoffBase},
		{"base not required by bundle", ErrGitHandoffBase},
		{"named prerequisite is not an ancestor", ErrGitHandoffBase},
		{"same-size tampering", ErrGitHandoffArtifact},
		{"invalid pack with valid SHA256", ErrGitHandoffArtifact},
		{"different advertised head", ErrGitHandoffArtifact},
		{"oversized artifact", ErrGitHandoffTooLarge},
		{"unsafe handoff ID", ErrGitHandoffSelection},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			f := newGitHandoffFixture(t)
			artifact := f.export(t)
			request := f.request(f.target)
			switch fixture.name {
			case "wrong origin sharing the exact base":
				run(t, f.target, "remote", "set-url", "origin", "https://git.example.test/project/other.git")
			case "wrong project":
				request.Selection.ProjectID = "other-project"
			case "wrong repository ID":
				request.Selection.RepositoryID = "other-repository"
			case "missing base":
				request.Selection.BaseOID = strings.Repeat("1", len(f.base))
			case "base not required by bundle", "named prerequisite is not an ancestor":
				run(t, f.target, "config", "user.name", "Review Test")
				run(t, f.target, "config", "user.email", "review@example.test")
				run(t, f.target, "commit", "--allow-empty", "-m", "local-only base candidate")
				request.Selection.BaseOID = run(t, f.target, "rev-parse", "HEAD")
				if fixture.name == "named prerequisite is not an ancestor" {
					data, err := os.ReadFile(artifact.Path)
					require.NoError(t, err)
					original := []byte("-" + f.base + " ")
					injected := []byte("-" + request.Selection.BaseOID + " unrelated prerequisite\n")
					data = bytes.Replace(data, original, append(injected, original...), 1)
					require.NoError(t, os.WriteFile(artifact.Path, data, 0o600))
					artifact.Size, artifact.SHA256 = int64(len(data)), fmt.Sprintf("%x", sha256.Sum256(data))
				}
			case "same-size tampering", "invalid pack with valid SHA256", "different advertised head":
				data, err := os.ReadFile(artifact.Path)
				require.NoError(t, err)
				if fixture.name == "different advertised head" {
					data = bytes.Replace(data, []byte(f.selected), []byte(f.later), 1)
				} else if fixture.name == "same-size tampering" {
					data = bytes.Replace(data, []byte(" base\n"), []byte(" fake\n"), 1)
				} else {
					data[len(data)-1] ^= 1
				}
				require.NoError(t, os.WriteFile(artifact.Path, data, 0o600))
				if fixture.name != "same-size tampering" {
					artifact.SHA256 = fmt.Sprintf("%x", sha256.Sum256(data))
				}
			case "oversized artifact":
				artifact.Size = MaxGitHandoffBundleBytes + 1
			case "unsafe handoff ID":
				request.Selection.ID = "../heads/main"
			}

			ref, err := ImportGitHandoff(t.Context(), request, artifact)
			require.ErrorIs(t, err, fixture.want)
			require.Empty(t, ref)
			require.Empty(t, run(t, f.target, "for-each-ref", "refs/multica"))
			require.Error(t, exec.Command("git", "-C", f.target, "cat-file", "-e", f.selected).Run())
			gitHandoffRequireEmptyDir(t, f.scratch)
		})
	}
}

func TestGitHandoffDoesNotReplaceAnExistingRef(t *testing.T) {
	for _, symbolicTarget := range []string{"", "refs/heads/main", "refs/heads/nonexistent"} {
		t.Run("symbolic_target="+symbolicTarget, func(t *testing.T) {
			f := newGitHandoffFixture(t)
			artifact := f.export(t)
			const ref = "refs/multica/handoffs/handoff-1"
			if symbolicTarget != "" {
				run(t, f.target, "symbolic-ref", ref, symbolicTarget)
			} else {
				run(t, f.target, "update-ref", ref, f.base)
			}
			before := run(t, f.target, "for-each-ref", "--format=%(refname) %(objectname) %(symref)")
			got, err := ImportGitHandoff(t.Context(), f.request(f.target), artifact)
			require.ErrorIs(t, err, ErrGitHandoffConflict)
			require.Empty(t, got)
			require.Equal(t, before, run(t, f.target, "for-each-ref", "--format=%(refname) %(objectname) %(symref)"))
			if symbolicTarget != "" {
				require.Equal(t, symbolicTarget, run(t, f.target, "symbolic-ref", "--no-recurse", ref))
			}
			require.Error(t, exec.Command("git", "-C", f.target, "cat-file", "-e", f.selected).Run())
			gitHandoffRequireEmptyDir(t, f.scratch)
		})
	}
}

func gitHandoffRequireEmptyDir(t *testing.T, path string) {
	t.Helper()
	entries, err := os.ReadDir(path)
	require.NoError(t, err)
	require.Empty(t, entries)
}
