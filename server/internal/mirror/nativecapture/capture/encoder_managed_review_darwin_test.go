//go:build darwin && cgo && nativeintegration

package capture

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func openManagedMirrorReview(t *testing.T, ctx context.Context, executable string, ice mirror.ICEConfig, checkout string) *workspacereviewpeer.Client {
	t.Helper()
	const workspace, runtimeID = "fixture-workspace", "fixture-runtime"
	child := startMirrorReviewChild(t, ctx, executable, workspace, runtimeID)
	root, err := filepath.EvalSymlinks(checkout)
	require.NoError(t, err)
	client, offer, err := workspacereviewpeer.NewOffer(ctx, ice.Pion())
	require.NoError(t, err)
	t.Cleanup(func() { _ = client.Close() })
	config := protocol.MirrorICEConfig{ICETransportPolicy: ice.TransportPolicy, TURNConfigured: true}
	for _, server := range ice.Pion().ICEServers {
		credential, ok := server.Credential.(string)
		require.True(t, ok)
		config.ICEServers = append(config.ICEServers, protocol.MirrorICEServer{URLs: server.URLs, Username: server.Username, Credential: credential})
	}
	payload, err := json.Marshal(protocol.LocalReviewCommand{
		WorkspaceID: workspace, RuntimeID: runtimeID, ActorID: "fixture-member", ProjectResourceID: "fixture-checkout",
		Path: root, DirectoryRoot: root, Scope: "checkout", Action: protocol.WorkspaceReviewPeerOffer,
		WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerCommand{ICE: &config, ParallelReads: true,
			SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP}},
	})
	require.NoError(t, err)
	raw, err := child.Client.Read(ctx, "review.read", payload)
	require.NoError(t, err)
	var reply struct {
		Result *protocol.LocalReviewResult `json:"result"`
	}
	require.NoError(t, json.Unmarshal(raw, &reply))
	require.NotNil(t, reply.Result)
	require.Empty(t, reply.Result.Error)
	answer := reply.Result.WorkspaceReviewPeer
	require.NotNil(t, answer)
	require.NotNil(t, answer.SDP)
	require.True(t, answer.DirectoryPositions)
	require.NoError(t, client.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	t.Logf("managed environment child PID=%d review offer response bytes=%d", child.PID(), len(raw))
	return client
}

func startMirrorReviewChild(t *testing.T, ctx context.Context, executable, workspace, runtimeID string) *runtimeproc.Process {
	t.Helper()
	executable, err := filepath.EvalSymlinks(executable)
	require.NoError(t, err)
	binary, err := os.Open(executable)
	require.NoError(t, err)
	digest := sha256.New()
	_, err = io.Copy(digest, binary)
	require.NoError(t, binary.Close())
	require.NoError(t, err)
	root, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, os.Chmod(root, 0o700))
	identity, err := runtimeproc.NewIdentity(runtimeproc.Scope{Backend: "https://example.test", Account: "fixture",
		DaemonID: "managed-review", Service: "environment"}, "dev/unknown")
	require.NoError(t, err)
	bootstrap, err := runtimeproc.NewBootstrap(root, identity)
	require.NoError(t, err)
	child, err := runtimeproc.Start(ctx, runtimeproc.LaunchConfig{Executable: executable, SHA256: hex.EncodeToString(digest.Sum(nil)),
		Bootstrap: bootstrap, Environment: map[string]string{"PATH": os.Getenv("PATH"), "HOME": root}, StartupTimeout: 15 * time.Second})
	require.NoError(t, err)
	t.Cleanup(func() { _ = child.Close() })
	facts := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(facts.Close)
	// The fixture checkout is pre-registered. Project reads need no fact lookups.
	payload, err := json.Marshal(map[string]any{"workspaces_root": filepath.Join(root, "workspaces"), "facts_address": facts.URL,
		"runtimes": []map[string]any{{"workspace_id": workspace, "runtime_ids": []string{runtimeID}}}})
	require.NoError(t, err)
	status, err := child.Client.Health(ctx)
	require.NoError(t, err)
	bind, err := child.Client.Request("environment.bind", status.Fence, payload)
	require.NoError(t, err)
	result, err := child.Client.Call(ctx, bind)
	require.NoError(t, err)
	require.NotNil(t, result.Receipt)
	require.Nil(t, result.Receipt.Error)
	require.Equal(t, "completed", result.Receipt.State)
	return child
}

func verifyManagedMirrorDirectoryRevision(t *testing.T, ctx context.Context, client *workspacereviewpeer.Client, root string) {
	t.Helper()
	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: "browse", Limit: 16}
	body, err := client.Call(ctx, request)
	require.NoError(t, err)
	var first mirrorDirectoryResult
	require.NoError(t, json.Unmarshal(body, &first))
	require.True(t, first.HasMore)
	require.NotEmpty(t, first.ListingRevision)
	require.Equal(t, uint32(16), first.NextOffset)
	request.DirectoryOffset, request.ListingRevision = first.NextOffset, first.ListingRevision
	body, err = client.Call(ctx, request)
	require.NoError(t, err)
	var next mirrorDirectoryResult
	require.NoError(t, json.Unmarshal(body, &next))
	require.Len(t, next.Entries, 16)
	require.Equal(t, "browse/entry-16.txt", next.Entries[0].Path)
	require.Equal(t, first.ListingRevision, next.ListingRevision)
	require.False(t, next.HasMore)
	require.NoError(t, os.Rename(filepath.Join(root, "browse/entry-31.txt"), filepath.Join(root, "browse/renamed.txt")))
	body, err = client.Call(ctx, request)
	require.NoError(t, err)
	require.JSONEq(t, `{"directory_changed":true}`, string(body))
	request.DirectoryOffset, request.ListingRevision = 0, ""
	body, err = client.Call(ctx, request)
	require.NoError(t, err)
	var refreshed mirrorDirectoryResult
	require.NoError(t, json.Unmarshal(body, &refreshed))
	require.True(t, refreshed.HasMore)
	require.NotEmpty(t, refreshed.ListingRevision)
	require.NotEqual(t, first.ListingRevision, refreshed.ListingRevision)
	request.DirectoryOffset, request.ListingRevision = refreshed.NextOffset, refreshed.ListingRevision
	body, err = client.Call(ctx, request)
	require.NoError(t, err)
	var refreshedNext mirrorDirectoryResult
	require.NoError(t, json.Unmarshal(body, &refreshedNext))
	require.Len(t, refreshedNext.Entries, 16)
	require.Equal(t, "browse/renamed.txt", refreshedNext.Entries[15].Path)
	t.Log("managed directory reused its listing revision across pages, then refreshed and paged after rename")

	previewRequest := workspacereviewpeer.Request{
		Operation: workspacereviewpeer.FilePreview, Path: "browse/renamed.txt", Limit: 4,
	}
	body, err = client.Call(ctx, previewRequest)
	require.NoError(t, err)
	var prefix struct {
		Revision string `json:"content_revision"`
		Content  struct {
			Text       string `json:"text"`
			NextOffset uint32 `json:"next_offset"`
		} `json:"content"`
	}
	require.NoError(t, json.Unmarshal(body, &prefix))
	require.Equal(t, "fixt", prefix.Content.Text)
	require.Equal(t, uint32(4), prefix.Content.NextOffset)
	require.NotEmpty(t, prefix.Revision)
	require.NoError(t, os.WriteFile(filepath.Join(root, "browse/renamed.txt"), []byte("x"), 0o600))
	previewRequest.PreviewOffset, previewRequest.ContentRevision = prefix.Content.NextOffset, prefix.Revision
	body, err = client.Call(ctx, previewRequest)
	require.NoError(t, err)
	require.JSONEq(t, `{"file_changed":true}`, string(body))
	t.Log("managed preview returned no content for a shortened file at an obsolete revision")
}
