package workspacefiles

import (
	"context"
	"crypto/sha256"
	"errors"
	"hash"
	"io"
	"os"
)

var ErrHandoffIntegrity = errors.New("workspace handoff content differs from its size or SHA-256")

type HandoffFileManifest struct {
	Bytes  int64
	SHA256 [sha256.Size]byte
}

type handoffFileWriter struct {
	expected HandoffFileManifest
	file     *os.File
	digest   hash.Hash
	size     int64
	failure  error
}

// OpenHandoffFile prepares a private writer for a bounded incoming file.
func OpenHandoffFile(ctx context.Context, destination HandoffPath, expected HandoffFileManifest) (*StagedHandoff, error) {
	if expected.Bytes < 0 {
		return nil, ErrHandoffIntegrity
	}
	stage, err := newStagedHandoff(ctx, destination)
	if err != nil {
		return nil, err
	}
	file, err := stage.root.OpenFile(handoffPayload, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, errors.Join(err, stage.Close())
	}
	stage.receive = &handoffFileWriter{expected: expected, file: file, digest: sha256.New()}
	return stage, nil
}

func (s *StagedHandoff) Write(data []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.receive == nil {
		return 0, ErrHandoffClosed
	}
	w := s.receive
	if w.failure != nil {
		return 0, w.failure
	}
	if int64(len(data)) > w.expected.Bytes-w.size {
		w.failure = ErrHandoffIntegrity
		return 0, w.failure
	}
	n, err := w.file.Write(data)
	// hash.Hash.Write is specified to accept each byte and return no error.
	w.digest.Write(data[:n])
	w.size += int64(n)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	w.failure = err
	return n, err
}

func (w *handoffFileWriter) finish() (HandoffResult, error) {
	if w.failure != nil {
		return HandoffResult{}, w.failure
	}
	result := HandoffResult{Bytes: w.size, SHA256: [sha256.Size]byte(w.digest.Sum(nil))}
	if result.Bytes != w.expected.Bytes || result.SHA256 != w.expected.SHA256 {
		return HandoffResult{}, ErrHandoffIntegrity
	}
	err := errors.Join(w.file.Sync(), w.file.Close())
	w.file = nil
	if err != nil {
		return HandoffResult{}, err
	}
	return result, nil
}
