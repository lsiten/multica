package daemon

import (
	"context"
	"path/filepath"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) workspaceLocalHandoffRoots(ctx context.Context, command workspaceLocalHandoff) (workspaceLocalHandoffRoots, error) {
	if !d.environmentRuntimeOwnedHere(command.source.runtimeScope()) || !d.environmentRuntimeOwnedHere(command.destination.runtimeScope()) {
		return workspaceLocalHandoffRoots{}, errWorkspaceLocalHandoffScope
	}
	source, err := d.workspaceLocalHandoffPath(ctx, command.source)
	if err != nil {
		return workspaceLocalHandoffRoots{}, err
	}
	destination, err := d.workspaceLocalHandoffPath(ctx, command.destination)
	if err != nil {
		return workspaceLocalHandoffRoots{}, err
	}
	return workspaceLocalHandoffRoots{source: source, destination: destination}, nil
}

func (d *Daemon) workspaceLocalHandoffPath(ctx context.Context, scope workspaceReceiveScope) (string, error) {
	if scope.resource != "" {
		if !filepath.IsAbs(scope.root) || filepath.Clean(scope.root) != scope.root {
			return "", errWorkspaceLocalHandoffScope
		}
		path, err := d.workspaceReceivePath(ctx, scope)
		if err != nil {
			return "", errWorkspaceLocalHandoffScope
		}
		return path, nil
	}
	if scope.root != "" {
		return "", errWorkspaceLocalHandoffInvalid
	}
	selected, err := filepath.EvalSymlinks(scope.path)
	if err != nil {
		return "", errWorkspaceLocalHandoffScope
	}
	// The command was already authorized by the server. Require a local
	// directory and runtime marker, without legacy binding repair or API I/O.
	path, owner, err := d.resolveReviewRoot(ctx, worktreeReviewRequest{
		WorkspaceID: scope.workspace, TaskID: scope.task, Path: selected, Scope: scope.kind,
	})
	if err != nil {
		return "", errWorkspaceLocalHandoffScope
	}
	runtime, err := execenv.ReadReviewRuntime(owner)
	if err != nil || runtime.WorkspaceID != scope.workspace || runtime.TaskID != scope.task || runtime.RuntimeID != scope.runtime {
		return "", errWorkspaceLocalHandoffScope
	}
	ancestor, err := filepath.Rel(path, selected)
	if err != nil || !filepath.IsLocal(ancestor) {
		return "", errWorkspaceLocalHandoffScope
	}
	bound := owner
	if binding, err := execenv.ReadReviewDirectory(owner); err == nil {
		bound = binding.Path
	}
	bound, err = filepath.EvalSymlinks(bound)
	if err != nil {
		return "", errWorkspaceLocalHandoffScope
	}
	relative, err := filepath.Rel(bound, selected)
	if err != nil || !filepath.IsLocal(relative) ||
		(relative != "." && !protocol.ValidWorkspaceOperationPath(filepath.ToSlash(relative))) {
		return "", errWorkspaceLocalHandoffScope
	}
	return selected, nil
}

func (s *environmentProcessService) workspaceLocalHandoffMutationScope(ctx context.Context, input protocol.LocalReviewCommand) environmentMutationScope {
	scope := environmentMutationScope{WorkspaceID: input.WorkspaceID}
	copy, err := parseWorkspaceLocalHandoff(input)
	if err == nil && s.daemon != nil {
		roots, err := s.daemon.workspaceLocalHandoffRoots(ctx, copy)
		if err == nil {
			scope.addPath(roots.source)
			scope.addPath(roots.destination)
			return scope
		}
	}
	scope.broaden()
	scope.Global = true
	return scope
}
