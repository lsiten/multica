package runtimeproc

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/processproxy"
)

// LaunchConfig pins a regular executable by canonical path and SHA256. Environment
// is an explicit allowlist of values, never an inherited process environment.
type LaunchConfig struct {
	Executable     string
	SHA256         string
	Environment    map[string]string
	Bootstrap      Bootstrap
	StartupTimeout time.Duration
	// FollowParent asks the child to shut down when the launcher exits.
	FollowParent bool
}

// Start waits for authenticated identity/build/protocol readiness. A startup
// timeout kills and reaps only this launch, never a pre-existing owner.
func Start(ctx context.Context, config LaunchConfig) (*Process, error) {
	entrypoint := Entrypoint
	if config.FollowParent {
		entrypoint = ManagedEntrypoint
	}
	return start(ctx, config, []string{entrypoint})
}
func start(ctx context.Context, config LaunchConfig, args []string) (*Process, error) {
	timeout := config.StartupTimeout
	if timeout == 0 {
		timeout = 5 * time.Second
	}
	if timeout < 0 || timeout > 10*time.Minute {
		return nil, errors.New("startup timeout must be positive and no greater than ten minutes")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := config.Bootstrap.validate(); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(config.Executable) {
		return nil, errors.New("runtime executable must be pinned by absolute path")
	}
	canonical, err := filepath.EvalSymlinks(config.Executable)
	if err != nil {
		return nil, err
	}
	if canonical != config.Executable {
		return nil, errors.New("runtime executable must not contain symlinks")
	}
	executable, err := os.Open(config.Executable)
	if err != nil {
		return nil, err
	}
	info, err := executable.Stat()
	if err != nil || !info.Mode().IsRegular() {
		executable.Close()
		return nil, errors.New("runtime executable must be a regular file")
	}
	hash := sha256.New()
	_, err = io.Copy(hash, executable)
	closeErr := executable.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if len(config.SHA256) != 64 || hex.EncodeToString(hash.Sum(nil)) != config.SHA256 {
		return nil, errors.New("runtime executable digest mismatch")
	}
	dir, err := prepareDirectory(config.Bootstrap.Root, config.Bootstrap.Identity.Scope)
	if err != nil {
		return nil, err
	}
	launchLock, err := lockFile(filepath.Join(dir, "launch.lock"))
	if err != nil {
		return nil, errors.New("another launch is in progress")
	}
	defer launchLock.Close()
	ownerLock, err := lockFile(filepath.Join(dir, "owner.lock"))
	if err != nil {
		return nil, errors.New("runtime owner is live or unknown")
	}
	ownerLock.Close()
	// NewService independently enforces this after acquiring its own ownership lock.
	if raw, readErr := readPrivate(RecordPath(config.Bootstrap.Root, config.Bootstrap.Identity.Scope)); readErr == nil {
		if !replaceableRecord(raw, config.Bootstrap.Identity) {
			return nil, errors.New("runtime prior owner requires reconciliation")
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return nil, readErr
	}
	configuredEnvironment := processproxy.ChildEnvironment(config.Bootstrap.Identity.Scope.Service, config.Environment)
	environment := make([]string, 0, len(configuredEnvironment))
	for key, value := range configuredEnvironment {
		if key == "" || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(value, 0) {
			return nil, errors.New("invalid explicit child environment")
		}
		environment = append(environment, key+"="+value)
	}
	raw, err := json.Marshal(config.Bootstrap)
	if err != nil {
		return nil, err
	}
	if len(raw) > maxBody {
		return nil, errors.New("bootstrap too large")
	}
	if config.FollowParent {
		raw = append(raw, '\n')
	}
	// A real pipe prevents the credential from appearing in argv or environment.
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	keepWriter := false
	defer func() {
		if !keepWriter {
			writer.Close()
		}
	}()
	cmd := exec.Command(config.Executable, args...)
	cmd.Env = environment
	cmd.Stdin = reader
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("start runtime child: %w", err)
	}
	reader.Close()
	p := &Process{cmd: cmd, done: make(chan struct{}), watcherDone: make(chan struct{})}
	go func() {
		err := cmd.Wait()
		if config.FollowParent {
			writer.Close()
		}
		p.mu.Lock()
		p.waitErr = err
		p.mu.Unlock()
		close(p.done)
	}()
	go func() {
		defer close(p.watcherDone)
		select {
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			<-p.done
		case <-p.done:
		}
	}()
	fail := func(cause error) (*Process, error) {
		_ = cmd.Process.Kill()
		<-p.done
		<-p.watcherDone
		return nil, cause
	}
	startupCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	deadline, _ := startupCtx.Deadline()
	if err = writer.SetWriteDeadline(deadline); err != nil {
		return fail(err)
	}
	if _, err = writer.Write(raw); err != nil {
		return fail(errors.New("runtime bootstrap pipe failed"))
	}
	if !config.FollowParent {
		writer.Close()
	}
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		client, openErr := Open(startupCtx, config.Bootstrap.Root, config.Bootstrap.Identity)
		if openErr == nil && subtle.ConstantTimeCompare([]byte(client.record.Token), []byte(config.Bootstrap.Token)) != 1 {
			return fail(errors.New("runtime bootstrap credential mismatch"))
		}
		if openErr == nil {
			select {
			case <-p.done:
				return fail(errors.New("runtime exited during readiness"))
			default:
			}
			p.Client = client
			keepWriter = config.FollowParent
			return p, nil
		}
		select {
		case <-p.done:
			return fail(errors.New("runtime exited before readiness"))
		case <-startupCtx.Done():
			return fail(errors.New("runtime readiness timed out or launch canceled"))
		case <-ticker.C:
		}
	}
}
