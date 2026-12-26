package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"syscall"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/daemon"
	"github.com/multica-ai/multica/server/internal/daemon/applicationhost"
	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/internal/modelservice"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/pkg/agent"
	"github.com/multica-ai/multica/server/pkg/httptransport"
)

var (
	version = "dev"
	commit  = "unknown"
	date    = "unknown"
	// Separate full revision metadata from the existing display commit.
	buildCommit = "unknown"
)

// debugFlag is bound to the persistent --debug flag and, when set, makes
// FormatError emit the full original error chain instead of just the
// user-facing message.
var debugFlag bool

var rootCmd = &cobra.Command{
	Use:           "multica",
	Short:         "Multica CLI — local agent runtime and management tool",
	Long:          "Work seamlessly with Multica from the command line.",
	SilenceUsage:  true,
	SilenceErrors: true,
}

func init() {
	// AppKit requires the initial OS thread for the internal native host.
	runtime.LockOSThread()
	rootCmd.Version = fmt.Sprintf("%s (commit: %s, built: %s)\ngo: %s, os/arch: %s/%s", version, commit, date, runtime.Version(), runtime.GOOS, runtime.GOARCH)
	rootCmd.SetVersionTemplate("multica {{.Version}}\n")

	// Tag every CLI HTTP request with this binary's build version so the
	// server can split logs/metrics by client version.
	cli.ClientVersion = version

	rootCmd.PersistentFlags().String("server-url", "", "Multica server URL (env: MULTICA_SERVER_URL)")
	rootCmd.PersistentFlags().String("workspace-id", "", "Workspace ID (env: MULTICA_WORKSPACE_ID)")
	rootCmd.PersistentFlags().String("profile", "", "Configuration profile name (e.g. dev) — isolates config, daemon state, and workspaces")
	rootCmd.PersistentFlags().BoolVar(&debugFlag, "debug", false, "Print full error details on failure (env: MULTICA_DEBUG)")

	// An initializer rather than a PersistentPreRun: cobra runs only the
	// nearest PersistentPreRun, so a subcommand defining its own would
	// silently skip this.
	cobra.OnInitialize(applyPersistedTLSSettings)

	// Core commands
	issueCmd.GroupID = groupCore
	inboxCmd.GroupID = groupCore
	docCmd.GroupID = groupCore
	issueStatusCatalogCmd.GroupID = groupCore
	projectCmd.GroupID = groupCore
	workflowCmd.GroupID = groupCore
	labelCmd.GroupID = groupCore
	propertyCmd.GroupID = groupCore
	quickActionCmd.GroupID = groupCore
	viewCmd.GroupID = groupCore
	agentCmd.GroupID = groupCore
	appCmd.GroupID = groupCore
	autopilotCmd.GroupID = groupCore
	workspaceCmd.GroupID = groupCore
	repoCmd.GroupID = groupCore
	skillCmd.GroupID = groupCore
	squadCmd.GroupID = groupCore
	chatCmd.GroupID = groupCore

	// Runtime commands
	daemonCmd.GroupID = groupRuntime
	runtimeCmd.GroupID = groupRuntime
	environmentCmd.GroupID = groupRuntime
	mcpCmd.GroupID = groupRuntime

	// Additional commands
	authCmd.GroupID = groupAdditional
	userCmd.GroupID = groupAdditional
	loginCmd.GroupID = groupAdditional
	setupCmd.GroupID = groupAdditional
	attachmentCmd.GroupID = groupAdditional
	configCmd.GroupID = groupAdditional
	updateCmd.GroupID = groupAdditional
	versionCmd.GroupID = groupAdditional

	rootCmd.AddCommand(issueCmd)
	rootCmd.AddCommand(inboxCmd)
	rootCmd.AddCommand(docCmd)
	rootCmd.AddCommand(issueStatusCatalogCmd)
	rootCmd.AddCommand(projectCmd)
	rootCmd.AddCommand(workflowCmd)
	rootCmd.AddCommand(labelCmd)
	rootCmd.AddCommand(propertyCmd)
	rootCmd.AddCommand(quickActionCmd)
	rootCmd.AddCommand(viewCmd)
	rootCmd.AddCommand(agentCmd)
	rootCmd.AddCommand(appCmd)
	rootCmd.AddCommand(ghCmd)
	rootCmd.AddCommand(autopilotCmd)
	rootCmd.AddCommand(workspaceCmd)
	rootCmd.AddCommand(repoCmd)
	rootCmd.AddCommand(environmentCmd)
	rootCmd.AddCommand(skillCmd)
	rootCmd.AddCommand(squadCmd)
	rootCmd.AddCommand(chatCmd)
	rootCmd.AddCommand(daemonCmd)
	rootCmd.AddCommand(runtimeCmd)
	rootCmd.AddCommand(mcpCmd)
	rootCmd.AddCommand(authCmd)
	rootCmd.AddCommand(userCmd)
	rootCmd.AddCommand(loginCmd)
	rootCmd.AddCommand(setupCmd)
	rootCmd.AddCommand(attachmentCmd)
	rootCmd.AddCommand(configCmd)
	rootCmd.AddCommand(updateCmd)
	rootCmd.AddCommand(versionCmd)

	initHelp(rootCmd)
}

// applyPersistedTLSSettings turns the profile's disable_tls_mlkem into
// GODEBUG=tlsmlkem=0 before the command dials the server. It runs for every
// command, so a daemon that launchd, systemd, or the Windows Run key starts
// at login honors the setting without an environment variable (GH #11239).
// A config that cannot be read is left for the command itself to report.
func applyPersistedTLSSettings() {
	profile, _ := rootCmd.PersistentFlags().GetString("profile")
	cfg, err := cli.LoadCLIConfigForProfile(profile)
	if err == nil && cfg.DisableTLSMLKEM {
		httptransport.DisableMLKEM()
	}
}

func main() {
	if len(os.Args) == 2 && (os.Args[1] == runtimeproc.Entrypoint || os.Args[1] == runtimeproc.ManagedEntrypoint) {
		runtime.UnlockOSThread()
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		if err := runRuntimeServiceFromStdin(ctx, os.Args[1]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 3 && os.Args[1] == applicationhost.Entrypoint {
		runtime.UnlockOSThread()
		ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer cancel()
		if err := applicationhost.Run(ctx, os.Args[2]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "internal-mirror-capture-host" {
		if err := runMirrorCaptureHost(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	runtime.UnlockOSThread()
	if err := agent.ApplyTaskEnvFileOverlay(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if len(os.Args) == 2 && os.Args[1] == execenv.PreparationHelperArg {
		logger := execenv.NewPreparationHelperLogger(os.Stderr)
		if err := execenv.RunPreparationHelper(os.Stdin, os.Stdout, logger); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == agent.CursorHookHelperArg {
		agent.RunCursorHookRelay(os.Stdin, os.Stdout, os.Getenv)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == agent.AntigravityHookHelperArg {
		agent.RunAntigravityHookRelay(os.Stdin, os.Stdout, os.Getenv)
		return
	}
	if len(os.Args) >= 3 && os.Args[1] == agent.GHRelayHelperArg {
		os.Exit(agent.RunGHRelay(os.Args[2:]))
	}
	cli.CleanupStaleUpdateArtifacts()
	if err := rootCmd.Execute(); err != nil {
		var childExit *childExitError
		if errors.As(err, &childExit) {
			os.Exit(childExit.code)
		}
		if err != errSilent {
			fmt.Fprintln(os.Stderr, cli.FormatError(err, debugFlag))
		}
		os.Exit(cli.ExitCodeFor(err))
	}
}

func runRuntimeServiceFromStdin(ctx context.Context, entrypoint string) error {
	if entrypoint == runtimeproc.ManagedEntrypoint {
		return runtimeproc.RunManaged(ctx, os.Stdin, version+"/"+commit, runRuntimeService)
	}
	bootstrap, err := runtimeproc.ReadBootstrap(os.Stdin, version+"/"+commit)
	if err != nil {
		return err
	}
	return runRuntimeService(ctx, bootstrap)
}

func runRuntimeService(ctx context.Context, bootstrap runtimeproc.Bootstrap) error {
	switch bootstrap.Identity.Scope.Service {
	case "ai":
		return modelservice.Run(ctx, bootstrap)
	case "mirror":
		return daemon.RunMirrorService(ctx, bootstrap)
	case "application":
		return daemon.RunApplicationService(ctx, bootstrap)
	case "environment":
		return daemon.RunEnvironmentService(ctx, bootstrap)
	case "gateway":
		return daemon.RunGatewayService(ctx, bootstrap)

	case "probe":
		service, err := runtimeproc.NewService(runtimeproc.Config{Bootstrap: bootstrap})
		if err != nil {
			return err
		}
		return service.Serve(ctx)
	default:
		return fmt.Errorf("unsupported runtime service %q", bootstrap.Identity.Scope.Service)
	}
}
