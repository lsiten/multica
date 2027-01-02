package protocol

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestMirrorSourceWindowValidation(t *testing.T) {
	for _, source := range []MirrorSource{
		{Kind: MirrorSourceWindow, SourceID: "window:12345"},
		{Kind: MirrorSourceWindow, SourceID: "window:opaque-token_~"},
		{Kind: MirrorSourcePhysical, SourceID: "display:1"},
		{Kind: MirrorSourceSystem, SourceID: "legacy-display-id"},
	} {
		if err := source.Validate(); err != nil {
			t.Fatalf("valid source %+v rejected: %v", source, err)
		}
	}
	for _, id := range []string{"", "12345", "display:1", "window:", "window: ", "window: token", " window:abc", "window:abc ", "window:ab\tc"} {
		if err := (MirrorSource{Kind: MirrorSourceWindow, SourceID: id}).Validate(); err == nil {
			t.Fatalf("invalid window source %q accepted", id)
		}
	}
	if err := (MirrorSource{Kind: MirrorSourceWindow, SourceID: "window:" + strings.Repeat("x", 506)}).Validate(); err == nil {
		t.Fatal("oversized window source accepted")
	}
}

func TestMirrorWindowCatalogRejectsPrimaryAndOmitsFlagByDefault(t *testing.T) {
	query := MirrorSourcesQuery{RuntimeEnvelope: RuntimeEnvelope{WorkspaceID: "ws", RuntimeID: "rt", RequestID: "req-1", DaemonGeneration: "gen-1"}}
	raw, err := json.Marshal(query)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "include_windows") {
		t.Fatalf("default query leaks include_windows: %s", raw)
	}
	query.IncludeWindows = true
	raw, err = json.Marshal(query)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"include_windows":true`) {
		t.Fatalf("include_windows=true missing: %s", raw)
	}

	display := testWindowCatalogDescriptor(MirrorSourcePhysical, "display:1", true)
	window := testWindowCatalogDescriptor(MirrorSourceWindow, "window:tok-1", false)
	result := MirrorSourcesResult{
		RuntimeEnvelope: query.RuntimeEnvelope,
		Sources:         []MirrorSourceDescriptor{display, window},
	}
	if err := result.Validate(); err != nil {
		t.Fatalf("valid display+window catalog rejected: %v", err)
	}
	result.Sources[1].Primary = true
	if err := result.Validate(); err == nil {
		t.Fatal("primary window catalog accepted")
	}
}

func TestMirrorWindowV2OnlyAndNeverTaskOrInput(t *testing.T) {
	now := time.Date(2027, 1, 2, 0, 0, 0, 0, time.UTC)
	resource := ResourceKey{BackendIdentity: "https://example.com", WorkspaceID: "ws", RuntimeID: "runtime", UID: 501}
	source := MirrorSource{Kind: MirrorSourceWindow, SourceID: "window:win-42"}
	grant := MirrorViewerGrant{GrantID: "grant-w", SessionID: "session-w", WorkspaceID: "ws", RuntimeID: "runtime", UserID: "user-1", ViewerID: "viewer-w", NativeEpoch: "native-1", Source: source, SourceGeneration: "win-gen-1", ExpiresAt: now.Add(time.Minute)}
	offer := MirrorOfferPayload{SessionID: "session-w", WorkspaceID: "ws", RuntimeID: "runtime", UserID: "user-1", DaemonID: "daemon-1", ViewerID: "viewer-w", Offer: MirrorSessionDescription{Type: "offer", SDP: "fixture-sdp"}, ExpiresAt: now.Add(30 * time.Second), ProtocolVersion: 2, Transport: "video", Source: &source, SourceGeneration: "win-gen-1", NativeEpoch: "native-1", ViewerGrant: &grant}
	binding := MirrorSourceBinding{Resource: resource, Source: source, Generation: "win-gen-1", NativeEpoch: "native-1"}
	auth := MirrorAuthorization{Resource: resource, DaemonID: "daemon-1", UserID: "user-1", Now: now, NativeEpoch: "native-1", Sources: []MirrorSourceBinding{binding}}

	raw, err := json.Marshal(offer)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseMirrorOffer(raw, auth); err != nil {
		t.Fatalf("valid window v2 offer rejected: %v", err)
	}

	primaryAuth := auth
	primaryAuth.Sources = []MirrorSourceBinding{binding}
	primaryAuth.Sources[0].Primary = true
	if _, err := ParseMirrorOffer(raw, primaryAuth); err == nil {
		t.Fatal("window bound to primary source accepted")
	}

	legacy := offer
	legacy.ProtocolVersion, legacy.Transport, legacy.Source, legacy.SourceGeneration, legacy.NativeEpoch = 1, "", nil, "", ""
	if err := legacy.Validate(); err == nil {
		t.Fatal("legacy v1 offer with window grant accepted")
	}

	taskCtx := MirrorChatTaskContext{Type: MirrorChatTaskContextType, Source: binding}
	if err := taskCtx.Validate(); err == nil {
		t.Fatal("window chat task context accepted")
	}

	x, y := 0.5, 0.5
	input := AgentDesktopControlInput{Source: source, Action: AgentDesktopControlClick, X: &x, Y: &y}
	if err := input.Validate(); err == nil {
		t.Fatal("window desktop control input accepted")
	}
}

func testWindowCatalogDescriptor(kind MirrorSourceKind, id string, primary bool) MirrorSourceDescriptor {
	return MirrorSourceDescriptor{
		MirrorSourceBinding: MirrorSourceBinding{
			Resource:    ResourceKey{BackendIdentity: "https://example.com", WorkspaceID: "ws", RuntimeID: "rt", UID: 501},
			Source:      MirrorSource{Kind: kind, SourceID: id},
			NativeEpoch: "native-1",
			Generation:  "gen-1",
			Primary:     primary,
		},
		Name:             string(kind),
		Width:            1280,
		Height:           800,
		LogicalWidth:     1280,
		LogicalHeight:    800,
		Scale:            1,
		GeometryRevision: 1,
	}
}
