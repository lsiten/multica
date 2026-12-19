package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/agentdesktop"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestDesktopTextCommitsOnceAndRestoresClipboard(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	bin := filepath.Join(t.TempDir(), "agent-desktop")
	script := `#!/bin/sh
case "$1" in
 session) echo '{"ok":true,"data":{"session_id":"local-test"}}'; exit 0 ;;
 clipboard-get) echo '{"ok":true,"data":{"found":true,"text":"before"}}'; exit 0 ;;
 clipboard-set) cat >> "$0.log"; echo >> "$0.log" ;;
 press) echo "$2" >> "$0.log" ;;
 *) exit 1 ;;
esac
echo '{"ok":true,"data":{}}'
`
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	session, err := agentdesktop.StartControlSession(t.Context(), bin, "test")
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close(t.Context())
	d := &Daemon{}
	input := protocol.AgentDesktopControlInput{Action: protocol.AgentDesktopControlText, Text: "输入"}
	if _, err = d.executeAgentDesktopControl(t.Context(), &agentDesktopControlSession{session: session}, input, &protocol.AgentDesktopControlResult{}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(bin + ".log")
	if err != nil {
		t.Fatal(err)
	}
	paste := "cmd+v"
	if runtime.GOOS == "linux" {
		paste = "ctrl+v"
	}
	if strings.TrimSpace(string(data)) != "输入\n"+paste+"\nbefore" {
		t.Fatal("expected one paste followed by clipboard restoration")
	}
}
