package runtimeproc

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"time"
)

const ManagedEntrypoint = "internal-managed-runtime-service"

// RunManaged takes ownership of the private startup pipe. The message ends at
// the first newline, and EOF signals the loss of the launching process.
func RunManaged(ctx context.Context, input io.ReadCloser, build string, serve func(context.Context, Bootstrap) error) error {
	defer input.Close()
	reader := bufio.NewReader(input)
	var frame []byte
	for {
		part, err := reader.ReadSlice('\n')
		if len(frame)+len(part) > maxBody+1 {
			return errors.New("bootstrap exceeds limit")
		}
		frame = append(frame, part...)
		if err == nil {
			break
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return fmt.Errorf("read managed runtime bootstrap: %w", err)
		}
	}
	bootstrap, err := decodeBootstrap(frame, build)
	if err != nil {
		return err
	}

	life, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		// A second message is invalid and ends ownership, just like EOF.
		_, _ = reader.ReadByte()
		cancel()
	}()
	return serve(life, bootstrap)
}

// WaitForOwnerRelease observes the lock without changing ownership or receipts.
func WaitForOwnerRelease(ctx context.Context, root string, scope Scope) error {
	dir, err := prepareDirectory(root, scope)
	if err != nil {
		return err
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("wait for runtime owner to exit: %w", err)
		}
		lock, err := lockFile(filepath.Join(dir, "owner.lock"))
		if err == nil {
			return lock.Close()
		}
		if !ownerLockContended(err) {
			return fmt.Errorf("check runtime owner lock: %w", err)
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}
