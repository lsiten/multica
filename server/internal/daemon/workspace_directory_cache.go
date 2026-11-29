package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"slices"
	"sync"
	"time"

	"golang.org/x/sync/semaphore"
)

const (
	workspaceDirectoryCacheSlots      = 8
	workspaceDirectoryCacheEntryBytes = 2 << 20
	workspaceDirectoryCacheTTL        = 30 * time.Second
	workspaceDirectoryParallelScans   = 2
)

// Retain names only so every page still reads current size, type, and symlink status.
type workspaceDirectoryCache struct {
	mu        sync.Mutex
	scans     map[workspaceDirectoryLocation]*workspaceDirectoryScan
	budget    *semaphore.Weighted
	snapshots [workspaceDirectoryCacheSlots]workspaceDirectorySnapshot
	nextSlot  int
}

type workspaceDirectoryScan struct {
	lock  contextLock
	users int
}

type workspaceDirectorySnapshot struct {
	location       workspaceDirectoryLocation
	revision       os.FileInfo
	changeIdentity string
	listing        workspaceDirectoryListing
	expires        time.Time
}

type workspaceDirectoryListing struct {
	names    []string
	revision string
}

func (c *workspaceDirectoryCache) readNames(ctx context.Context, location workspaceDirectoryLocation, directory *os.File, offset int, now time.Time) (workspaceDirectoryListing, error) {
	if err := ctx.Err(); err != nil {
		return workspaceDirectoryListing{}, err
	}
	cacheable := location.caller.actorID != "" && location.caller.runtimeID != "" &&
		location.workspace != "" && (location.caller.taskID != "" || location.resource != "")
	if cacheable {
		info, err := directory.Stat()
		if err != nil {
			return workspaceDirectoryListing{}, err
		}
		identity, hasChangeTime := workspaceFileChangeIdentity(directory, info)
		if offset > 0 || hasChangeTime {
			if listing, ok := c.cachedListing(location, info, identity, now); ok {
				return listing, nil
			}
		}
	}
	releaseScope, err := c.lockDirectoryScan(ctx, location)
	if err != nil {
		return workspaceDirectoryListing{}, err
	}
	defer releaseScope()
	revision, err := directory.Stat()
	if err != nil {
		return workspaceDirectoryListing{}, err
	}
	var changeIdentity string
	var snapshot workspaceDirectorySnapshot
	if cacheable {
		var hasChangeTime bool
		changeIdentity, hasChangeTime = workspaceFileChangeIdentity(directory, revision)
		if offset > 0 || hasChangeTime {
			if listing, ok := c.cachedListing(location, revision, changeIdentity, now); ok {
				return listing, nil
			}
		}
		defer func() { c.recordListing(location, snapshot) }()
	}
	budget := c.scanBudget()
	if err := budget.Acquire(ctx, 1); err != nil {
		return workspaceDirectoryListing{}, err
	}
	defer budget.Release(1)
	names, err := directory.Readdirnames(-1)
	if err != nil {
		return workspaceDirectoryListing{}, err
	}
	slices.Sort(names)
	hash := sha256.New()
	nameBytes := make([]byte, 0, 256)
	for _, name := range names {
		nameBytes = append(nameBytes[:0], name...)
		nameBytes = append(nameBytes, 0)
		_, _ = hash.Write(nameBytes)
	}
	listing := workspaceDirectoryListing{names: names, revision: hex.EncodeToString(hash.Sum(nil))}
	if cacheable && workspaceDirectoryNamesFit(names) {
		after, err := directory.Stat()
		if err != nil {
			return workspaceDirectoryListing{}, err
		}
		afterIdentity, _ := workspaceFileChangeIdentity(directory, after)
		if sameWorkspaceDirectoryRevision(revision, after) && changeIdentity == afterIdentity {
			snapshot = workspaceDirectorySnapshot{
				location: location, revision: after, changeIdentity: changeIdentity, listing: listing, expires: now.Add(workspaceDirectoryCacheTTL),
			}
		}
	}
	return listing, nil
}

func (c *workspaceDirectoryCache) cachedListing(location workspaceDirectoryLocation, revision os.FileInfo, changeIdentity string, now time.Time) (workspaceDirectoryListing, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, snapshot := range c.snapshots {
		if snapshot.revision != nil && snapshot.location == location && now.Before(snapshot.expires) &&
			changeIdentity == snapshot.changeIdentity && sameWorkspaceDirectoryRevision(revision, snapshot.revision) {
			return snapshot.listing, true
		}
	}
	return workspaceDirectoryListing{}, false
}

func (c *workspaceDirectoryCache) recordListing(location workspaceDirectoryLocation, replacement workspaceDirectorySnapshot) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, snapshot := range c.snapshots {
		if snapshot.revision != nil && snapshot.location == location {
			c.snapshots[i] = replacement
			return
		}
	}
	if replacement.revision != nil {
		c.snapshots[c.nextSlot] = replacement
		c.nextSlot = (c.nextSlot + 1) % len(c.snapshots)
	}
}

func (c *workspaceDirectoryCache) forgetListing(location workspaceDirectoryLocation, revision string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, snapshot := range c.snapshots {
		if snapshot.location == location && snapshot.listing.revision == revision {
			c.snapshots[i] = workspaceDirectorySnapshot{}
			return
		}
	}
}

func (c *workspaceDirectoryCache) scanBudget() *semaphore.Weighted {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.budget == nil {
		c.budget = semaphore.NewWeighted(workspaceDirectoryParallelScans)
	}
	return c.budget
}

func (c *workspaceDirectoryCache) lockDirectoryScan(ctx context.Context, location workspaceDirectoryLocation) (func(), error) {
	c.mu.Lock()
	if c.scans == nil {
		c.scans = make(map[workspaceDirectoryLocation]*workspaceDirectoryScan)
	}
	scan := c.scans[location]
	if scan == nil {
		scan = &workspaceDirectoryScan{}
		c.scans[location] = scan
	}
	scan.users++
	c.mu.Unlock()

	forget := func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		scan.users--
		if scan.users == 0 {
			delete(c.scans, location)
		}
	}
	if err := scan.lock.Lock(ctx); err != nil {
		forget()
		return nil, err
	}
	return func() {
		scan.lock.Unlock()
		forget()
	}, nil
}

func sameWorkspaceDirectoryRevision(a, b os.FileInfo) bool {
	return os.SameFile(a, b) && a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size() && a.Mode() == b.Mode()
}

func workspaceDirectoryNamesFit(names []string) bool {
	// Include the 64-bit string headers in the retained slice capacity.
	size := cap(names) * 16
	for _, name := range names {
		size += len(name)
		if size > workspaceDirectoryCacheEntryBytes {
			return false
		}
	}
	return true
}
