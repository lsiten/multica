package modelservice

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/runtimeproc"
)

func TestMain(m *testing.M) {
	if len(os.Args) == 2 && (os.Args[1] == runtimeproc.Entrypoint || os.Args[1] == runtimeproc.ManagedEntrypoint) {
		if os.Getenv("MULTICA_TOKEN") != "" {
			os.Exit(92)
		}
		var err error
		if os.Args[1] == runtimeproc.ManagedEntrypoint {
			err = runtimeproc.RunManaged(context.Background(), os.Stdin, "fixture", serveModelFixture)
		} else {
			bootstrap, readErr := runtimeproc.ReadBootstrap(os.Stdin, "fixture")
			if readErr != nil {
				os.Exit(91)
			}
			err = serveModelFixture(context.Background(), bootstrap)
		}
		if err != nil {
			os.Exit(95)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func serveModelFixture(ctx context.Context, bootstrap runtimeproc.Bootstrap) error {
	if os.Getenv("MODEL_FIXTURE") != "fake" {
		return Run(ctx, bootstrap)
	}
	manager := newFake(bootstrap.Root)
	manager.status.Installed = false
	manager.status.State = "not_installed"
	service, err := newService(bootstrap, manager)
	if err != nil {
		return err
	}
	service.leaseTTL = 300 * time.Millisecond
	return service.serve(ctx)
}
