package daemon

import (
	"github.com/multica-ai/multica/server/pkg/protocol"
	"os"
	"path/filepath"
	"testing"
)

func TestDesktopUpload(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	c := new(agentDesktopControlSession)
	u := &protocol.DesktopUpload{ID: "transfer", Name: "report.txt", Size: 6, Data: []byte("abc")}
	in := protocol.AgentDesktopControlInput{Source: protocol.MirrorSource{Kind: "physical", SourceID: "screen"}, Action: protocol.AgentDesktopControlUpload, Upload: u}
	for _, name := range []string{"../escape", "/absolute", ".hidden", "sub/file", ".."} {
		u.Name = name
		if c.receiveFile(in) == nil {
			t.Fatal("unsafe name accepted")
		}
	}
	u.Name = "report.txt"
	if err := c.receiveFile(in); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(c.upload.dir, u.Name)
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatal("partial exposed")
	}
	if c.receiveFile(in) == nil {
		t.Fatal("duplicate accepted")
	}
	u.Offset = 3
	u.Data = []byte("def")
	if err := c.receiveFile(in); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(dest); err != nil || string(data) != "abcdef" {
		t.Fatal("file mismatch", err)
	}
	u.Offset = 0
	if err := c.receiveFile(in); err != nil {
		t.Fatal(err)
	}
	dir := c.upload.dir
	in.Action = protocol.AgentDesktopControlCancelUpload
	u.Data = nil
	if err := c.receiveFile(in); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("cancelled transfer retained")
	}
	in.Action = protocol.AgentDesktopControlUpload
	u.Data = []byte("abc")
	if err := c.receiveFile(in); err != nil {
		t.Fatal(err)
	}
	dir = c.upload.dir
	c.closeUploads()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("partial transfer retained")
	}
	if c.receiveFile(in) == nil {
		t.Fatal("closed session accepted file")
	}
}
