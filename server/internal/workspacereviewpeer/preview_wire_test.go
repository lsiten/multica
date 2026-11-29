package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestServerFilePreviewWireRequiresRevisionForContinuation(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	handled := make(chan Request, 4)
	raw, server := rawClient(t, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
		handled <- request
		return json.RawMessage(`{"path":"docs/readme.txt"}`), nil
	})
	revision := strings.Repeat("a", 64)
	cases := []struct {
		request string
		result  string
	}{
		{`"op":"file.preview"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"../readme.txt"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","cursor":"after"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","ref":"main"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","limit":4097`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","content_revision":"stale"`, `"error":"bad_request"`},
		{`"op":"directories.list","content_revision":"` + revision + `"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","preview_offset":1`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","preview_offset":2147483648,"content_revision":"` + revision + `"`, `"error":"bad_request"`},
		{`"op":"directories.list","preview_offset":1,"content_revision":"` + revision + `"`, `"error":"bad_request"`},
		{`"op":"file.preview","path":"docs/readme.txt","limit":4096`, `"result":{"path":"docs/readme.txt"}`},
		{`"op":"file.preview","path":"docs/readme.txt"`, `"result":{"path":"docs/readme.txt"}`},
		{`"op":"file.preview","path":"docs/readme.txt","content_revision":"` + revision + `"`, `"result":{"path":"docs/readme.txt"}`},
		{`"op":"file.preview","path":"docs/readme.txt","preview_offset":4096,"content_revision":"` + revision + `"`, `"result":{"path":"docs/readme.txt"}`},
	}
	for index, test := range cases {
		id := index + 1
		raw.send(t, fmt.Sprintf(`{"id":%d,%s}`, id, test.request))
		reply := await(t, ctx, raw.message)
		want := fmt.Sprintf(`{"id":%d,%s}`, id, test.result)
		if !reply.IsString || string(reply.Data) != want {
			t.Fatalf("response to %s = %q, want %q", test.request, reply.Data, want)
		}
	}
	for _, want := range []Request{
		{Operation: FilePreview, Path: "docs/readme.txt", Limit: MaxPreviewBytes},
		{Operation: FilePreview, Path: "docs/readme.txt"},
		{Operation: FilePreview, Path: "docs/readme.txt", ContentRevision: revision},
		{Operation: FilePreview, Path: "docs/readme.txt", ContentRevision: revision, PreviewOffset: 4096},
	} {
		if request := await(t, ctx, handled); request != want {
			t.Fatalf("admitted %+v, want %+v", request, want)
		}
	}
	select {
	case request := <-handled:
		t.Fatalf("invalid selection reached handler: %+v", request)
	default:
	}
	raw.send(t, fmt.Sprintf(`{"id":%d,"op":"file.preview","path":"docs/readme.txt","offset":1}`, len(cases)+1))
	await(t, ctx, server.Done())
	if !errors.Is(context.Cause(server.ctx), ErrProtocol) {
		t.Fatalf("offset frame did not close with protocol error: %v", context.Cause(server.ctx))
	}
}
