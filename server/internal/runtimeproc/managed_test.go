package runtimeproc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestManagedRuntimeReleasesOwnershipWhenLauncherIsKilled(t *testing.T) {
	cfg := launchFixture(t, "normal")
	cfg.FollowParent = true
	encoded, err := json.Marshal(cfg)
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	launcher := exec.CommandContext(ctx, cfg.Executable, "-test.run=^TestManagedRuntimeLauncher$")
	launcher.Env = append(os.Environ(), "MULTICA_TEST_MANAGED_LAUNCHER=1")
	launcher.Stdin = bytes.NewReader(encoded)
	launcher.Stderr = os.Stderr
	out, err := launcher.StdoutPipe()
	require.NoError(t, err)
	require.NoError(t, launcher.Start())
	defer func() {
		if launcher.ProcessState == nil {
			launcher.Process.Kill()
			launcher.Wait()
		}
	}()
	ready, err := bufio.NewReader(out).ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "ready\n", ready)
	original := cfg.Bootstrap
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		client, err := Open(cleanup, original.Root, original.Identity)
		if err != nil {
			return
		}
		status, err := client.Health(cleanup)
		if err == nil {
			req, requestErr := client.Request("stop", status.Fence, nil)
			if requestErr == nil {
				_, _ = client.Call(cleanup, req)
			}
		}
	})
	require.NoError(t, launcher.Process.Kill())
	var exited *exec.ExitError
	require.ErrorAs(t, launcher.Wait(), &exited)

	require.NoError(t, WaitForOwnerRelease(ctx, cfg.Bootstrap.Root, cfg.Bootstrap.Identity.Scope))
	previous, err := ReadRecord(cfg.Bootstrap.Root, cfg.Bootstrap.Identity)
	require.NoError(t, err)
	require.Equal(t, "stopped", previous.State)
	next, err := NewIdentity(cfg.Bootstrap.Identity.Scope, cfg.Bootstrap.Identity.Build)
	require.NoError(t, err)
	cfg.Bootstrap, err = NewBootstrap(cfg.Bootstrap.Root, next)
	require.NoError(t, err)
	replacement, err := Start(ctx, cfg)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, replacement.Close()) })
	status, err := replacement.Client.Health(ctx)
	require.NoError(t, err)
	require.Equal(t, next, status.Identity)
	require.NoError(t, replacement.Stop(ctx))
}

func TestManagedRuntimeLauncher(t *testing.T) {
	if os.Getenv("MULTICA_TEST_MANAGED_LAUNCHER") != "1" {
		return
	}
	var cfg LaunchConfig
	require.NoError(t, json.NewDecoder(os.Stdin).Decode(&cfg))
	process, err := Start(t.Context(), cfg)
	require.NoError(t, err)
	fmt.Println("ready")
	require.NoError(t, process.Wait(t.Context()))
}
