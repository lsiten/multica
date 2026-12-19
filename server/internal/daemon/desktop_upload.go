package daemon

import (
	"errors"
	"os"
	"path/filepath"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type desktopUpload struct {
	id, name, dir string
	size, written int64
	file          *os.File
}

func (c *agentDesktopControlSession) closeUploads() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.discardUpload()
}

func (c *agentDesktopControlSession) discardUpload() {
	if u := c.upload; u != nil {
		c.upload = nil
		_ = u.file.Close()
		_ = os.Remove(u.file.Name())
		_ = os.Remove(u.dir)
	}
}

// Each transfer has a private directory. Only a fully written file gets the chosen name.
func (c *agentDesktopControlSession) receiveFile(input protocol.AgentDesktopControlInput) error {
	if err := input.Validate(); err != nil {
		return err
	}
	u := input.Upload
	if u == nil || c.closed {
		return protocol.ErrInvalidMirrorContract
	}
	if input.Action == protocol.AgentDesktopControlCancelUpload {
		if c.upload != nil && c.upload.id == u.ID {
			c.discardUpload()
		}
		return nil
	}
	if c.upload == nil && u.Offset == 0 {
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		root := filepath.Join(home, "Downloads")
		if err := os.MkdirAll(root, 0700); err != nil {
			return err
		}
		dir, err := os.MkdirTemp(root, "Multica-")
		if err != nil {
			return err
		}
		file, err := os.CreateTemp(dir, ".partial-")
		if err != nil {
			_ = os.Remove(dir)
			return err
		}
		c.upload = &desktopUpload{id: u.ID, name: u.Name, size: u.Size, dir: dir, file: file}
	}
	current := c.upload
	if current == nil || u.ID != current.id || u.Name != current.name || u.Size != current.size || u.Offset != current.written {
		return errors.New("out of order desktop upload")
	}
	if _, err := current.file.Write(u.Data); err != nil {
		c.discardUpload()
		return err
	}
	current.written += int64(len(u.Data))
	if current.written != current.size {
		return nil
	}
	defer c.discardUpload()
	if err := current.file.Close(); err != nil {
		return err
	}
	return os.Link(current.file.Name(), filepath.Join(current.dir, current.name))
}
