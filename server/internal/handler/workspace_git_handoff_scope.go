package handler

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/google/uuid"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceGitHandoffKind = "git"

type workspaceGitHandoffEndpoint struct {
	workspaceHandoffEndpoint
	RepositoryResourceID string `json:"repository_resource_id"`
}

type workspaceGitHandoffSelection struct {
	BaseOID string `json:"base_oid"`
	HeadOID string `json:"head_oid"`
}

type workspaceGitHandoffRepository struct {
	workspaceGitHandoffSelection
	ProjectID            string `json:"project_id"`
	RepositoryResourceID string `json:"repository_resource_id"`
	RepoURL              string `json:"repo_url"`
}

func (b workspaceHandoffBinding) gitCommand(row db.WorkspaceHandoff, action string) protocol.LocalReviewCommand {
	command := b.command(row, action)
	command.Scope = "checkout"
	command.WorkspaceGitHandoff = &protocol.WorkspaceGitHandoffCommand{
		WorkspaceGitHandoffSelection: protocol.WorkspaceGitHandoffSelection{
			TransferID: uuidToString(row.ID), ProjectID: b.Git.ProjectID, RepositoryID: b.Git.RepositoryResourceID,
			RepoURL: b.Git.RepoURL, BaseOID: b.Git.BaseOID, HeadOID: b.Git.HeadOID,
		},
	}
	return command
}

func (s workspaceGitHandoffSelection) valid() bool {
	return s.BaseOID != s.HeadOID && len(s.BaseOID) == len(s.HeadOID) && (len(s.BaseOID) == 40 || len(s.BaseOID) == 64) &&
		gitHandoffLowerHex(s.BaseOID) && gitHandoffLowerHex(s.HeadOID)
}

func gitHandoffLowerHex(value string) bool {
	_, err := hex.DecodeString(value)
	return err == nil && value == strings.ToLower(value)
}

func canonicalGitHandoffUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed != uuid.Nil && parsed.String() == value
}

type workspaceGitHandoffLookup struct {
	actor                            string
	destination, allowOfflineReceipt bool
	endpoint                         workspaceGitHandoffEndpoint
	selection                        workspaceGitHandoffSelection
}

func (h *Handler) resolveWorkspaceGitHandoffSide(w http.ResponseWriter, r *http.Request, lookup workspaceGitHandoffLookup) (workspaceHandoffBinding, db.AgentRuntime, bool) {
	var empty workspaceHandoffBinding
	endpoint := lookup.endpoint
	runtimeID, valid := parseUUIDOrBadRequest(w, endpoint.RuntimeID, "runtime_id")
	if !valid {
		return empty, db.AgentRuntime{}, false
	}
	repoID, valid := parseUUIDOrBadRequest(w, endpoint.RepositoryResourceID, "repository_resource_id")
	if !valid {
		return empty, db.AgentRuntime{}, false
	}
	selected := endpoint.Path
	if endpoint.ProjectResourceID != "" && selected == "" {
		selected, valid = h.workspaceReviewPeerRegisteredRoot(w, r, endpoint.ProjectResourceID)
		if !valid {
			return empty, db.AgentRuntime{}, false
		}
	}
	input := localReviewDirectoryInput{
		userID: lookup.actor, runtimeID: endpoint.RuntimeID, taskID: endpoint.TaskID,
		projectResourceID: endpoint.ProjectResourceID, path: selected, scope: "checkout", allowOfflineReceipt: lookup.allowOfflineReceipt,
	}
	if lookup.destination {
		input.action = "file_operation"
	}
	directory, ok := h.authorizeLocalReviewDirectory(w, r, input)
	if !ok {
		return empty, db.AgentRuntime{}, false
	}
	ctx := r.Context()
	workspaceID := parseUUID(ctxWorkspaceID(ctx))
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{ID: runtimeID, WorkspaceID: workspaceID})
	if err != nil || directory.binding.RuntimeID != endpoint.RuntimeID ||
		(directory.directoryRoot != "" && runtime.DaemonID.String != directory.daemonID) {
		writeError(w, http.StatusNotFound, "Git handoff runtime not found")
		return empty, db.AgentRuntime{}, false
	}
	if lookup.destination && uuidToString(runtime.OwnerID) != lookup.actor {
		writeError(w, http.StatusForbidden, "only the destination runtime owner can receive a Git handoff")
		return empty, db.AgentRuntime{}, false
	}
	repo, err := h.Queries.GetProjectResourceInWorkspace(ctx, db.GetProjectResourceInWorkspaceParams{ID: repoID, WorkspaceID: workspaceID})
	var ref githubRepoRef
	if err != nil || repo.ResourceType != "github_repo" || uuidToString(repo.ProjectID) != directory.binding.ProjectID ||
		json.Unmarshal(repo.ResourceRef, &ref) != nil || gitHandoffOrigin(ref.URL) == (gitHandoffOriginIdentity{}) {
		writeError(w, http.StatusNotFound, "registered repository not found in the endpoint project")
		return empty, db.AgentRuntime{}, false
	}
	return workspaceHandoffBinding{
		Kind: workspaceGitHandoffKind, Endpoint: endpoint.workspaceHandoffEndpoint,
		Git: &workspaceGitHandoffRepository{workspaceGitHandoffSelection: lookup.selection,
			ProjectID: directory.binding.ProjectID, RepositoryResourceID: uuidToString(repo.ID), RepoURL: ref.URL},
		TaskID: directory.binding.TaskID, ResourceID: directory.binding.ProjectResourceID, Path: directory.binding.WorkDir,
		DirectoryRoot: directory.directoryRoot, DirectoryKey: newWorkspaceFileDirectory(runtime, directory.binding).key,
		DaemonID:         runtime.DaemonID.String,
		gitClaimAffinity: runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceGitHandoffAffinityV1),
	}, runtime, true
}

func gitHandoffStoredSides(row db.WorkspaceHandoff) (workspaceHandoffSides, bool) {
	var sides workspaceHandoffSides
	if json.Unmarshal(row.SourceBinding, &sides.source) != nil || json.Unmarshal(row.DestinationBinding, &sides.destination) != nil {
		return workspaceHandoffSides{}, false
	}
	for _, side := range []workspaceHandoffBinding{sides.source, sides.destination} {
		if side.Kind != workspaceGitHandoffKind || side.Git == nil || !side.Git.workspaceGitHandoffSelection.valid() ||
			!canonicalGitHandoffUUID(side.Git.RepositoryResourceID) || !canonicalGitHandoffUUID(side.Git.ProjectID) ||
			gitHandoffOrigin(side.Git.RepoURL) == (gitHandoffOriginIdentity{}) {
			return workspaceHandoffSides{}, false
		}
	}
	if sides.source.Git.workspaceGitHandoffSelection != sides.destination.Git.workspaceGitHandoffSelection ||
		gitHandoffOrigin(sides.source.Git.RepoURL) != gitHandoffOrigin(sides.destination.Git.RepoURL) {
		return workspaceHandoffSides{}, false
	}
	return sides, true
}

func (h *Handler) reauthorizeWorkspaceGitHandoff(w http.ResponseWriter, r *http.Request, row db.WorkspaceHandoff, allowOfflineReceipt bool) (workspaceHandoffSides, bool) {
	sides, ok := gitHandoffStoredSides(row)
	if !ok {
		writeError(w, http.StatusNotFound, workspaceGitHandoffNotFound)
		return workspaceHandoffSides{}, false
	}
	actor := uuidToString(row.ActorID)
	for _, item := range []struct {
		binding workspaceHandoffBinding
		target  bool
	}{{sides.source, false}, {sides.destination, true}} {
		b := item.binding
		endpoint := workspaceGitHandoffEndpoint{workspaceHandoffEndpoint: b.Endpoint, RepositoryResourceID: b.Git.RepositoryResourceID}
		failure := &rpcResponseCapture{}
		fresh, runtime, ok := h.resolveWorkspaceGitHandoffSide(failure, r, workspaceGitHandoffLookup{
			actor: actor, destination: item.target, endpoint: endpoint, selection: b.Git.workspaceGitHandoffSelection,
			allowOfflineReceipt: allowOfflineReceipt || workspaceGitHandoffTerminal(row.State),
		})
		if !ok {
			writeWorkspaceHandoffScopeError(w, failure, workspaceGitHandoffNotFound)
			return workspaceHandoffSides{}, false
		}
		if fresh.DirectoryKey != b.DirectoryKey || fresh.Path != b.Path || fresh.DirectoryRoot != b.DirectoryRoot ||
			fresh.DaemonID != b.DaemonID || fresh.ResourceID != b.ResourceID || fresh.TaskID != b.TaskID || *fresh.Git != *b.Git {
			writeError(w, http.StatusNotFound, "Git handoff binding changed")
			return workspaceHandoffSides{}, false
		}
		if item.target {
			sides.destinationOffline = runtime.Status == "offline"
		}
	}
	return sides, true
}

type gitHandoffOriginIdentity struct{ host, port, path string }

// Allow the same protocol aliases as the daemon's repository identity check.
// Keep the explicit non-default port distinct and preserve repository path case.
func gitHandoffOrigin(raw string) gitHandoffOriginIdentity {
	if len(raw) > 8192 || strings.ContainsAny(raw, " \t\r\n\x00") || !isValidGitRepoURL(raw) {
		return gitHandoffOriginIdentity{}
	}
	var host, port, path string
	if strings.Contains(raw, "://") {
		u, err := url.Parse(raw)
		if err != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
			return gitHandoffOriginIdentity{}
		}
		if _, secret := u.User.Password(); secret {
			return gitHandoffOriginIdentity{}
		}
		host, port, path = u.Hostname(), u.Port(), u.Path
		defaultPorts := map[string]string{"http": "80", "https": "443", "ssh": "22", "git": "9418"}
		if port == defaultPorts[u.Scheme] {
			port = ""
		}
	} else {
		host, path, _ = strings.Cut(raw, ":")
		if _, hostname, present := strings.Cut(host, "@"); present {
			host = hostname
		}
		if strings.ContainsAny(host, "/@") || strings.HasPrefix(path, ":") {
			return gitHandoffOriginIdentity{}
		}
	}
	path = strings.Trim(path, "/")
	if len(path) > 4 && strings.EqualFold(path[len(path)-4:], ".git") {
		path = path[:len(path)-4]
	}
	if host == "" || path == "" {
		return gitHandoffOriginIdentity{}
	}
	return gitHandoffOriginIdentity{host: strings.ToLower(host), port: port, path: path}
}

func workspaceGitHandoffTerminal(state string) bool {
	switch state {
	case workspaceHandoffCopied, workspaceHandoffFailed, workspaceHandoffCanceled, workspaceHandoffUnknown:
		return true
	default:
		return false
	}
}
