package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"

	"github.com/multica-ai/multica/server/internal/agentdesktop"
	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) executeEnvironmentCommand(ctx context.Context, scope environmentOperationScope, command protocol.EnvironmentCommand) (any, error) {
	if err := command.Validate(); err != nil {
		return nil, err
	}
	if !d.environmentRuntimeOwnedHere(scope) {
		return nil, errors.New("runtime workspace ownership changed")
	}
	switch command.Action {
	case "voice_status":
		return d.voiceReadiness(ctx), nil
	case "sandbox_status":
		return d.detectSandboxTestEnvironment(ctx), nil
	case "sandbox_configure":
		if err := d.configureSandboxTestProvider(ctx, *command.Sandbox); err != nil {
			return nil, err
		}
		return d.sandboxTestEnvironment(ctx), nil
	case "sandbox_check":
		return d.checkSandboxTestEnvironment(ctx)
	case "sandbox_web_test":
		return d.runSandboxWebTest(ctx, *command.WebTest)
	case "sandbox_device_test":
		return d.runSandboxDeviceTest(ctx, *command.DeviceTest)
	case "sandbox_execute":
		return d.executeSandboxCommand(ctx, *command.Execution)
	case "sandbox_install":
		if err := d.installSandboxTestEnvironment(ctx); err != nil {
			return nil, err
		}
		return d.sandboxTestEnvironment(ctx), nil
	case "device_install":
		if err := d.queueDeviceSetup(command.Dependency); err != nil {
			return nil, err
		}
		return d.sandboxTestEnvironment(ctx), nil
	case "device_desktop_permissions":
		if err := agentdesktop.OpenPermissionGuide(ctx); err != nil {
			return nil, err
		}
		return d.sandboxTestEnvironment(ctx), nil
	case "test_device_discover":
		return d.discoverTestDevices(ctx), nil
	case "policy":
		return d.environmentPolicyStatus(scope)
	case "policy_update":
		if err := d.saveEnvironmentPolicy(scope, *command.Policy); err != nil {
			return nil, err
		}
		return d.environmentPolicyStatus(scope)
	case "operations":
		return d.listEnvironmentOperations(scope)
	case "operation_start":
		return d.startEnvironmentOperation(scope, *command.Operation)
	case "operation_status", "operation_cancel":
		return d.environmentOperationStatus(scope, command.OperationID, command.Action == "operation_cancel")
	case "archives":
		rows, err := d.listEnvironmentArchives(ctx, scope.WorkspaceID)
		if err != nil {
			return nil, err
		}
		if scope.RuntimeID == "" {
			return rows, nil
		}
		filtered := []worktreeArchiveSummary{}
		for _, row := range rows {
			manifest, err := execenv.ReadEnvironmentArchive(d.cfg.WorkspacesRoot, row.ArchiveID)
			if err != nil {
				continue
			}
			path := filepath.Join(d.cfg.WorkspacesRoot, filepath.FromSlash(manifest.RelativeRoot))
			status, err := d.environmentTaskGCStatus(ctx, path, &manifest.Owner, manifest.Metadata)
			if err != nil || status.WorkspaceID != scope.WorkspaceID || status.RuntimeID != scope.RuntimeID {
				continue
			}
			row.RuntimeID = status.RuntimeID
			filtered = append(filtered, row)
		}
		return filtered, nil
	}
	// Physical preview/maintenance actions touch Git and the workspace
	// filesystem. When the environment capability is split into a child
	// service, delegate them there so the control parent holds no Git or
	// worktree writer. Control-side actions (policy, operations, archives)
	// remain above and never route. The gate is false inside the child
	// (environmentServiceOwner is true) and when not in environment mode,
	// which prevents a parent->child->parent recursion.
	if !d.environmentServiceOwner && d.environmentProcessMode() {
		switch command.Action {
		case "inventory", "cache_preview", "cleanup_preview", "archive_preview":
			return d.routeEnvironmentCommandToChild(ctx, scope, command)
		}
	}
	roots, err := d.environmentRootPaths(ctx)
	if err != nil {
		return nil, err
	}
	ctx = d.prefetchEnvironmentLifecycles(ctx, roots)
	ctx = d.withEnvironmentReviewReferences(ctx, roots)
	paths, err := d.authorizedEnvironmentPaths(ctx, scope, roots)
	if err != nil {
		return nil, err
	}
	ctx = withEnvironmentScope(ctx, scope)
	switch command.Action {
	case "inventory":
		allowed := make(map[string]bool, len(paths))
		for _, path := range paths {
			allowed[path] = true
		}
		rows, err := d.managedWorktreesForPaths(ctx, allowed)
		if err != nil {
			return nil, err
		}
		for index := range rows {
			if scope.RuntimeID != "" {
				rows[index].RuntimeID = scope.RuntimeID
			}
		}
		return rows, nil
	case "cache_preview":
		results := []worktreeCacheResult{}
		for id, path := range paths {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			result := d.worktreeCacheOperation(ctx, path, "")
			result.EnvironmentID = id
			results = append(results, result)
		}
		return results, nil
	case "cleanup_preview":
		results := []environmentCleanupResult{}
		for id, path := range paths {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			result := d.cleanupUnreferencedEnvironment(ctx, path, "")
			result.EnvironmentID = id
			results = append(results, result)
		}
		return results, nil
	case "archive_preview":
		results := []worktreeArchiveResult{}
		for id, path := range paths {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			result := d.archiveEnvironmentOperation(ctx, path, "", "")
			result.EnvironmentID = id
			results = append(results, result)
		}
		return results, nil
	default:
		return nil, errors.New("unknown environment command")
	}
}

// routeEnvironmentCommandToChild forwards physical previews through the child's
// read capability without retaining mutation receipts. Results preserve the
// exact wire shape and never fall back to a local Git operation.
func (d *Daemon) routeEnvironmentCommandToChild(ctx context.Context, scope environmentOperationScope, command protocol.EnvironmentCommand) (any, error) {
	client, err := d.ensureEnvironmentProcess(ctx)
	if err != nil {
		return nil, err
	}
	input := struct {
		WorkspaceID string                      `json:"workspace_id"`
		RuntimeID   string                      `json:"runtime_id"`
		Command     protocol.EnvironmentCommand `json:"command"`
	}{WorkspaceID: scope.WorkspaceID, RuntimeID: scope.RuntimeID, Command: command}
	var result json.RawMessage
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	result, err = client.process.Client.Read(ctx, "environment.command", encoded)
	return result, err
}

func (d *Daemon) runRemoteEnvironment(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	if command.Action != "environment" || command.Environment == nil || command.WorkspaceID == "" || command.RuntimeID == "" || command.ActorID == "" || command.Path != "" || command.TaskID != "" {
		result.Error = "invalid scoped environment command"
		return result
	}
	value, err := d.executeEnvironmentCommand(ctx, environmentOperationScope{WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID}, *command.Environment)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.Page, err = json.Marshal(value)
	if err != nil {
		result.Error = "environment response encoding failed"
	}
	return result
}

func (d *Daemon) environmentOperationsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request struct {
		protocol.EnvironmentCommand
		WorkspaceID string `json:"workspace_id"`
		RuntimeID   string `json:"runtime_id"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil || request.EnvironmentCommand.Validate() != nil {
		http.Error(w, "invalid environment command", http.StatusBadRequest)
		return
	}
	value, err := d.executeEnvironmentCommand(r.Context(), environmentOperationScope{WorkspaceID: request.WorkspaceID, RuntimeID: request.RuntimeID}, request.EnvironmentCommand)
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if err := json.NewEncoder(w).Encode(value); err != nil {
		d.logger.Debug("environment command response interrupted", "error", err)
	}
}
