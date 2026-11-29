package handler

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const workspaceDownloadPath = "/api/local-reviews/workspace-downloads"

func TestWorkspaceDownloadSignalsWithoutRelayingFileBytes(t *testing.T) {
	host := uuid.NewString()
	legacy := `{"capabilities":["` + protocol.DaemonCapabilityWorkspaceTransferDownloadV1 + `"]}`
	leased := `{"capabilities":["` + protocol.DaemonCapabilityWorkspaceTransferDownloadV1 + `","` + protocol.DaemonCapabilityWorkspaceTransferDownloadLeaseV1 + `","` + protocol.DaemonCapabilityWorkspaceTransferDownloadRevisionV1 + `"]}`
	runtimeID := dbfx.Runtime(t, "download source", testutil.Cols{"daemon_id": host, "runtime_mode": "local", "metadata": leased})
	projectID := dbfx.Project(t, "download source project")
	resourceID := dbfx.Insert(t, "project_resource", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": projectID, "resource_type": "local_directory", "resource_ref": `{"local_path":"/runtime/files","daemon_id":"` + host + `"}`, "created_by": testUserID})
	runtime, err := testHandler.Queries.GetAgentRuntime(t.Context(), parseUUID(runtimeID))
	if err != nil {
		t.Fatal(err)
	}
	directory := newWorkspaceFileDirectory(runtime, DocumentCommentResource{Kind: "workspace_file", ProjectResourceID: resourceID, RuntimeID: runtimeID, WorkDir: "/runtime/files", OwnerKind: "project_resource", OwnerID: resourceID, ProjectID: projectID})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_host_state WHERE workspace_id=$1 AND host_key=$2", testWorkspaceID, directory.hostKey)
	dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND directory_key=$2", testWorkspaceID, directory.key)
	const relativePath = "nested/source.bin"
	files, err := testHandler.observeWorkspaceFiles(t.Context(), directory, []workspaceFileObservation{{Path: relativePath}}, true)
	if err != nil {
		t.Fatal(err)
	}
	fileID := uuidToString(files[relativePath].ID)
	payload := bytes.Repeat([]byte("workspace-file-payload-should-only-cross-webrtc\n"), 4096)
	manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	client := middleware.RequireWorkspaceMember(testHandler.Queries)(http.HandlerFunc(testHandler.SignalWorkspaceDownload))
	sendSignal := func(input workspaceDownloadRequest, target string) <-chan *httptest.ResponseRecorder {
		responses := make(chan *httptest.ResponseRecorder, 1)
		request := newRequestAsUser(testUserID, http.MethodPost, target, input).WithContext(ctx)
		go func() {
			response := httptest.NewRecorder()
			client.ServeHTTP(response, request)
			responses <- response
		}()
		return responses
	}
	report := func(t *testing.T, command protocol.LocalReviewCommand, result protocol.LocalReviewResult) {
		t.Helper()
		result.ClaimToken = command.ClaimToken
		request := newDaemonTokenRequest(http.MethodPost, "/relay/result", result, testWorkspaceID, host)
		request = testutil.WithURLParams(request, "runtimeId", runtimeID, "commandId", command.ID)
		testutil.Call(t, testHandler.ReportLocalReviewRelay, request).Want(http.StatusOK)
	}
	claim := func(t *testing.T, action string, response <-chan *httptest.ResponseRecorder) protocol.LocalReviewCommand {
		t.Helper()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case got := <-response:
				t.Fatalf("request finished before the runtime received %s: HTTP %d %s", action, got.Code, got.Body)
			case <-ctx.Done():
				t.Fatalf("runtime never received %s signal", action)
			case <-ticker.C:
				claimant := protocol.LocalReviewClaimRequest{InstanceToken: strings.Repeat("A", 26)}
				request := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", claimant, testWorkspaceID, host), "runtimeId", runtimeID)
				var claimed protocol.LocalReviewClaim
				testutil.Call(t, testHandler.ClaimLocalReviewRelay, request).Want(http.StatusOK).JSON(&claimed)
				if claimed.Command == nil {
					continue
				}
				command := *claimed.Command
				if command.Action != action || command.FileID != fileID || command.RelativePath != relativePath || command.DirectoryRoot != "/runtime/files" || command.ProjectResourceID != resourceID || command.WorkspaceID != testWorkspaceID || command.ActorID != testUserID || command.WorkspaceTransfer == nil {
					t.Fatalf("received a signal without the authoritative download scope: %+v", command)
				}
				return command
			}
		}
	}
	input := workspaceDownloadRequest{Action: "offer", ProjectResourceID: resourceID, RuntimeID: runtimeID, FileID: fileID, Path: "/runtime/files"}
	const sessionID = "fixture-runtime-session"
	t.Run("resume requires a capable runtime and exact confirmation", func(t *testing.T) {
		target := workspaceDownloadPath + "?windowed=1"
		resumed := input
		resumed.Resume = &protocol.WorkspaceDownloadResumeRequest{Offset: protocol.WorkspaceDownloadWindowBytes, SHA256: strings.Repeat("a", 64)}
		testutil.Call(t, client.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, target, resumed)).Want(http.StatusNotImplemented)
		capable := strings.TrimSuffix(leased, `]}`) + `,"` + protocol.DaemonCapabilityWorkspaceTransferDownloadResumeV1 + `"]}`
		dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", capable, runtimeID)
		defer dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", leased, runtimeID)
		testutil.Call(t, client.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceDownloadPath, resumed)).Want(http.StatusBadRequest)
		for _, offset := range []int64{resumed.Resume.Offset - 1, resumed.Resume.Offset} {
			response := sendSignal(resumed, target)
			command := claim(t, protocol.WorkspaceTransferOffer, response)
			if command.WorkspaceTransfer.Resume == nil || *command.WorkspaceTransfer.Resume != *resumed.Resume {
				t.Fatal("download did not forward the confirmed resume request")
			}
			report(t, command, protocol.LocalReviewResult{WorkspaceTransfer: &protocol.WorkspaceTransferResult{
				SessionID: protocol.WorkspaceDownloadSessionID(command.WorkspaceTransfer.ClaimantInstance, strings.Repeat("c", 48)),
				SDP:       protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"},
				Size:      resumed.Resume.Offset + 7, SHA256: resumed.Resume.SHA256, ExpiresAt: time.Now().Add(time.Minute), Windowed: true,
				Resume: &protocol.WorkspaceDownloadResumeResult{Offset: offset, SuffixSHA256: strings.Repeat("b", 64)},
			}})
			got := <-response
			if offset != resumed.Resume.Offset {
				if got.Code != http.StatusBadGateway {
					t.Fatalf("incorrect offset returned %d", got.Code)
				}
				continue
			}
			var body workspaceDownloadOffer
			if err := json.Unmarshal(got.Body.Bytes(), &body); err != nil || got.Code != http.StatusOK || !body.Resumable || body.Resume == nil || body.Resume.Offset != offset {
				t.Fatalf("matching resume offer rejected: %d %s", got.Code, got.Body)
			}
			t.Logf("resume offer returned %d signaling bytes", got.Body.Len())
		}
	})
	pinned := input
	pinned.SnapshotID = strings.Repeat("a", 64)
	t.Run("pinned request needs a runtime that confirms revisions", func(t *testing.T) {
		dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", legacy, runtimeID)
		defer dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", leased, runtimeID)
		testutil.Call(t, client.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceDownloadPath, pinned)).Want(http.StatusNotImplemented)
	})
	for _, tc := range []struct {
		name, confirmed string
		status          int
	}{
		{"matching revision", pinned.SnapshotID, http.StatusOK},
		{"missing revision confirmation", "", http.StatusBadGateway},
		{"different revision confirmation", strings.Repeat("b", 64), http.StatusConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := sendSignal(pinned, workspaceDownloadPath)
			command := claim(t, protocol.WorkspaceTransferOffer, response)
			if command.SnapshotID != pinned.SnapshotID {
				t.Fatal("selected revision was not forwarded")
			}
			report(t, command, protocol.LocalReviewResult{WorkspaceTransfer: &protocol.WorkspaceTransferResult{
				SessionID: sessionID, SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"},
				Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), ExpiresAt: time.Now().Add(time.Minute),
				ContentRevision: tc.confirmed,
			}})
			got := <-response
			if got.Code != tc.status {
				t.Fatalf("expected status %d, got %d %s", tc.status, got.Code, got.Body)
			}
			if tc.status == http.StatusOK {
				var offer workspaceDownloadOffer
				if err := json.Unmarshal(got.Body.Bytes(), &offer); err != nil || offer.ContentRevision != pinned.SnapshotID {
					t.Fatalf("response did not confirm the pinned revision: %s", got.Body)
				}
			} else if strings.Contains(got.Body.String(), sessionID) {
				t.Fatal("rejected session leaked its negotiation offer")
			}
		})
	}
	t.Run("rejects narrower project path", func(t *testing.T) {
		wrong := input
		wrong.Path += "/nested"
		testutil.Call(t, client.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceDownloadPath, wrong)).Want(http.StatusBadRequest)
	})
	for _, tc := range []struct{ name, revision, wantCode string }{
		{"changed preview revision", strings.Repeat("a", 64), "workspace_download_revision_changed"},
		{"changed unpinned source", "", "workspace_download_unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			selected := input
			selected.SnapshotID = tc.revision
			response := sendSignal(selected, workspaceDownloadPath)
			command := claim(t, protocol.WorkspaceTransferOffer, response)
			if command.SnapshotID != tc.revision {
				t.Fatal("requested preview revision not forwarded")
			}
			report(t, command, protocol.LocalReviewResult{Error: protocol.WorkspaceDownloadRevisionChanged})
			got := <-response
			var failure struct {
				Code string `json:"code"`
			}
			if err := json.Unmarshal(got.Body.Bytes(), &failure); err != nil || got.Code != http.StatusConflict || failure.Code != tc.wantCode {
				t.Fatalf("expected conflict %q, got %d %s", tc.wantCode, got.Code, got.Body)
			}
		})
	}
	for _, version := range []struct {
		name, metadata, path         string
		requestWindow, confirmWindow bool
		status                       int
	}{
		{"legacy runtime", legacy, workspaceDownloadPath + "?lease=1&windowed=1", true, false, http.StatusOK},
		{"legacy client", leased, workspaceDownloadPath, false, false, http.StatusOK},
		{"unsolicited window confirmation", leased, workspaceDownloadPath, false, true, http.StatusBadGateway},
	} {
		t.Run(version.name, func(t *testing.T) {
			dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", version.metadata, runtimeID)
			response := sendSignal(input, version.path)
			command := claim(t, protocol.WorkspaceTransferOffer, response)
			if command.WorkspaceTransfer.LeaseExpiresAt != nil || command.WorkspaceTransfer.Windowed != version.requestWindow {
				t.Fatal("download received unexpected signaling options")
			}
			report(t, command, protocol.LocalReviewResult{WorkspaceTransfer: &protocol.WorkspaceTransferResult{
				SessionID: sessionID, SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"},
				Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), ExpiresAt: time.Now().Add(time.Minute),
				Windowed: version.confirmWindow,
			}})
			if got := <-response; got.Code != version.status || strings.Contains(got.Body.String(), "lease_expires_at") || strings.Contains(got.Body.String(), "\"windowed\"") {
				t.Fatalf("expected status %d without a lease or window confirmation, got %d %s", version.status, got.Code, got.Body)
			}
		})
	}
	forgedOfferHTTP := sendSignal(input, workspaceDownloadPath+"?lease=1")
	forgedOffer := claim(t, protocol.WorkspaceTransferOffer, forgedOfferHTTP)
	report(t, forgedOffer, protocol.LocalReviewResult{WorkspaceTransfer: &protocol.WorkspaceTransferResult{
		SessionID: sessionID, SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"},
		Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), ExpiresAt: time.Now().Add(time.Minute),
	}})
	if got := <-forgedOfferHTTP; got.Code != http.StatusBadGateway {
		t.Fatalf("opted-in offer from capable runtime without lease returned %d", got.Code)
	}
	offerHTTP := sendSignal(input, workspaceDownloadPath+"?lease=1&windowed=1")
	offerCommand := claim(t, protocol.WorkspaceTransferOffer, offerHTTP)
	if offerCommand.WorkspaceTransfer.ICE == nil || offerCommand.WorkspaceTransfer.ICE.ICETransportPolicy != mirror.NetworkTransportPolicyAll {
		t.Fatal("runtime omitted its server-resolved direct-preferred ICE policy")
	}
	if !offerCommand.WorkspaceTransfer.Windowed {
		t.Fatal("opted-in download did not request a windowed sender")
	}
	leaseDeadline := offerCommand.WorkspaceTransfer.LeaseExpiresAt
	if leaseDeadline == nil || !leaseDeadline.After(time.Now()) || time.Until(*leaseDeadline) > time.Minute {
		t.Fatalf("runtime offer command did not receive a bounded lease: %v", leaseDeadline)
	}
	sender, offerSDP, err := workspacetransfer.NewOffer(ctx, mirror.ICEConfigFromProtocol(*offerCommand.WorkspaceTransfer.ICE).Pion())
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	report(t, offerCommand, protocol.LocalReviewResult{
		WorkspaceTransfer: &protocol.WorkspaceTransferResult{SessionID: sessionID, SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: offerSDP.SDP}, Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), ExpiresAt: time.Now().Add(time.Minute), LeaseExpiresAt: leaseDeadline, Windowed: true},
		Page:              []byte(`{"ignored":"workspace-file-payload-should-only-cross-webrtc"}`),
	})
	response := <-offerHTTP
	var offer workspaceDownloadOffer
	if response.Code != http.StatusOK {
		t.Fatalf("invalid offer HTTP response: %d %s", response.Code, response.Body)
	}
	if err := json.Unmarshal(response.Body.Bytes(), &offer); err != nil {
		t.Fatal(err)
	}
	if response.Header().Get("Cache-Control") != "no-store" || strings.Contains(response.Body.String(), "workspace-file-payload-should-only-cross-webrtc") || strings.Contains(response.Body.String(), relativePath) || strings.Contains(response.Body.String(), offerCommand.ClaimToken) {
		t.Fatal("HTTP offer divulged file content, path, or internal relay metadata")
	}
	if offer.Size != manifest.Size || offer.SHA256 != hex.EncodeToString(manifest.SHA256[:]) || offer.ICE.ICETransportPolicy != mirror.NetworkTransportPolicyAll || offer.LeaseExpiresAt == nil || !offer.LeaseExpiresAt.Equal(*leaseDeadline) || !offer.Windowed {
		t.Fatal("viewer offer does not carry the file manifest and direct-preferred policy")
	}
	receiver, answerSDP, err := workspacetransfer.NewAnswer(ctx, mirror.ICEConfigFromProtocol(offer.ICE).Pion(), webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP})
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	input.Action, input.SessionID = "answer", offer.SessionID
	input.SDP = &protocol.MirrorSessionDescription{Type: "answer", SDP: answerSDP.SDP}
	answerHTTP := sendSignal(input, workspaceDownloadPath+"?windowed=1")
	answerCommand := claim(t, protocol.WorkspaceTransferAnswer, answerHTTP)
	if answerCommand.WorkspaceTransfer.SessionID != sessionID || answerCommand.WorkspaceTransfer.SDP == nil || answerCommand.WorkspaceTransfer.ICE != nil || answerCommand.WorkspaceTransfer.Windowed {
		t.Fatal("runtime did not receive an answer scoped to the offered session")
	}
	report(t, answerCommand, protocol.LocalReviewResult{})
	if response := <-answerHTTP; response.Code != http.StatusNoContent || response.Body.Len() != 0 {
		t.Fatalf("invalid answer HTTP acknowledgement: %d %s", response.Code, response.Body)
	}
	if err := sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answerCommand.WorkspaceTransfer.SDP.SDP}); err != nil {
		t.Fatal(err)
	}
	var received bytes.Buffer
	peerResult := make(chan error, 1)
	go func() {
		peerResult <- receiver.Receive(ctx, workspacetransfer.Destination{Manifest: manifest, Writer: &received})
	}()
	if err := sender.SendWindowed(ctx, workspacetransfer.Source{Manifest: manifest, Reader: bytes.NewReader(payload)}); err != nil {
		t.Fatal(err)
	}
	if err := <-peerResult; err != nil || !bytes.Equal(received.Bytes(), payload) {
		t.Fatalf("peer transfer received %d of %d file bytes: %v", received.Len(), len(payload), err)
	}
	input.Action, input.SDP = "renew", nil
	renewHTTP := sendSignal(input, workspaceDownloadPath)
	renewCommand := claim(t, protocol.WorkspaceTransferRenew, renewHTTP)
	if signal := renewCommand.WorkspaceTransfer; signal.SessionID != sessionID || signal.SDP != nil || signal.ICE != nil || signal.LeaseExpiresAt == nil || !signal.LeaseExpiresAt.After(*leaseDeadline) || time.Until(*signal.LeaseExpiresAt) > time.Minute {
		t.Fatalf("runtime did not receive a fresh deadline for the same download session: %+v", signal)
	}
	report(t, renewCommand, protocol.LocalReviewResult{})
	if response := <-renewHTTP; response.Code != http.StatusNoContent || response.Body.Len() != 0 {
		t.Fatalf("invalid renewal HTTP acknowledgement: %d %s", response.Code, response.Body)
	}
	input.Action = "cancel"
	cancelHTTP := sendSignal(input, workspaceDownloadPath)
	cancelCommand := claim(t, protocol.WorkspaceTransferCancel, cancelHTTP)
	if cancelCommand.WorkspaceTransfer.SessionID != sessionID || cancelCommand.WorkspaceTransfer.SDP != nil || cancelCommand.WorkspaceTransfer.ICE != nil {
		t.Fatal("runtime received an invalid cancel signal")
	}
	report(t, cancelCommand, protocol.LocalReviewResult{})
	if response := <-cancelHTTP; response.Code != http.StatusNoContent || response.Body.Len() != 0 {
		t.Fatalf("invalid cancel HTTP acknowledgement: %d %s", response.Code, response.Body)
	}
	t.Logf("download control plane returned a %d-byte offer and empty answer/renew/cancel acknowledgements; Pion peers transferred %d file bytes (SHA-256 %x)", response.Body.Len(), received.Len(), manifest.SHA256)
}
