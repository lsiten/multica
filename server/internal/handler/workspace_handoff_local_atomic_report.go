package handler

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceAtomicMoveRelayPrefix = "workspace-atomic-move-"

func workspaceAtomicMoveRelayID(row db.WorkspaceHandoff) string {
	return workspaceAtomicMoveRelayPrefix + uuidToString(row.ActorID) + ":" + uuidToString(row.ID)
}

// The runtime can deliver a confirmed disk outcome to any API instance, even
// when the original relay no longer has a waiter or a command entry.
func (h *Handler) settleWorkspaceAtomicMoveReport(ctx context.Context, runtime db.AgentRuntime, id string, result protocol.LocalReviewResult) (bool, error) {
	binding, ok := strings.CutPrefix(id, workspaceAtomicMoveRelayPrefix)
	if !ok || len(result.ClaimToken) != 32 {
		return false, nil
	}
	actor, handoff, ok := strings.Cut(binding, ":")
	if !ok {
		return false, nil
	}
	actorID, err := util.ParseUUID(actor)
	if err != nil {
		return false, nil
	}
	handoffID, err := util.ParseUUID(handoff)
	if err != nil {
		return false, nil
	}
	settle, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer stop()
	key := db.GetWorkspaceHandoffParams{WorkspaceID: runtime.WorkspaceID, ActorID: actorID, ID: handoffID}
	row, err := h.Queries.GetWorkspaceHandoff(settle, key)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var sides workspaceHandoffSides
	if json.Unmarshal(row.SourceBinding, &sides.source) != nil || json.Unmarshal(row.DestinationBinding, &sides.destination) != nil ||
		sides.source.Endpoint.RuntimeID != uuidToString(runtime.ID) ||
		!sides.sameDaemon() || sides.source.DaemonID != runtime.DaemonID.String ||
		subtle.ConstantTimeCompare([]byte(sides.source.AtomicMoveClaim), []byte(workspaceFileDigest(result.ClaimToken))) != 1 {
		return false, nil
	}
	outcome, receipt := classifyWorkspaceLocalHandoffResult(result, sides.source, true)
	if outcome.state == workspaceHandoffUnknown {
		return false, nil
	}
	if row.State != workspaceHandoffStarting && row.State != workspaceHandoffUnknown {
		return true, nil
	}
	_, err = h.settleWorkspaceAtomicMoveProof(settle, runtime, workspaceAtomicMoveSettlement{
		row: row, outcome: outcome, receipt: receipt, admission: workspaceHandoffAdmission{key: key, sides: sides},
	})
	return err == nil, err
}

func (h *Handler) settleWorkspaceAtomicMoveProof(ctx context.Context, runtime db.AgentRuntime, input workspaceAtomicMoveSettlement) (db.WorkspaceHandoff, error) {
	row, sides := input.row, input.admission.sides
	// The authorized owner at admission defines the stored filesystem scope.
	runtime.OwnerID = row.ActorID
	source, err := h.workspaceAtomicMoveReportDirectory(ctx, runtime, row, sides.source, "source")
	if err != nil {
		return row, err
	}
	destination, err := h.workspaceAtomicMoveReportDirectory(ctx, runtime, row, sides.destination, "destination")
	if err != nil {
		return row, err
	}
	input.admission.localMove = &workspaceHandoffFileDirectories{source: source, destination: destination}
	return h.settleWorkspaceAtomicMove(ctx, input)
}

func (h *Handler) workspaceAtomicMoveReportDirectory(ctx context.Context, runtime db.AgentRuntime, row db.WorkspaceHandoff, side workspaceHandoffBinding, name string) (workspaceFileDirectory, error) {
	records, err := h.Queries.ListWorkspaceFileOperationsByActorCommand(ctx, db.ListWorkspaceFileOperationsByActorCommandParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, CommandID: workspaceAtomicMoveCommandID(row, name),
	})
	if err != nil {
		return workspaceFileDirectory{}, err
	}
	var binding DocumentCommentResource
	if len(records) != 1 || records[0].RequestHash != row.RequestHash || records[0].DirectoryKey != side.DirectoryKey ||
		json.Unmarshal(records[0].BindingRef, &binding) != nil || binding.RuntimeID != side.Endpoint.RuntimeID {
		return workspaceFileDirectory{}, errWorkspaceFileCommandMismatch
	}
	directory := newWorkspaceFileDirectory(runtime, binding)
	if directory.key != side.DirectoryKey || directory.physicalKey != records[0].PhysicalKey || directory.hostKey != records[0].HostKey {
		return workspaceFileDirectory{}, errWorkspaceFileCommandMismatch
	}
	return directory, nil
}
