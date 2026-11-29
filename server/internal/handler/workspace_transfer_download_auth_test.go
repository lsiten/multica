package handler

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkspaceDownloadsRejectUnauthorizedOrUnboundSignals(t *testing.T) {
	directory, _ := workspaceFileMutationFixture(t)
	runtimeID := directory.binding.RuntimeID
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", `{"capabilities":["`+protocol.DaemonCapabilityWorkspaceTransferDownloadV1+`","`+protocol.DaemonCapabilityWorkspaceTransferDownloadLeaseV1+`"]}`, runtimeID)
	client := middleware.RequireWorkspaceMember(testHandler.Queries)(http.HandlerFunc(testHandler.SignalWorkspaceDownload))
	outsider := dbfx.User(t, "download nonowner", "workspace-transfer-nonowner@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")
	otherWorkspace := dbfx.Workspace(t, "download other workspace", "transfer-other-"+uuid.NewString())
	dbfx.Member(t, otherWorkspace, testUserID, "owner")
	otherRuntime := dbfx.Runtime(t, "download runtime mismatch")
	offline := dbfx.Runtime(t, "file download offline", testutil.Cols{"status": "offline", "daemon_id": uuid.NewString()})
	offlineAgent := dbfx.Agent(t, "file download offline agent", offline)
	offlineTask := dbfx.Task(t, offlineAgent, testutil.Cols{"runtime_id": offline, "work_dir": directory.root, "status": "completed"})
	legacy := dbfx.Runtime(t, "file download legacy", testutil.Cols{"daemon_id": uuid.NewString()})
	legacyAgent := dbfx.Agent(t, "file download legacy agent", legacy)
	legacyTask := dbfx.Task(t, legacyAgent, testutil.Cols{"runtime_id": legacy, "work_dir": directory.root, "status": "completed"})
	files, err := testHandler.observeWorkspaceFiles(t.Context(), directory, []workspaceFileObservation{{Path: "folder", Directory: true}}, false)
	if err != nil {
		t.Fatal(err)
	}
	folderID := uuidToString(files["folder"].ID)
	dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND id=$2", testWorkspaceID, folderID)
	fileID := directory.binding.FileID
	if fileID == "" || folderID == "" {
		t.Fatal("test requires published file and folder identities")
	}
	for _, tc := range []struct {
		name      string
		actor     string
		status    int
		overrides map[string]string
	}{
		{name: "machine actor", status: http.StatusForbidden, overrides: map[string]string{"X-Actor-Source": "task_token"}},
		{name: "cloud actor", status: http.StatusForbidden, overrides: map[string]string{"X-Actor-Source": "cloud_pat"}},
		{name: "wrong member", actor: outsider, status: http.StatusNotFound},
		{name: "wrong workspace", status: http.StatusNotFound, overrides: map[string]string{"X-Workspace-ID": otherWorkspace}},
		{name: "wrong runtime", status: http.StatusNotFound, overrides: map[string]string{"runtime_id": otherRuntime}},
		{name: "path escapes task directory", status: http.StatusBadRequest, overrides: map[string]string{"path": directory.root + "/../secret"}},
		{name: "foreign path", status: http.StatusBadRequest, overrides: map[string]string{"path": "/other/root"}},
		{name: "unknown file identity", status: http.StatusConflict, overrides: map[string]string{"file_id": uuid.NewString()}},
		{name: "folder identity", status: http.StatusConflict, overrides: map[string]string{"file_id": folderID}},
		{name: "missing file identity", status: http.StatusBadRequest, overrides: map[string]string{"file_id": ""}},
		{name: "attempted relative path override", status: http.StatusBadRequest, overrides: map[string]string{"relative_path": "old.md"}},
		{name: "caller ICE", status: http.StatusBadRequest, overrides: map[string]string{"ice": "turn:untrusted.example.test"}},
		{name: "offline runtime", status: http.StatusConflict, overrides: map[string]string{"task_id": offlineTask, "runtime_id": offline}},
		{name: "old runtime", status: http.StatusNotImplemented, overrides: map[string]string{"task_id": legacyTask, "runtime_id": legacy}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			user := tc.actor
			if user == "" {
				user = testUserID
			}
			body := map[string]string{"action": "offer", "task_id": directory.binding.TaskID, "runtime_id": runtimeID, "file_id": fileID, "path": directory.root}
			for key, value := range tc.overrides {
				if !strings.HasPrefix(key, "X-") {
					body[key] = value
				}
			}
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			request := newRequestAsUser(user, http.MethodPost, workspaceDownloadPath, body).WithContext(ctx)
			for key, value := range tc.overrides {
				if strings.HasPrefix(key, "X-") {
					request.Header.Set(key, value)
				}
			}
			testutil.Call(t, client.ServeHTTP, request).Want(tc.status)
		})
	}

	t.Run("relay-only policy refuses an unavailable relay", func(t *testing.T) {
		h := &Handler{Queries: testHandler.Queries, TxStarter: testHandler.TxStarter, cfg: Config{MirrorICE: mirror.ICEPlan{TransportPolicy: mirror.NetworkTransportPolicyRelay}}}
		serve := middleware.RequireWorkspaceMember(h.Queries)(http.HandlerFunc(h.SignalWorkspaceDownload))
		input := workspaceDownloadRequest{Action: "offer", TaskID: directory.binding.TaskID, RuntimeID: runtimeID, FileID: fileID, Path: directory.root}
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		response := testutil.Call(t, serve.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceDownloadPath, input).WithContext(ctx)).Want(http.StatusConflict).Map()
		if response["code"] != "workspace_download_relay_unavailable" {
			t.Fatalf("unexpected relay-only response: %v", response)
		}
	})

	// A once-valid file identity must still be active at answer, cancel, and renewal.
	dbfx.Exec(t, "UPDATE workspace_file_resource SET state='retired' WHERE id=$1", fileID)
	t.Run("file identity revoked", func(t *testing.T) {
		for _, action := range []string{"answer", "cancel", "renew"} {
			input := workspaceDownloadRequest{Action: action, TaskID: directory.binding.TaskID, RuntimeID: runtimeID, FileID: fileID, Path: directory.root, SessionID: "fixture-session"}
			if action == "answer" {
				input.SDP = &protocol.MirrorSessionDescription{Type: "answer", SDP: "v=0\r\n"}
			}
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			testutil.Call(t, client.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceDownloadPath, input).WithContext(ctx)).Want(http.StatusConflict)
			cancel()
		}
	})
}

func TestGenericLocalReviewRejectsInternalDownloadActions(t *testing.T) {
	for _, action := range []string{protocol.WorkspaceTransferOffer, protocol.WorkspaceTransferAnswer, protocol.WorkspaceTransferCancel, protocol.WorkspaceTransferRenew} {
		t.Run(action, func(t *testing.T) {
			request := withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/api/local-reviews/execute", map[string]string{"action": action, "task_id": uuid.NewString(), "target": "main"}))
			testutil.Call(t, testHandler.ForwardLocalReview, request).Want(http.StatusBadRequest)
		})
	}
}
