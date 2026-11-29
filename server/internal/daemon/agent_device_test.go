package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestAgentDeviceMobileSessionTapsAndReobservesOnTheSelectedDevice(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture is POSIX-only")
	}
	driver := filepath.Join(t.TempDir(), "fixture")
	if err := os.WriteFile(driver, []byte(`#!/bin/sh
printf '%s\n' "$*" >> calls
case "$1" in
open) printf '%s\n' '{"success":true,"data":{"appBundleId":"com.example.qa"}}' ;;
snapshot)
  if [ -f pressed ]; then label='Order saved'; else label='Save test order'; fi
  printf '{"success":true,"data":{"appBundleId":"com.example.qa","nodes":[{"kind":"button","ref":"e3","label":"%s"}]}}\n' "$label"
  ;;
press) [ "$2" = '@e3' ] || exit 1; touch pressed; printf '%s\n' '{"success":true,"data":{}}' ;;
close)
  cp calls "${0%/*}/calls"
  printf '%s\n' '{"success":true,"data":{}}'
  ;;
*) exit 1 ;;
esac
`), 0o755); err != nil {
		t.Fatal(err)
	}
	device := protocol.TestDeviceObservation{Platform: "ios", Backend: protocol.TestDeviceSimulator, NativeID: "test-udid"}
	controls, err := runMobileAppOperation(t.Context(), deviceCommand{executable: driver}, agentDeviceEnvironment(), device, protocol.TestDeviceAction{Application: "com.example.qa", TapText: "Save test order"}, nil)
	if err != nil || len(controls) != 1 || controls[0].Label != "Order saved" {
		t.Fatalf("expected a fresh snapshot after the tap, got %v, %v", controls, err)
	}
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(driver), "calls"))
	if err != nil {
		t.Fatal(err)
	}
	calls := strings.Split(strings.TrimSpace(string(raw)), "\n")
	want := []string{"open com.example.qa", "snapshot -i", "press @e3 --settle", "snapshot -i", "close"}
	if len(calls) != len(want) {
		t.Fatalf("unexpected mobile session lifecycle: %q", raw)
	}
	flags, _, _ := strings.Cut(strings.TrimPrefix(calls[0], want[0]+" "), " --timeout ")
	for i, call := range calls {
		if !strings.HasPrefix(flags, "--platform ios --udid test-udid --session multica-mobile-") ||
			!strings.HasPrefix(call, want[i]+" "+flags+" --timeout ") {
			t.Fatalf("call %d escaped the selected session: %q", i, call)
		}
	}
}

func TestAgentDeviceMobileSnapshotScopeAndAmbiguousTap(t *testing.T) {
	raw := []byte(`{"nodes":[
		{"label":"Save","kind":"button","ref":"e1","bundleId":"com.example.qa"},
		{"label":"Save","kind":"button","ref":"e2","bundleId":"com.example.qa"},
		{"label":"System dialog","kind":"button","ref":"e3","bundleId":"com.system"},
		{"label":"No verified package","kind":"button","ref":"e4"},
		{"label":"Secure input","kind":"text-field","ref":"e5","bundleId":"com.example.qa","password":true}
	]}`)
	nodes, err := mobileSnapshotNodes(raw, "android", "com.example.qa")
	if err != nil || len(nodes) != 2 {
		t.Fatalf("only authorized app controls should be present: %v, %v", nodes, err)
	}
	if _, err := mobileTapTarget(nodes, "Save"); err == nil {
		t.Fatal("ambiguous tap was accepted")
	}
	if _, err := mobileSnapshotNodes(raw, "ios", "com.example.qa"); err == nil {
		t.Fatal("an iOS snapshot without the expected app identity was accepted")
	}
}
