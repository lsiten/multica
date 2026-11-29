package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestWarmPeerReturnsBoundedMetadata(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	requests := []Request{
		{Operation: ListDirectories, Path: "src", Limit: 2},
		{Operation: GitOverview, Path: "src/one"},
		{Operation: GitBranches, Path: "src/one", Limit: 10},
		{Operation: GitHistory, Path: "src/one", Ref: "main", Cursor: "next_2", Limit: 10},
		{Operation: GitRepositories, Limit: 20},
	}
	metadata := map[Operation]json.RawMessage{
		ListDirectories: json.RawMessage(`{"entries":[{"name":"one"},{"name":"two"}]}`),
		GitOverview:     json.RawMessage(`{"branch":"main","dirty":false}`),
		GitBranches:     json.RawMessage(`{"branches":["main","fix"]}`),
		GitHistory:      json.RawMessage(`{"commits":[{"id":"def"}],"nextCursor":"next_3"}`),
		GitRepositories: json.RawMessage(`{"repositories":[{"path":"src/one"}]}`),
	}
	seen := make(chan Request, 1)
	coldStarted := time.Now()
	client, _ := pair(t, ctx, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
		seen <- request
		return metadata[request.Operation], nil
	})
	t.Logf("gather both SDPs and open negotiated channel in %s", time.Since(coldStarted))
	var latency []time.Duration
	for range 8 {
		for _, request := range requests {
			started := time.Now()
			got, err := client.Call(ctx, request)
			latency = append(latency, time.Since(started))
			if err != nil || string(got) != string(metadata[request.Operation]) {
				t.Fatalf("%s metadata = %s, %v", request.Operation, got, err)
			}
			if got := await(t, ctx, seen); got != request {
				t.Fatalf("handler request = %+v, want %+v", got, request)
			}
		}
	}
	slices.Sort(latency)
	t.Logf("one warm peer, %d calls, local round trip P50=%s P95=%s", len(latency), latency[19], latency[37])
}

func TestWarmPeerResultSizeCeiling(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	const envelopeLength = len(`{"id":1,"result":{"metadata":""}}`)
	limited := func(n int) json.RawMessage {
		return json.RawMessage(`{"metadata":"` + strings.Repeat("a", n) + `"}`)
	}
	client, _ := pair(t, ctx, ctx, func(_ context.Context, request Request) (json.RawMessage, error) {
		switch request.Path {
		case "oversized-envelope":
			return limited(MaxResponseBytes - envelopeLength + 1), nil
		case "oversized-result":
			return limited(MaxResponseBytes), nil
		case "invalid-json":
			return json.RawMessage(`[]`), nil
		}
		return limited(MaxResponseBytes - envelopeLength), nil
	})
	for _, tc := range []struct {
		path string
		err  error
	}{
		{"oversized-envelope", ErrTooLarge},
		{"oversized-result", ErrTooLarge},
		{"invalid-json", ErrFailed},
		{"exact-limit", nil},
	} {
		got, err := client.Call(ctx, Request{Operation: GitOverview, Path: tc.path})
		if !errors.Is(err, tc.err) {
			t.Fatalf("%s error = %v, want %v", tc.path, err, tc.err)
		}
		if tc.err != nil && got != nil {
			t.Fatalf("%s returned %d rejected result bytes", tc.path, len(got))
		}
		if tc.err == nil && string(got) != string(limited(MaxResponseBytes-envelopeLength)) {
			t.Fatalf("%s returned unexpected %d bytes at exact limit", tc.path, len(got))
		}
		t.Logf("%s reply delivered %d metadata bytes with error %v", tc.path, len(got), err)
	}
}

func TestPeerCallCancellationAndAdmission(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	started := make(chan struct{}, 1)
	stopped := make(chan error, 1)
	client, server := pair(t, ctx, ctx, func(ctx context.Context, _ Request) (json.RawMessage, error) {
		started <- struct{}{}
		<-ctx.Done()
		stopped <- ctx.Err()
		return json.RawMessage(`{"stale":true}`), nil
	})

	callCtx, cancelCall := context.WithCancel(ctx)
	defer cancelCall()
	request := Request{Operation: GitOverview}
	result := make(chan error, 1)
	go func() {
		data, err := client.Call(callCtx, request)
		if data != nil {
			result <- errors.New("canceled request delivered data")
			return
		}
		result <- err
	}()
	await(t, ctx, started)
	if _, err := client.Call(ctx, request); !errors.Is(err, ErrBusy) {
		t.Fatalf("overlapping caller = %v, want busy", err)
	}
	cancelCall()
	if err := await(t, ctx, result); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled call = %v", err)
	}
	await(t, ctx, client.Done())
	await(t, ctx, server.Done())
	if err := await(t, ctx, stopped); !errors.Is(err, context.Canceled) {
		t.Fatalf("remote callback cancellation = %v", err)
	}
	if _, err := client.Call(ctx, request); !errors.Is(err, ErrClosed) {
		t.Fatalf("call after cancellation = %v", err)
	}
	t.Log("overlap rejected, in-flight cancellation closed both endpoints, responder's late result discarded")
}

func TestPeerScopeExpiryCancelsActiveCallback(t *testing.T) {
	ctx, cancel := testContext(t)
	defer cancel()
	scope, revoke := context.WithCancel(ctx)
	defer revoke()
	started := make(chan struct{}, 1)
	stopped := make(chan error, 1)
	client, _ := pair(t, ctx, scope, func(ctx context.Context, _ Request) (json.RawMessage, error) {
		started <- struct{}{}
		<-ctx.Done()
		stopped <- ctx.Err()
		return json.RawMessage(`{"stale":true}`), nil
	})
	result := make(chan error, 1)
	go func() {
		data, err := client.Call(ctx, Request{Operation: GitOverview})
		if data != nil {
			result <- errors.New("revoked scope delivered metadata")
			return
		}
		result <- err
	}()
	await(t, ctx, started)
	revoke()
	if err := await(t, ctx, stopped); !errors.Is(err, context.Canceled) {
		t.Fatalf("scope callback cancellation = %v", err)
	}
	if err := await(t, ctx, result); !errors.Is(err, ErrClosed) {
		t.Fatalf("call after scope revocation = %v", err)
	}
	t.Log("canceling the scoped server context ended the call and rejected the late response")
}

func pair(t *testing.T, ctx context.Context, scope context.Context, handler Handler) (*Client, *Server) {
	t.Helper()
	config := webrtc.Configuration{}
	client, offer, err := NewOffer(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	cleanup(t, client.Close)
	server, answer, err := NewAnswer(scope, config, offer, false, handler)
	if err != nil {
		t.Fatal(err)
	}
	cleanup(t, server.Close)
	if err := client.ApplyAnswer(ctx, answer); err != nil {
		t.Fatal(err)
	}
	return client, server
}

func cleanup(t *testing.T, closePeer func() error) {
	t.Helper()
	t.Cleanup(func() {
		if err := closePeer(); err != nil {
			t.Error(err)
		}
	})
}

func testContext(t *testing.T) (context.Context, context.CancelFunc) {
	t.Helper()
	return context.WithTimeout(t.Context(), 5*time.Second)
}

func await[T any](t *testing.T, ctx context.Context, ch <-chan T) T {
	t.Helper()
	select {
	case got := <-ch:
		return got
	case <-ctx.Done():
		t.Fatal(ctx.Err())
		var zero T
		return zero
	}
}
