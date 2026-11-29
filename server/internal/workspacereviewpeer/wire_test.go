package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestServerMetadataWireContract(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	sawRequests := make(chan Request, 1)
	handler := func(_ context.Context, request Request) (json.RawMessage, error) {
		sawRequests <- request
		return json.RawMessage(`{"entries":[{"name":"docs"}]}`), nil
	}
	raw, _ := rawClient(t, ctx, handler)
	for i, tc := range []struct {
		body string
		want string
	}{
		{`"op":"file.read","path":"README.md"`, `"error":"bad_request"`},
		{`"op":"git.checkout","ref":"main"`, `"error":"bad_request"`},
		{`"op":"directories.list","path":"../private"`, `"error":"bad_request"`},
		{`"op":"directories.list","path":"/private"`, `"error":"bad_request"`},
		{`"op":"directories.list","path":"C:/private"`, `"error":"bad_request"`},
		{`"op":"directories.list","path":"private\\nested"`, `"error":"bad_request"`},
		{`"op":"directories.list","ref":"main"`, `"error":"bad_request"`},
		{`"op":"directories.list","directory_offset":2`, `"error":"bad_request"`},
		{`"op":"directories.list","listing_revision":"` + strings.Repeat("a", 64) + `"`, `"error":"bad_request"`},
		{`"op":"directories.list","directory_offset":2147483648,"listing_revision":"` + strings.Repeat("a", 64) + `"`, `"error":"bad_request"`},
		{`"op":"directories.list","cursor":"next_1","directory_offset":2,"listing_revision":"` + strings.Repeat("a", 64) + `"`, `"error":"bad_request"`},
		{`"op":"git.history","directory_offset":2,"listing_revision":"` + strings.Repeat("a", 64) + `"`, `"error":"bad_request"`},
		{`"op":"git.history","history_offset":2`, `"error":"bad_request"`},
		{`"op":"git.history","history_offset":2,"ref":"main"`, `"error":"bad_request"`},
		{`"op":"git.history","history_offset":2147483648,"ref":"` + strings.Repeat("a", 40) + `"`, `"error":"bad_request"`},
		{`"op":"git.history","history_offset":2,"ref":"` + strings.Repeat("a", 40) + `","cursor":"next_1"`, `"error":"bad_request"`},
		{`"op":"directories.list","history_offset":2`, `"error":"bad_request"`},
		{`"op":"git.overview","limit":2`, `"error":"bad_request"`},
		{`"op":"git.repositories","path":"one"`, `"error":"bad_request"`},
		{`"op":"git.history","ref":"--help"`, `"error":"bad_request"`},
		{`"op":"git.history","limit":101`, `"error":"bad_request"`},
		{`"op":"git.history","cursor":"unsafe+offset"`, `"error":"bad_request"`},
		{`"op":"directories.list","path":"src","cursor":"next_1","limit":100`, `"result":{"entries":[{"name":"docs"}]}`},
	} {
		request := fmt.Sprintf(`{"id":%d,%s}`, i+1, tc.body)
		want := fmt.Sprintf(`{"id":%d,%s}`, i+1, tc.want)
		raw.send(t, request)
		got := await(t, ctx, raw.message)
		if !got.IsString || string(got.Data) != want {
			t.Fatalf("response to %s = %q (text=%v), want %q", request, got.Data, got.IsString, want)
		}
		t.Logf("request %d text bytes, response %d text bytes: %s -> %s", len(request), len(got.Data), request, got.Data)
	}
	if got := await(t, ctx, sawRequests); got != (Request{Operation: ListDirectories, Path: "src", Cursor: "next_1", Limit: 100}) {
		t.Fatalf("handler received unexpected request: %+v", got)
	}
}

func TestServerClosesOnInvalidFrames(t *testing.T) {
	for _, tc := range []struct {
		name   string
		packet string
		binary bool
	}{
		{name: "zero-id", packet: `{"id":0,"op":"directories.list"}`},
		{name: "unsafe-id", packet: `{"id":4294967296,"op":"directories.list"}`},
		{name: "dual-id", packet: `{"id":1,"id":2,"op":"directories.list"}`},
		{name: "case-mismatch", packet: `{"ID":1,"op":"directories.list"}`},
		{name: "unknown-field", packet: `{"id":1,"op":"directories.list","workspaceId":"other"}`},
		{name: "trailing-json", packet: `{"id":1,"op":"directories.list"}{}`},
		{name: "oversize", packet: `{"id":1,"op":"directories.list"}` + strings.Repeat(" ", 4096)},
		{name: "binary", packet: `{"id":1,"op":"directories.list"}`, binary: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := testContext(t)
			defer cancel()
			handled := make(chan Request, 1)
			raw, server := rawClient(t, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
				handled <- request
				return json.RawMessage(`{}`), nil
			})
			if tc.binary {
				if err := raw.channel.Send([]byte(tc.packet)); err != nil {
					t.Fatal(err)
				}
			} else {
				raw.send(t, tc.packet)
			}
			await(t, ctx, server.Done())
			if !errors.Is(context.Cause(server.ctx), ErrProtocol) {
				t.Fatalf("closed without protocol error: %v", context.Cause(server.ctx))
			}
			select {
			case request := <-handled:
				t.Fatalf("bad frame reached callback: %+v", request)
			default:
			}
			t.Logf("%d-byte frame rejected at admission", len(tc.packet))
		})
	}
}

func TestServerRejectsOverlappingOrStaleRequestIDs(t *testing.T) {
	for _, overlap := range []bool{false, true} {
		name := "stale-id"
		if overlap {
			name = "overlap"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := testContext(t)
			defer cancel()
			started := make(chan struct{}, 1)
			stopped := make(chan struct{}, 1)
			raw, server := rawClient(t, ctx, func(ctx context.Context, _ Request) (json.RawMessage, error) {
				started <- struct{}{}
				if overlap {
					<-ctx.Done()
					stopped <- struct{}{}
				}
				return json.RawMessage(`{}`), nil
			})
			raw.send(t, `{"id":11,"op":"directories.list"}`)
			await(t, ctx, started)
			if overlap {
				raw.send(t, `{"id":12,"op":"directories.list"}`)
			} else {
				await(t, ctx, raw.message)
				raw.send(t, `{"id":11,"op":"directories.list"}`)
			}
			await(t, ctx, server.Done())
			if !errors.Is(context.Cause(server.ctx), ErrProtocol) {
				t.Fatalf("closed without protocol error: %v", context.Cause(server.ctx))
			}
			if overlap {
				await(t, ctx, stopped)
			}
		})
	}
}

func TestClientRejectsUnmatchedOrAmbiguousReplies(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reply string
	}{
		{"unmatched-id", `{"id":2,"result":{"entries":[]}}`},
		{"dual-outcome", `{"id":1,"result":{"entries":[]},"error":"bad_request"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := testContext(t)
			defer cancel()
			client, raw := rawServer(t, ctx)
			replySent := make(chan error, 1)
			go func() {
				select {
				case request := <-raw.message:
					if !request.IsString || string(request.Data) != `{"id":1,"op":"directories.list"}` {
						replySent <- fmt.Errorf("unexpected outgoing request: %q (text=%v)", request.Data, request.IsString)
						return
					}
					t.Logf("Go client sent %d text bytes: %s", len(request.Data), request.Data)
					replySent <- raw.channel.SendText(tc.reply)
				case <-ctx.Done():
					replySent <- ctx.Err()
				}
			}()
			got, err := client.Call(ctx, Request{Operation: ListDirectories})
			if sendErr := await(t, ctx, replySent); sendErr != nil {
				t.Fatal(sendErr)
			}
			if got != nil || !errors.Is(err, ErrProtocol) {
				t.Fatalf("%s delivered data %s and error %v", tc.name, got, err)
			}
			await(t, ctx, client.Done())
		})
	}
}
