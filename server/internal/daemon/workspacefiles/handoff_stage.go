package workspacefiles

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"os"
	"path"
	"sync"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const handoffPayload = "payload"

var (
	ErrHandoffUnavailable   = errors.New("anchored file publication is unavailable on this platform")
	ErrHandoffClosed        = errors.New("workspace handoff stage is closed")
	ErrHandoffSourceChanged = errors.New("workspace handoff source changed while copying")
)

// HandoffPath identifies a slash-separated path in an already authorized root.
type HandoffPath struct {
	Root *os.Root
	Path string
}

// HandoffResult describes the published entry. SHA256 is set for regular files
// and for directory copies that request a canonical archive digest.
type HandoffResult struct {
	Directory bool
	Bytes     int64
	SHA256    [sha256.Size]byte
}

// StagedHandoff owns a private payload until Publish or Close.
type StagedHandoff struct {
	mu                    sync.Mutex
	destination           HandoffPath
	parent, stages, root  *os.Root
	parentInfo, stageInfo os.FileInfo
	stageName             string
	receive               *handoffFileWriter
	result                HandoffResult
	closed                bool
}

// SupportsHandoff reports availability of handle-relative no-replace publication.
func SupportsHandoff() bool {
	return handoffAnchoredPublication
}

func newStagedHandoff(ctx context.Context, destination HandoffPath) (_ *StagedHandoff, err error) {
	if !handoffAnchoredPublication {
		return nil, ErrHandoffUnavailable
	}
	if !protocol.ValidWorkspaceOperationPath(destination.Path) {
		return nil, protocol.ErrInvalidWorkspaceFileOperation
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	parent, err := openHandoffParent(destination)
	if err != nil {
		return nil, err
	}
	stage := &StagedHandoff{parent: parent, destination: destination}
	defer func() {
		if err != nil {
			err = errors.Join(err, stage.Close())
		}
	}()
	if _, err := parent.Lstat(path.Base(destination.Path)); err == nil {
		return nil, os.ErrExist
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	stage.parentInfo, err = parent.Stat(".")
	if err != nil {
		return nil, err
	}
	stage.stages, err = openHandoffStaging(parent)
	if err != nil {
		return nil, err
	}
	name := "handoff-" + rand.Text()
	if err := stage.stages.Mkdir(name, 0o700); err != nil {
		return nil, err
	}
	stage.stageName = name
	stage.root, err = openHandoffDirectory(stage.stages, name)
	if err != nil {
		return nil, err
	}
	stage.stageInfo, err = stage.root.Stat(".")
	if err != nil {
		return nil, err
	}
	return stage, nil
}

// Publish validates and syncs the staged file, then atomically publishes the
// payload at the requested name. A late collision leaves the target intact.
func (s *StagedHandoff) Publish(ctx context.Context) (HandoffResult, error) {
	return s.PublishWithProof(ctx, nil)
}

// StagingProof identifies the private stage before the incoming transfer starts.
func (s *StagedHandoff) StagingProof() (HandoffStagingProof, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return HandoffStagingProof{}, false
	}
	parent, parentOK := readHandoffEntryIdentity(s.parent, ".")
	stage, stageOK := readHandoffEntryIdentity(s.root, ".")
	return HandoffStagingProof{Parent: parent, Stage: s.stageName, StageIdentity: stage}, parentOK && stageOK
}

// PublishWithProof records the start of publication immediately before moving.
// If the filesystem cannot identify the payload, the recorder gets an empty proof.
func (s *StagedHandoff) PublishWithProof(ctx context.Context, record func(HandoffPublicationProof) error) (result HandoffResult, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return HandoffResult{}, ErrHandoffClosed
	}
	defer func() {
		if cleanupErr := s.close(); cleanupErr != nil {
			if err == nil {
				err = ErrOperationUnconfirmed
			}
			err = errors.Join(err, cleanupErr)
		}
	}()
	if err := ctx.Err(); err != nil {
		return HandoffResult{}, err
	}
	if s.receive != nil {
		s.result, err = s.receive.finish()
		if err != nil {
			return HandoffResult{}, err
		}
	}
	parent, err := openHandoffParent(s.destination)
	if err != nil {
		return HandoffResult{}, err
	}
	defer parent.Close()
	info, err := parent.Stat(".")
	if err != nil {
		return HandoffResult{}, err
	}
	if !os.SameFile(s.parentInfo, info) {
		return HandoffResult{}, ErrUnsupportedEntry
	}
	if record != nil {
		var proof HandoffPublicationProof
		parentID, parentOK := readHandoffEntryIdentity(parent, ".")
		payloadID, payloadOK := readHandoffEntryIdentity(s.root, handoffPayload)
		if parentOK && payloadOK {
			stageID, _ := readHandoffEntryIdentity(s.root, ".")
			proof = HandoffPublicationProof{Parent: parentID, Entry: payloadID, Stage: s.stageName, StageIdentity: stageID}
		}
		if err := record(proof); err != nil {
			return HandoffResult{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return HandoffResult{}, err
	}
	move := execenv.RootEntryMove{
		Source: s.root, SourceName: handoffPayload,
		Destination: parent, TargetName: path.Base(s.destination.Path),
	}
	if err := execenv.MoveRootEntryNoReplace(move); err != nil {
		return HandoffResult{}, err
	}
	if err := syncHandoffDirectory(parent); err != nil {
		return s.result, errors.Join(ErrOperationUnconfirmed, err)
	}
	return s.result, nil
}

// Close discards an unpublished payload. Calling Close again is safe.
func (s *StagedHandoff) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.close()
}

func (s *StagedHandoff) close() error {
	if s.closed {
		return nil
	}
	s.closed = true
	var err error
	if s.receive != nil && s.receive.file != nil {
		err = s.receive.file.Close()
	}
	if s.root != nil {
		err = errors.Join(err, s.root.RemoveAll(handoffPayload), s.root.Close())
	}
	if s.stageName != "" {
		// Remove the empty staging directory only if its name still refers to
		// the directory we created. Never recurse through a replaced name.
		info, statErr := s.stages.Lstat(s.stageName)
		switch {
		case errors.Is(statErr, os.ErrNotExist):
		case statErr != nil:
			err = errors.Join(err, statErr)
		case s.stageInfo != nil && !os.SameFile(s.stageInfo, info):
			err = errors.Join(err, ErrUnsupportedEntry)
		default:
			err = errors.Join(err, s.stages.Remove(s.stageName))
		}
	}
	if s.stages != nil {
		err = errors.Join(err, s.stages.Close())
	}
	return errors.Join(err, s.parent.Close())
}

func syncHandoffDirectory(root *os.Root) error {
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(directory.Sync(), directory.Close())
}
