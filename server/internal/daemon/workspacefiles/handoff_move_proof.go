package workspacefiles

import (
	"errors"
	"os"
	"path"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type HandoffMoveProof struct {
	SourceParent, DestinationParent, Entry handoffEntryIdentity
	Bytes                                  int64
}

func prepareHandoffMoveProof(source, destination *os.Root, from, to string, bytes int64) (HandoffMoveProof, error) {
	if _, err := destination.Lstat(to); err == nil {
		return HandoffMoveProof{}, os.ErrExist
	} else if !errors.Is(err, os.ErrNotExist) {
		return HandoffMoveProof{}, err
	}
	sourceID, sourceOK := readHandoffEntryIdentity(source, ".")
	destinationID, destinationOK := readHandoffEntryIdentity(destination, ".")
	entryID, entryOK := readHandoffEntryIdentity(source, from)
	if !sourceOK || !destinationOK || !entryOK {
		return HandoffMoveProof{}, ErrHandoffAtomicMoveUnavailable
	}
	return HandoffMoveProof{SourceParent: sourceID, DestinationParent: destinationID, Entry: entryID, Bytes: bytes}, nil
}

type HandoffMovePaths struct {
	Source, Destination HandoffPath
}

// ConfirmHandoffMove checks that the original object left its source and is
// present at the recorded destination, under the same opened parents.
func ConfirmHandoffMove(paths HandoffMovePaths, proof HandoffMoveProof) (HandoffResult, bool) {
	if proof.Bytes < 0 || !protocol.ValidWorkspaceOperationPath(paths.Source.Path) || !protocol.ValidWorkspaceOperationPath(paths.Destination.Path) {
		return HandoffResult{}, false
	}
	source, err := openHandoffParent(paths.Source)
	if err != nil {
		return HandoffResult{}, false
	}
	defer source.Close()
	destination, err := openHandoffParent(paths.Destination)
	if err != nil {
		return HandoffResult{}, false
	}
	defer destination.Close()
	sourceID, sourceOK := readHandoffEntryIdentity(source, ".")
	destinationID, destinationOK := readHandoffEntryIdentity(destination, ".")
	if !sourceOK || !destinationOK || sourceID != proof.SourceParent || destinationID != proof.DestinationParent {
		return HandoffResult{}, false
	}
	if _, err := source.Lstat(path.Base(paths.Source.Path)); !errors.Is(err, os.ErrNotExist) {
		return HandoffResult{}, false
	}
	entry, ok := readHandoffEntryIdentity(destination, path.Base(paths.Destination.Path))
	if !ok || entry != proof.Entry || syncHandoffDirectory(source) != nil || syncHandoffDirectory(destination) != nil {
		return HandoffResult{}, false
	}
	return HandoffResult{Bytes: proof.Bytes, Directory: entry.Directory}, true
}
