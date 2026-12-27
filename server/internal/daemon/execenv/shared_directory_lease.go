package execenv

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type sharedDirectoryGuard struct {
	Pending  bool   `json:"pending,omitempty"`
	Path     string `json:"path"`
	Previous []byte `json:"previous,omitempty"`
	Existed  bool   `json:"existed"`
	Mode     uint32 `json:"mode"`
	Written  []byte `json:"written"`
}

// SharedDirectoryLease pins shared metadata across daemon processes. Each
// participant owns a kernel lock so a crashed process leaves no live lease.
type SharedDirectoryLease struct {
	path     string
	stateDir string
	name     string
	file     *os.File
	mu       sync.Mutex
	finished bool
	run      SharedWorktreeDelivery
}

func sharedDirectoryStateDir(path string) (string, error) {
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256([]byte(path))
	return filepath.Join(cache, "multica", "shared-directories", hex.EncodeToString(hash[:])), nil
}

type SharedDirectoryState uint8

const (
	SharedDirectoryIdle SharedDirectoryState = iota
	SharedDirectoryActive
	SharedDirectoryPendingFinish
	SharedDirectoryPendingDelivery
)

// SharedDirectoryUnsettled keeps live or not-yet-delivered work out of GC.
func SharedDirectoryUnsettled(ctx context.Context, path string) (bool, error) {
	state, err := SharedDirectoryCleanupState(ctx, path, false)
	return state != SharedDirectoryIdle || err != nil, err
}

// SharedDirectoryCleanupState checks the same fences for storage previews and
// deletion. A preview never creates lock files or reaps crashed participants.
func SharedDirectoryCleanupState(ctx context.Context, path string, dryRun bool) (SharedDirectoryState, error) {
	canonical, err := filepath.EvalSymlinks(path)
	if errors.Is(err, os.ErrNotExist) {
		return SharedDirectoryIdle, nil
	}
	if err != nil {
		return SharedDirectoryIdle, err
	}
	dir, err := sharedDirectoryStateDir(canonical)
	if err != nil {
		return SharedDirectoryIdle, err
	}
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return SharedDirectoryIdle, nil
	} else if err != nil {
		return SharedDirectoryIdle, err
	}
	var unlock func()
	if dryRun {
		file, err := os.OpenFile(filepath.Join(dir, "metadata.lock"), os.O_RDWR, 0)
		if err != nil {
			return SharedDirectoryIdle, err
		}
		locked, err := lockFileExclusiveNonBlocking(file)
		if err != nil || !locked {
			file.Close()
			return SharedDirectoryActive, err
		}
		unlock = func() { releaseLockFile(file) }
	} else {
		unlock, err = lockSharedDirectoryState(ctx, dir)
		if err != nil {
			return SharedDirectoryIdle, err
		}
	}
	defer unlock()
	if pending, err := pendingPhysicalFinish(dir); err != nil || pending {
		return SharedDirectoryPendingFinish, err
	}
	live, pending, err := scanSharedDirectoryUsers(dir, "", dryRun)
	if err != nil || live > 0 {
		return SharedDirectoryActive, err
	}
	if pending {
		return SharedDirectoryPendingDelivery, nil
	}
	return SharedDirectoryIdle, nil
}

func lockSharedDirectoryState(ctx context.Context, dir string) (func(), error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	file, err := openLockFile(filepath.Join(dir, "metadata.lock"))
	if err != nil {
		return nil, err
	}
	for {
		if err := ctx.Err(); err != nil {
			file.Close()
			return nil, err
		}
		locked, err := lockFileExclusiveNonBlocking(file)
		if err != nil {
			file.Close()
			return nil, err
		}
		if locked {
			return func() { releaseLockFile(file) }, nil
		}
		timer := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			file.Close()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func liveSharedDirectoryUsers(dir, exclude string) (int, error) {
	live, _, err := scanSharedDirectoryUsers(dir, exclude, false)
	return live, err
}

func scanSharedDirectoryUsers(dir, exclude string, dryRun bool) (live int, pending bool, err error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, false, err
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "delivery-") {
			pending = true
		}
		if !strings.HasPrefix(entry.Name(), "participant-") || entry.Name() == exclude {
			continue
		}
		if !entry.Type().IsRegular() {
			return 0, false, errors.New("invalid shared directory participant")
		}
		if _, err := os.Lstat(physicalFinishFile(dir, entry.Name())); err == nil {
			return 0, false, ErrPhysicalFinishPending
		} else if !errors.Is(err, os.ErrNotExist) {
			return 0, false, err
		}
		path := filepath.Join(dir, entry.Name())
		var file *os.File
		if dryRun {
			file, err = os.OpenFile(path, os.O_RDWR, 0)
		} else {
			file, err = openLockFile(path)
		}
		if err != nil {
			return 0, false, err
		}
		locked, err := lockFileExclusiveNonBlocking(file)
		if err != nil {
			file.Close()
			return 0, false, err
		}
		if !locked {
			live++
			file.Close()
			continue
		}
		if data, readErr := io.ReadAll(file); readErr != nil {
			releaseLockFile(file)
			return 0, false, readErr
		} else if len(data) > 0 {
			var receipt SharedWorktreeDelivery
			if err := json.Unmarshal(data, &receipt); err != nil {
				releaseLockFile(file)
				return 0, false, err
			}
			if receipt.TaskID != "" && receipt.Namespace != "" {
				pending = true
				if !dryRun {
					if err := preserveSharedWorktreeReceipt(dir, receipt); err != nil {
						releaseLockFile(file)
						return 0, false, err
					}
				}
			}
		}
		releaseLockFile(file)
		if dryRun {
			continue
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return 0, false, err
		}
	}
	return live, pending, nil
}

func restoreSharedDirectoryGuard(dir string) error {
	file := filepath.Join(dir, "guard.json")
	data, err := os.ReadFile(file)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var guard sharedDirectoryGuard
	if err := json.Unmarshal(data, &guard); err != nil {
		return err
	}
	if guard.Pending {
		return os.Remove(file)
	}
	marker := filepath.Join(guard.Path, TaskContextMarkerRelPath)
	if info, err := os.Lstat(filepath.Dir(marker)); err == nil && (!info.IsDir() || info.Mode()&os.ModeSymlink != 0) {
		return errors.New("shared task marker directory changed")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info, err := os.Lstat(marker); err == nil && !info.Mode().IsRegular() {
		return errors.New("shared task marker changed to a non-regular file")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	current, err := os.ReadFile(marker)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if bytes.Equal(current, guard.Written) {
		if guard.Existed {
			if err := writeFileAtomic(marker, guard.Previous, os.FileMode(guard.Mode)); err != nil {
				return err
			}
		} else {
			if err := os.Remove(marker); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			// Remove only an empty directory; user-created files remain intact.
			_ = os.Remove(filepath.Dir(marker))
		}
	}
	return os.Remove(file)
}

// UseSharedDirectory installs a task-neutral CLI guard and joins its shared
// lifecycle. Setup and final settlement are serialized; file edits are not.
func UseSharedDirectory(ctx context.Context, path string) (*SharedDirectoryLease, error) {
	return useSharedDirectory(ctx, path, true)
}

// ReserveSharedDirectoryPreparation pins a source without changing its Git
// worktree while the service validates and snapshots it. Joining the published
// result with UseSharedDirectory activates the task-neutral marker afterwards.
func ReserveSharedDirectoryPreparation(ctx context.Context, path string) (*SharedDirectoryLease, error) {
	return useSharedDirectory(ctx, path, false)
}

func useSharedDirectory(ctx context.Context, path string, installGuard bool) (*SharedDirectoryLease, error) {
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	if info, err := os.Lstat(filepath.Join(canonical, ".multica")); err == nil && (!info.IsDir() || info.Mode()&os.ModeSymlink != 0) {
		return nil, errors.New("shared task marker directory is not a regular directory")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	dir, err := sharedDirectoryStateDir(canonical)
	if err != nil {
		return nil, err
	}
	admit, err := lockSharedDirectoryState(ctx, filepath.Join(filepath.Dir(dir), ".admission"))
	if err != nil {
		return nil, err
	}
	defer admit()
	if info, err := os.Stat(canonical); err != nil || !info.IsDir() {
		return nil, errors.New("shared directory disappeared before lease admission")
	}
	unlock, err := lockSharedDirectoryState(ctx, dir)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if pending, err := pendingPhysicalFinish(dir); err != nil {
		return nil, err
	} else if pending {
		return nil, ErrPhysicalFinishPending
	}
	live, err := liveSharedDirectoryUsers(dir, "")
	if err != nil {
		return nil, err
	}
	pendingGuard := false
	if live == 0 {
		if err := restoreSharedDirectoryGuard(dir); err != nil {
			return nil, err
		}
	} else {
		data, err := os.ReadFile(filepath.Join(dir, "guard.json"))
		if err != nil {
			return nil, err
		}
		var guard sharedDirectoryGuard
		if err = json.Unmarshal(data, &guard); err != nil {
			return nil, err
		}
		if guard.Path != canonical {
			return nil, errors.New("shared directory guard scope changed")
		}
		pendingGuard = guard.Pending
	}
	if live == 0 || installGuard && pendingGuard {
		marker := filepath.Join(canonical, TaskContextMarkerRelPath)
		previous, err := os.ReadFile(marker)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		guard := sharedDirectoryGuard{Path: canonical, Previous: previous, Existed: err == nil, Mode: 0644, Pending: !installGuard}
		if guard.Existed {
			info, err := os.Lstat(marker)
			if err != nil || !info.Mode().IsRegular() {
				return nil, errors.New("invalid shared task guard")
			}
			var previousMarker taskContextMarkerFile
			if json.Unmarshal(previous, &previousMarker) != nil || previousMarker.ManagedBy != TaskContextMarkerManagedBy {
				return nil, errors.New("shared task guard is not daemon-owned")
			}
			guard.Mode = uint32(info.Mode().Perm())
		}
		guard.Written, err = json.MarshalIndent(taskContextMarkerFile{ManagedBy: TaskContextMarkerManagedBy}, "", "  ")
		if err != nil {
			return nil, err
		}
		data, err := json.Marshal(guard)
		if err != nil {
			return nil, err
		}
		if err := writeFileAtomic(filepath.Join(dir, "guard.json"), data, 0600); err != nil {
			return nil, err
		}
		if installGuard {
			if err := os.MkdirAll(filepath.Dir(marker), 0755); err != nil {
				return nil, err
			}
			if err := writeFileAtomic(marker, guard.Written, 0644); err != nil {
				return nil, err
			}
		}
	}
	name := "participant-" + rand.Text()
	file, err := openLockFile(filepath.Join(dir, name))
	if err != nil {
		return nil, err
	}
	locked, err := lockFileExclusiveNonBlocking(file)
	if err != nil {
		file.Close()
		return nil, fmt.Errorf("claim shared participant: %w", err)
	}
	if !locked {
		file.Close()
		return nil, errors.New("shared participant already claimed")
	}
	return &SharedDirectoryLease{path: canonical, stateDir: dir, name: name, file: file}, nil
}

// Finish executes settlement while admissions are paused. last is true only
// after every other process has released its participant. It is idempotent.
func (l *SharedDirectoryLease) Finish(ctx context.Context, settle func(last bool) error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.finished {
		return nil
	}
	// Failed settlement leaves the participant record replayable but must not
	// keep a kernel lock held after its execution has ended.
	defer func() {
		if !l.finished {
			releaseLockFile(l.file)
			l.finished = true
		}
	}()
	unlock, err := lockSharedDirectoryState(ctx, l.stateDir)
	if err != nil {
		return err
	}
	defer unlock()
	live, err := liveSharedDirectoryUsers(l.stateDir, l.name)
	if err != nil {
		return err
	}
	last := live == 0
	if err := preserveSharedWorktreeReceipt(l.stateDir, l.run); err != nil {
		return err
	}
	if last {
		if err := restoreSharedDirectoryGuard(l.stateDir); err != nil {
			return err
		}
	}
	if settle != nil {
		err = settle(last)
	}
	releaseLockFile(l.file)
	l.finished = true
	removeErr := os.Remove(filepath.Join(l.stateDir, l.name))
	if errors.Is(removeErr, os.ErrNotExist) {
		removeErr = nil
	}
	return errors.Join(err, removeErr)
}
