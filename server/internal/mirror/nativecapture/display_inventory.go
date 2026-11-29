package nativecapture

import (
	"errors"
	"sync"
)

var errDisplayReconfiguring = errors.New("display_reconfiguring")

// displayInventory shares a read-only snapshot across catalog queries and streams.
type displayInventory struct {
	state     func() uint64
	enumerate func() ([]Display, error)

	mu       sync.Mutex
	revision uint64
	loaded   bool
	displays []Display
}

func (i *displayInventory) current() ([]Display, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	revision := i.state()
	if revision&1 != 0 {
		return nil, errDisplayReconfiguring
	}
	if i.loaded && i.revision == revision {
		return i.displays, nil
	}
	displays, err := i.enumerate()
	if err != nil {
		return nil, err
	}
	if i.state() != revision {
		return nil, errDisplayReconfiguring
	}
	i.revision, i.displays, i.loaded = revision, displays, true
	return displays, nil
}
