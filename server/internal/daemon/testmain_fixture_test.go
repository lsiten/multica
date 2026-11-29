//go:build darwin || linux

package daemon

import (
	"context"
	"os"
	"strconv"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/applicationhost"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
)

func daemonFixtureEntry(_ *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == applicationhost.Entrypoint && os.Getenv("APPLICATION_DAEMON_FIXTURE") == "1" {
		if path := os.Getenv("APPLICATION_HOST_PID_FILE"); path != "" {
			if err := os.WriteFile(path, []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
				os.Exit(96)
			}
		}
		if err := applicationhost.Run(context.Background(), os.Args[2]); err != nil {
			_, _ = os.Stderr.WriteString(err.Error())
			os.Exit(95)
		}
		os.Exit(0)
	}

	if len(os.Args) == 5 && os.Args[1] == "readopt-parent" {
		if err := runReAdoptParent(os.Args[2], os.Args[3], os.Args[4]); err != nil {
			_, _ = os.Stderr.WriteString(err.Error())
			os.Exit(98)
		}
		os.Exit(0)
	}

	if len(os.Args) != 2 || (os.Args[1] != runtimeproc.Entrypoint && os.Args[1] != runtimeproc.ManagedEntrypoint) {
		return
	}
	if os.Getenv("MULTICA_TOKEN") != "" {
		os.Exit(93)
	}
	var err error
	if os.Args[1] == runtimeproc.ManagedEntrypoint {
		err = runtimeproc.RunManaged(context.Background(), os.Stdin, "fixture/commit", serveRuntimeFixture)
	} else {
		bootstrap, readErr := runtimeproc.ReadBootstrap(os.Stdin, "fixture/commit")
		if readErr != nil {
			os.Exit(92)
		}
		err = serveRuntimeFixture(context.Background(), bootstrap)
	}
	if err != nil {
		_, _ = os.Stderr.WriteString(err.Error())
		os.Exit(94)
	}
	os.Exit(0)
}

func serveRuntimeFixture(ctx context.Context, bootstrap runtimeproc.Bootstrap) error {
	switch bootstrap.Identity.Scope.Service {
	case "environment":
		return RunEnvironmentService(ctx, bootstrap)
	case "application":
		return RunApplicationService(ctx, bootstrap)
	case "gateway":
		return RunGatewayService(ctx, bootstrap)
	default:
		return RunMirrorService(ctx, bootstrap)
	}
}
