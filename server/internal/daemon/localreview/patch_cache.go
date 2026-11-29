package localreview

import "sync"

const reviewMemoCapacity = 256

type patchMemoKey struct {
	Root, OldMode, NewMode string
	Old, New               BlobRef
	HasOld, HasNew         bool
}

// This process-local index holds trusted cache references. Disk blobs retain
// the task cache's quota and GC policy.
type reviewMemo[K comparable, V any] struct {
	mu      sync.Mutex
	entries map[K]V
	order   []K
}

var generatedPatches reviewMemo[patchMemoKey, BlobRef]

func (s *BlobStore) patchKey(file VersionFile) patchMemoKey {
	key := patchMemoKey{Root: s.root.Name(), OldMode: file.OldMode, NewMode: file.NewMode, HasOld: file.Old != nil, HasNew: file.New != nil}
	if file.Old != nil {
		key.Old = *file.Old
	}
	if file.New != nil {
		key.New = *file.New
	}
	return key
}

func (memo *reviewMemo[K, V]) get(key K) (V, bool) {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	blob, ok := memo.entries[key]
	return blob, ok
}

func (memo *reviewMemo[K, V]) put(key K, value V) {
	memo.mu.Lock()
	defer memo.mu.Unlock()
	if memo.entries == nil {
		memo.entries = make(map[K]V)
	}
	if _, exists := memo.entries[key]; !exists {
		if len(memo.order) == reviewMemoCapacity {
			delete(memo.entries, memo.order[0])
			memo.order = memo.order[1:]
		}
		memo.order = append(memo.order, key)
	}
	memo.entries[key] = value
}
