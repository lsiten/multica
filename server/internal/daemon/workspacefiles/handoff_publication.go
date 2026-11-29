package workspacefiles

import (
	"errors"
	"os"
	"path"
	"strings"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// HandoffPublicationProof identifies the parent and payload across an anchored rename.
type HandoffPublicationProof struct {
	Parent        handoffEntryIdentity
	Entry         handoffEntryIdentity
	Stage         string
	StageIdentity handoffEntryIdentity
}

// HandoffStagingProof identifies the private stage created for one destination.
type HandoffStagingProof struct {
	Parent        handoffEntryIdentity
	Stage         string
	StageIdentity handoffEntryIdentity
}

func (p HandoffPublicationProof) stagingProof() HandoffStagingProof {
	return HandoffStagingProof{Parent: p.Parent, Stage: p.Stage, StageIdentity: p.StageIdentity}
}

type handoffEntryIdentity struct {
	Device    uint64
	Inode     uint64
	BirthSec  int64
	BirthNsec int64
	Directory bool
}

func readHandoffEntryIdentity(root *os.Root, name string) (handoffEntryIdentity, bool) {
	before, err := root.Lstat(name)
	if err != nil || (!before.IsDir() && !before.Mode().IsRegular()) {
		return handoffEntryIdentity{}, false
	}
	file, err := root.OpenFile(name, os.O_RDONLY|handoffSourceOpenFlags, 0)
	if err != nil {
		return handoffEntryIdentity{}, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !os.SameFile(before, info) {
		return handoffEntryIdentity{}, false
	}
	identity := handoffFileIdentity(file, info)
	identity.Directory = info.IsDir()
	return identity, identity.Inode != 0 && identity.BirthSec > 0 && identity.BirthNsec > 0
}

// ConfirmHandoffPublication verifies the original objects without reading payload content.
func ConfirmHandoffPublication(destination HandoffPath, proof HandoffPublicationProof) bool {
	parent := openHandoffStagingParent(destination, proof.stagingProof())
	if parent == nil {
		return false
	}
	defer parent.Close()
	entry, ok := readHandoffEntryIdentity(parent, path.Base(destination.Path))
	if !ok || entry != proof.Entry {
		return false
	}
	stage, err := openHandoffParent(HandoffPath{Root: parent, Path: path.Join(protocol.WorkspaceHandoffStagingNamespace, proof.Stage, handoffPayload)})
	if err == nil {
		defer stage.Close()
		_, err = stage.Lstat(handoffPayload)
	}
	return errors.Is(err, os.ErrNotExist) && syncHandoffDirectory(parent) == nil
}

// DiscardEmptyHandoffStage removes only the original empty stage, or confirms it is gone.
func DiscardEmptyHandoffStage(destination HandoffPath, proof HandoffStagingProof) bool {
	parent := openHandoffStagingParent(destination, proof)
	if parent == nil {
		return false
	}
	defer parent.Close()
	stages, err := openHandoffParent(HandoffPath{Root: parent, Path: path.Join(protocol.WorkspaceHandoffStagingNamespace, proof.Stage)})
	if err != nil {
		return errors.Is(err, os.ErrNotExist)
	}
	defer stages.Close()
	if _, err := stages.Lstat(proof.Stage); errors.Is(err, os.ErrNotExist) {
		return true
	}
	identity, ok := readHandoffEntryIdentity(stages, proof.Stage)
	return ok && identity == proof.StageIdentity && stages.Remove(proof.Stage) == nil && syncHandoffDirectory(stages) == nil
}

// DiscardInterruptedHandoff removes a verified payload that never left its private stage.
// The caller must hold the destination mutation lock and establish that the original receiver is gone.
func DiscardInterruptedHandoff(destination HandoffPath, proof HandoffPublicationProof) bool {
	parent := openHandoffStagingParent(destination, proof.stagingProof())
	if parent == nil {
		return false
	}
	defer parent.Close()
	name := path.Base(destination.Path)
	if entry, ok := readHandoffEntryIdentity(parent, name); ok {
		if entry == proof.Entry {
			return false
		}
	} else if _, err := parent.Lstat(name); !errors.Is(err, os.ErrNotExist) {
		return false
	}
	return discardHandoffStage(parent, proof.stagingProof(), &proof.Entry)
}

// DiscardUnpublishedHandoffStage removes the original receive stage. The caller
// must verify that its receiver is gone and no publication record was written.
func DiscardUnpublishedHandoffStage(destination HandoffPath, proof HandoffStagingProof) bool {
	parent := openHandoffStagingParent(destination, proof)
	if parent == nil {
		return false
	}
	defer parent.Close()
	return discardHandoffStage(parent, proof, nil)
}

func discardHandoffStage(parent *os.Root, proof HandoffStagingProof, expected *handoffEntryIdentity) bool {
	stages, err := openHandoffParent(HandoffPath{Root: parent, Path: path.Join(protocol.WorkspaceHandoffStagingNamespace, proof.Stage)})
	if err != nil {
		return false
	}
	defer stages.Close()
	stage, err := openHandoffDirectory(stages, proof.Stage)
	if err != nil {
		return false
	}
	defer stage.Close()
	stageID, ok := readHandoffEntryIdentity(stage, ".")
	if !ok || stageID != proof.StageIdentity {
		return false
	}
	if expected != nil {
		entry, ok := readHandoffEntryIdentity(stage, handoffPayload)
		if !ok || entry != *expected {
			return false
		}
	}
	if stage.RemoveAll(handoffPayload) != nil {
		return false
	}
	current, ok := readHandoffEntryIdentity(stages, proof.Stage)
	return ok && current == stageID && stages.Remove(proof.Stage) == nil && syncHandoffDirectory(stages) == nil
}

func openHandoffStagingParent(destination HandoffPath, proof HandoffStagingProof) *os.Root {
	if !protocol.ValidWorkspaceOperationPath(destination.Path) ||
		!strings.HasPrefix(proof.Stage, "handoff-") || path.Base(proof.Stage) != proof.Stage {
		return nil
	}
	parent, err := openHandoffParent(destination)
	if err != nil {
		return nil
	}
	parentIdentity, ok := readHandoffEntryIdentity(parent, ".")
	if !ok || parentIdentity != proof.Parent {
		parent.Close()
		return nil
	}
	return parent
}
