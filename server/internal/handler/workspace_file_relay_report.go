package handler

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/redis/go-redis/v9"
)

const workspaceFileRelayIDPrefix = "workspace-file-"

// A claimed mutation can outlive the API process that was waiting on Redis.
// Settle the authorized result before acknowledging the runtime's report.
func (h *Handler) settleSharedWorkspaceFileReport(ctx context.Context, runtime db.AgentRuntime, id string, result protocol.LocalReviewResult) error {
	admissionID, ok := strings.CutPrefix(id, workspaceFileRelayIDPrefix)
	if !ok {
		return nil
	}
	operationID, err := util.ParseUUID(admissionID)
	if err != nil {
		return nil
	}
	// Ambiguous effects must remain protected by the pending admission.
	if result.EffectsUnknown || (result.Error != "" && (!result.FileOperationRejected || len(result.Page) != 0)) {
		return nil
	}
	signals := h.localReviewRelay.signals
	key := workspaceSignalKeys(uuidToString(runtime.WorkspaceID), uuidToString(runtime.ID), id)[1]
	probe, stop := context.WithTimeout(ctx, localReviewSignalRedisIO)
	kind, err := workspaceSignalMetadataKind.Run(probe, signals.redis, []string{key}, result.ClaimToken).Text()
	stop()
	if errors.Is(err, redis.Nil) {
		return nil
	}
	if err != nil || kind != string(sharedFileOperation) {
		return err
	}

	settlement, finish := context.WithTimeout(context.WithoutCancel(ctx), workspaceFileReceiptTimeout)
	defer finish()
	record, err := h.Queries.GetWorkspaceFileOperation(settlement, db.GetWorkspaceFileOperationParams{
		WorkspaceID: runtime.WorkspaceID, ID: operationID,
	})
	if err != nil || record.State != "pending" {
		return err
	}
	var binding DocumentCommentResource
	var operation protocol.WorkspaceFileOperation
	if !record.DispatchStarted || json.Unmarshal(record.BindingRef, &binding) != nil ||
		unmarshalWorkspaceFileOperation(record.Operation, &operation) != nil ||
		binding.RuntimeID != uuidToString(runtime.ID) || operation.Content != "" {
		return errWorkspaceFileCommandMismatch
	}
	directory := newWorkspaceFileDirectory(runtime, binding)
	if directory.key != record.DirectoryKey || directory.hostKey != record.HostKey ||
		directory.physicalKey != record.PhysicalKey || directory.root != record.RootPath {
		return errWorkspaceFileCommandMismatch
	}
	mutation := workspaceFileMutation{directory: directory, admission: record, command: protocol.LocalReviewCommand{
		Action: "file_operation", CommandID: record.CommandID, FileOperationID: admissionID, FileOperation: &operation,
	}}
	receipt := protocol.LocalReviewResult{
		Error: result.Error, FileOperationRejected: result.FileOperationRejected,
		FileOperationDestinationExists: result.FileOperationDestinationExists,
	}
	if result.Error == "" {
		if len(result.Page) > maxSharedMetadataBytes || setSharedMetadata(sharedFileOperation, &receipt, &result) != nil {
			return nil
		}
	}
	_, err = h.completeWorkspaceFileOperation(settlement, mutation, receipt)
	if errors.Is(err, protocol.ErrInvalidWorkspaceFileReceipt) {
		return nil
	}
	return err
}
