package localreview

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type gitHandoffRepository struct {
	git                 gitHandoffCommand
	objectFormat, store string
}

func openGitHandoffRepository(ctx context.Context, request GitHandoffRequest) (gitHandoffRepository, error) {
	selection, binding := request.Selection, request.Repository
	if !gitHandoffIDPattern.MatchString(selection.ID) || !validGitObjectID(selection.BaseOID) ||
		!validGitObjectID(selection.HeadOID) || selection.BaseOID == selection.HeadOID ||
		selection.BaseOID != strings.ToLower(selection.BaseOID) || selection.HeadOID != strings.ToLower(selection.HeadOID) {
		return gitHandoffRepository{}, ErrGitHandoffSelection
	}
	if selection.ProjectID == "" || selection.RepositoryID == "" ||
		selection.ProjectID != binding.ProjectID || selection.RepositoryID != binding.RepositoryID ||
		binding.MatchesOrigin == nil || !filepath.IsAbs(binding.Root) {
		return gitHandoffRepository{}, ErrGitHandoffIdentity
	}
	root, err := filepath.EvalSymlinks(binding.Root)
	if err != nil {
		return gitHandoffRepository{}, err
	}
	git := gitHandoffCommand{path: root}
	top, err := git.run(ctx, "rev-parse", "--show-toplevel")
	if err != nil {
		return gitHandoffRepository{}, fmt.Errorf("%w: %w", ErrGitHandoffIdentity, err)
	}
	if filepath.Clean(strings.TrimSuffix(top, "\n")) != root {
		return gitHandoffRepository{}, ErrGitHandoffIdentity
	}
	// The NUL-separated result also lets us reject ambiguous multiple origins.
	rawOrigin, err := git.run(ctx, "config", "--local", "--null", "--get-all", "remote.origin.url")
	if err != nil {
		return gitHandoffRepository{}, fmt.Errorf("%w: %w", ErrGitHandoffIdentity, err)
	}
	origin, ok := strings.CutSuffix(rawOrigin, "\x00")
	if !ok || origin == "" || strings.ContainsAny(origin, "\x00\r\n") || !binding.MatchesOrigin(origin) {
		return gitHandoffRepository{}, ErrGitHandoffIdentity
	}
	rawFormat, err := git.run(ctx, "rev-parse", "--show-object-format")
	if err != nil {
		return gitHandoffRepository{}, err
	}
	format := strings.TrimSpace(rawFormat)
	if (format != "sha1" || len(selection.BaseOID) != 40 || len(selection.HeadOID) != 40) &&
		(format != "sha256" || len(selection.BaseOID) != 64 || len(selection.HeadOID) != 64) {
		return gitHandoffRepository{}, ErrGitHandoffSelection
	}
	if err := git.requireHandoffCommit(ctx, selection.BaseOID); err != nil {
		return gitHandoffRepository{}, fmt.Errorf("%w: %w", ErrGitHandoffBase, err)
	}
	store, err := git.run(ctx, "rev-parse", "--path-format=absolute", "--git-path", "objects")
	if err != nil {
		return gitHandoffRepository{}, err
	}
	return gitHandoffRepository{git: git, objectFormat: format, store: strings.TrimSuffix(store, "\n")}, nil
}

func (r gitHandoffRepository) scratch(ctx context.Context, directory string) (gitHandoffCommand, error) {
	if directory != "" && !filepath.IsAbs(directory) {
		return gitHandoffCommand{}, ErrGitHandoffArtifact
	}
	path, err := os.MkdirTemp(directory, "multica-git-handoff-")
	if err != nil {
		return gitHandoffCommand{}, err
	}
	scratch := gitHandoffCommand{path: path}
	if _, err := scratch.run(ctx, "init", "--bare", "--template=", "--object-format="+r.objectFormat, "."); err != nil {
		os.RemoveAll(path)
		return gitHandoffCommand{}, err
	}
	// Git accepts a C-style quoted entry, including literal path-list delimiters.
	scratch.alternate = strconv.Quote(r.store)
	return scratch, nil
}

type gitHandoffCommand struct {
	path, alternate string
}

func (g gitHandoffCommand) run(ctx context.Context, args ...string) (string, error) {
	output := &boundedOutput{}
	err := g.execute(ctx, gitHandoffIO{output: output}, args...)
	return string(output.data), err
}

type gitHandoffIO struct {
	input  io.Reader
	output io.Writer
}

func (g gitHandoffCommand) execute(ctx context.Context, streams gitHandoffIO, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	options := []string{"--no-pager", "-c", "core.hooksPath=" + os.DevNull, "-c", "core.fsmonitor=false",
		"-c", "maintenance.auto=false", "-c", "gc.auto=0", "-C", g.path}
	cmd := exec.CommandContext(ctx, "git", append(options, args...)...)
	cmd.WaitDelay = time.Second
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if !strings.HasPrefix(strings.ToUpper(key), "GIT_") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	// Never use ambient Git paths/config or retrieve objects from a promisor.
	cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_REPLACE_OBJECTS=1",
		"GIT_GRAFT_FILE="+os.DevNull, "GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=")
	if g.alternate != "" {
		cmd.Env = append(cmd.Env, "GIT_ALTERNATE_OBJECT_DIRECTORIES="+g.alternate)
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = streams.input, streams.output, io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("git %s: %w", args[0], ctx.Err())
		}
		return fmt.Errorf("git %s: %w", args[0], err)
	}
	return nil
}

func (g gitHandoffCommand) requireHandoffCommit(ctx context.Context, oid string) error {
	kind, err := g.run(ctx, "cat-file", "-t", oid)
	if err != nil {
		return err
	}
	if strings.TrimSpace(kind) != "commit" {
		return ErrGitHandoffSelection
	}
	return nil
}

func (g gitHandoffCommand) requireHandoffAncestor(ctx context.Context, selection GitHandoffSelection) error {
	if _, err := g.run(ctx, "merge-base", "--is-ancestor", selection.BaseOID, selection.HeadOID); err != nil {
		return fmt.Errorf("%w: %w", ErrGitHandoffBase, err)
	}
	return nil
}

func (g gitHandoffCommand) indexHandoffPack(ctx context.Context, pack io.Reader) error {
	if err := g.execute(ctx, gitHandoffIO{input: pack, output: io.Discard}, "index-pack", "--stdin", "--fix-thin", "--strict"); err != nil {
		return fmt.Errorf("%w: %w", ErrGitHandoffArtifact, err)
	}
	return nil
}

func (g gitHandoffCommand) requireHandoffBaseAtHead(ctx context.Context, base string) error {
	head, err := g.run(ctx, "rev-parse", "--verify", "HEAD")
	if err != nil || strings.TrimSpace(head) != base {
		return errors.Join(ErrGitHandoffBase, err)
	}
	return nil
}

func (g gitHandoffCommand) createHandoffRef(ctx context.Context, ref string, selection GitHandoffSelection, publicationID string) error {
	// A checkout can move while the bundle is verified or indexed.
	input := fmt.Sprintf("verify HEAD %s\noption no-deref\ncreate %s %s\n", selection.BaseOID, ref, selection.HeadOID)
	args := []string{"update-ref", "--stdin"}
	if publicationID != "" {
		args = []string{"-c", "user.name=Multica", "-c", "user.email=handoff@multica.invalid",
			"update-ref", "--stdin", "--create-reflog", "-m", gitHandoffLogPrefix + publicationID}
	}
	return g.execute(ctx, gitHandoffIO{input: strings.NewReader(input), output: io.Discard}, args...)
}

func (g gitHandoffCommand) handoffRefMatches(ctx context.Context, ref, oid string) (bool, error) {
	// for-each-ref omits dangling symbolic refs, and update-ref treats their
	// zero resolved OID as absent. Preserve those refs as existing conflicts.
	_, err := g.run(ctx, "symbolic-ref", "--quiet", "--no-recurse", ref)
	if err == nil {
		return false, ErrGitHandoffConflict
	}
	var status *exec.ExitError
	if !errors.As(err, &status) || status.ExitCode() != 1 {
		return false, err
	}
	data, err := g.run(ctx, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref)
	if err != nil || data == "" {
		return false, err
	}
	if data == ref+"\x00"+oid+"\x00\n" {
		return true, nil
	}
	return false, ErrGitHandoffConflict
}

// GitHandoffCommonDirectory validates the target checkout and its current
// base and identifies the Git metadata shared by linked worktrees.
func GitHandoffCommonDirectory(ctx context.Context, request GitHandoffRequest) (string, error) {
	repo, err := openGitHandoffRepository(ctx, request)
	if err != nil {
		return "", err
	}
	if err := repo.git.requireHandoffBaseAtHead(ctx, request.Selection.BaseOID); err != nil {
		return "", err
	}
	common, err := repo.git.run(ctx, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(strings.TrimSuffix(common, "\n"))
}
