package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestGitReviewCapabilityProbeLeavesPeerUsable(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	raw, _ := rawClient(t, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
		if request.Operation == GitReviewCapabilities {
			return json.RawMessage(`{"git_review":true}`), nil
		}
		return json.RawMessage(`{"branch":"main"}`), nil
	})
	raw.send(t, `{"id":1,"op":"git.review.capabilities"}`)
	negotiated := await(t, ctx, raw.message)
	if string(negotiated.Data) != `{"id":1,"result":{"git_review":true}}` && string(negotiated.Data) != `{"id":1,"error":"bad_request"}` {
		t.Fatalf("capability probe was not negotiated or cleanly rejected: %s", negotiated.Data)
	}
	raw.send(t, `{"id":2,"op":"git.overview"}`)
	legacy := await(t, ctx, raw.message)
	if string(legacy.Data) != `{"id":2,"result":{"branch":"main"}}` {
		t.Fatalf("probe broke the legacy operation: %s", legacy.Data)
	}
	t.Logf("negotiation %s followed by existing operation %s on one real channel", negotiated.Data, legacy.Data)
}

func TestGitReviewWireUsesFlatAppSelectorsAndRejectsOtherActions(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	versionID := strings.Repeat("a", 64)
	raw, _ := rawClient(t, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
		if request.Operation != GitReview || request.Action != "file" || request.VersionID != versionID ||
			request.Target != "main" || request.FilePath != "docs/old.md" || request.Offset != 12 || request.Limit != 40 {
			return nil, fmt.Errorf("unexpected request: %+v", request)
		}
		return json.RawMessage(`{"received":true}`), nil
	})
	requests := []string{
		`"op":"git.review","action":"content","target":"main","version_id":"` + versionID + `","file_path":"docs/old.md"`,
		`"op":"git.review","action":"git_manifest","git_scope":"branch","target":"main","path":"nested"`,
		`"op":"git.review","action":"git_manifest","git_scope":"branch","target":"--help"`,
		`"op":"git.review","action":"git_manifest","git_scope":"branch","target":"main","git_grant":"` + strings.Repeat("a", 80) + `"`,
		`"op":"git.review","action":"file","target":"main","version_id":"` + versionID + `","file_path":"docs/old.md","git_grant":"short"`,
		`"op":"git.review","action":"index","index_side":"staged","file_path":"docs/old.md"`,
		`"op":"git.review","action":"file","target":"main","version_id":"` + versionID + `","file_path":"../private"`,
		`"op":"git.review","action":"file","target":"main","version_id":"` + versionID + `","file_path":"docs/old.md","offset":12,"limit":40`,
	}
	for i, request := range requests {
		raw.send(t, fmt.Sprintf(`{"id":%d,%s}`, i+1, request))
		reply := await(t, ctx, raw.message)
		payload := `"error":"bad_request"`
		if i == len(requests)-1 {
			payload = `"result":{"received":true}`
		}
		if want := fmt.Sprintf(`{"id":%d,%s}`, i+1, payload); string(reply.Data) != want {
			t.Fatalf("unexpected wire response to %s: %s, want %s", request, reply.Data, want)
		}
	}
}
