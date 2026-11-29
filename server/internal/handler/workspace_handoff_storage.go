package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	workspaceHandoffStarting  = "starting"
	workspaceHandoffReceiving = "receiving"
	workspaceHandoffCopied    = "copied"
	workspaceHandoffFailed    = "failed"
	workspaceHandoffCanceled  = "canceled"
	workspaceHandoffUnknown   = "unknown"
)

type workspaceHandoffAdmission struct {
	key             db.GetWorkspaceHandoffParams
	hash            string
	sides           workspaceHandoffSides
	localMove       *workspaceHandoffFileDirectories
	atomicMoveToken string
}

func (h *Handler) admitWorkspaceHandoff(ctx context.Context, input workspaceHandoffAdmission) (db.WorkspaceHandoff, bool, error) {
	source, err := json.Marshal(input.sides.source)
	if err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	destination, err := json.Marshal(input.sides.destination)
	if err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	if _, err := q.LockWorkspaceForChatSessionCreate(ctx, input.key.WorkspaceID); err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	row, err := q.AdmitWorkspaceHandoff(ctx, db.AdmitWorkspaceHandoffParams{
		WorkspaceID: input.key.WorkspaceID, ActorID: input.key.ActorID, ID: input.key.ID,
		RequestHash: input.hash, SourceBinding: source, DestinationBinding: destination,
		ExpiresAt: handoffDeadline(time.Now().Add(workspaceHandoffSetupTTL)),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		row, err = q.GetWorkspaceHandoff(ctx, input.key)
		return row, false, err
	}
	if err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	if input.localMove != nil {
		if err := reserveWorkspaceAtomicMove(ctx, q, row, input); err != nil {
			return db.WorkspaceHandoff{}, false, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return db.WorkspaceHandoff{}, false, err
	}
	return row, true, nil
}

func handoffDeadline(at time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: at, Valid: true}
}

type workspaceHandoffOutcome struct {
	state, code string
}

func (h *Handler) settleWorkspaceHandoffReceipt(ctx context.Context, row db.WorkspaceHandoff, outcome workspaceHandoffOutcome) (db.WorkspaceHandoff, error) {
	// The target has reported a terminal disk result. Retain it even if the last status reader disconnects.
	settle, stop := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer stop()
	return h.settleWorkspaceHandoff(settle, row, outcome)
}

func (h *Handler) settleWorkspaceHandoff(ctx context.Context, row db.WorkspaceHandoff, outcome workspaceHandoffOutcome) (db.WorkspaceHandoff, error) {
	settled, err := h.Queries.SettleWorkspaceHandoff(ctx, db.SettleWorkspaceHandoffParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID,
		State: outcome.state, ErrorCode: outcome.code, PreviousState: row.State,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return h.Queries.GetWorkspaceHandoff(ctx, db.GetWorkspaceHandoffParams{WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID})
	}
	return settled, err
}

func (h *Handler) respondWorkspaceHandoffReplay(w http.ResponseWriter, r *http.Request, row db.WorkspaceHandoff, fingerprint string, err error) {
	if err != nil {
		writeWorkspaceHandoffResponse(w, row, err)
		return
	}
	if _, git := gitHandoffStoredSides(row); git {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_id_reused", "handoff ID belongs to another request")
		return
	}
	sides, ok := h.reauthorizeWorkspaceHandoff(w, r, row, false)
	if !ok {
		return
	}
	if row.RequestHash != fingerprint {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_id_reused", "handoff ID belongs to another copy request")
		return
	}
	if sides.sameDaemon() {
		row, err = h.syncWorkspaceLocalHandoff(r.Context(), row)
	}
	writeWorkspaceHandoffResponse(w, row, err)
}

func writeWorkspaceHandoffResponse(w http.ResponseWriter, row db.WorkspaceHandoff, err error) {
	writeWorkspaceHandoffStatus(w, row, err, protocol.WorkspaceTransferProgress{})
}

func writeWorkspaceHandoffStatus(w http.ResponseWriter, row db.WorkspaceHandoff, err error, progress protocol.WorkspaceTransferProgress) {
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "workspace handoff not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "workspace handoff status unavailable")
		return
	}
	status := http.StatusOK
	switch row.State {
	case workspaceHandoffStarting, workspaceHandoffReceiving:
		status = http.StatusAccepted
	}
	response := workspaceHandoffResponse{ID: uuidToString(row.ID), State: row.State, Error: row.ErrorCode}
	if row.State == workspaceHandoffReceiving && progress.Valid() {
		response.Progress = &progress
	}
	if row.State == workspaceHandoffCopied {
		var destination workspaceHandoffMoveMetadata
		if json.Unmarshal(row.DestinationBinding, &destination) == nil {
			response.Result = destination.LocalReceipt
			switch destination.MoveState {
			case workspaceHandoffMoved:
				response.State = workspaceHandoffMoved
			case workspaceHandoffUnknown:
				response.State, response.Error = workspaceHandoffUnknown, "workspace_handoff_source_unconfirmed"
			}
		}
	}
	writeJSON(w, status, response)
}
