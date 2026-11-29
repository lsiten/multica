//go:build darwin && cgo && nativeintegration

package capture

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/stretchr/testify/require"
)

const mirrorMetadataEntries = 32
const mirrorMetadataSampleCount = 12

type mirrorDirectoryResult struct {
	Entries         []mirrorDirectoryEntry `json:"entries"`
	NextOffset      uint32                 `json:"next_offset"`
	ListingRevision string                 `json:"listing_revision"`
	HasMore         bool                   `json:"has_more"`
}

type mirrorDirectoryEntry struct {
	Path string `json:"path"`
}

func openMirrorMetadataFixture(t *testing.T, ctx context.Context, ice mirror.ICEConfig, git localreview.GitHandoffRequest) *workspacereviewpeer.Client {
	t.Helper()
	root, err := filepath.EvalSymlinks(git.Repository.Root)
	require.NoError(t, err)
	client, offer, err := workspacereviewpeer.NewOffer(ctx, ice.Pion())
	require.NoError(t, err)
	t.Cleanup(func() { _ = client.Close() })
	server, answer, err := workspacereviewpeer.NewAnswer(ctx, ice.Pion(), offer, true, func(ctx context.Context, request workspacereviewpeer.Request) (json.RawMessage, error) {
		switch {
		case request.Operation == workspacereviewpeer.ListDirectories && request.Path == "browse":
			entries, err := os.ReadDir(filepath.Join(root, "browse"))
			if err != nil {
				return nil, err
			}
			names := make([]mirrorDirectoryEntry, 0, len(entries))
			for _, entry := range entries {
				names = append(names, mirrorDirectoryEntry{Path: "browse/" + entry.Name()})
			}
			return json.Marshal(mirrorDirectoryResult{Entries: names})
		case request.Operation == workspacereviewpeer.GitHistory:
			history, err := localreview.CheckoutHistoryAtRoot(ctx, root, request.Ref, localreview.FilePageRequest{Limit: int(request.Limit)})
			if err != nil {
				return nil, err
			}
			return json.Marshal(history)
		default:
			return nil, workspacereviewpeer.ErrBadRequest
		}
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	require.NoError(t, client.ApplyAnswer(ctx, answer))
	return client
}

type mirrorMetadataMeasurements struct {
	directory, git           []time.Duration
	directoryBytes, gitBytes int
	finished                 time.Time
	err                      error
}

func sampleMirrorMetadata(ctx context.Context, client *workspacereviewpeer.Client, head string) (sample mirrorMetadataMeasurements) {
	defer func() { sample.finished = time.Now() }()
	for range mirrorMetadataSampleCount {
		start := time.Now()
		body, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: "browse", Limit: mirrorMetadataEntries})
		if err != nil {
			sample.err = fmt.Errorf("read directory metadata: %w", err)
			return
		}
		sample.directory = append(sample.directory, time.Since(start))
		sample.directoryBytes += len(body)
		var directory mirrorDirectoryResult
		if err := json.Unmarshal(body, &directory); err != nil || len(directory.Entries) != mirrorMetadataEntries ||
			directory.Entries[0].Path != "browse/entry-00.txt" || bytes.Contains(body, []byte("fixture file body")) {
			sample.err = fmt.Errorf("unexpected directory metadata: %v, entries=%d", err, len(directory.Entries))
			return
		}
		start = time.Now()
		body, err = client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Ref: head, Limit: 16})
		if err != nil {
			sample.err = fmt.Errorf("read Git history: %w", err)
			return
		}
		sample.git = append(sample.git, time.Since(start))
		sample.gitBytes += len(body)
		var history localreview.CheckoutHistoryPage
		if err := json.Unmarshal(body, &history); err != nil || history.Head != head || len(history.Commits) != 1 || history.Commits[0].SHA != head {
			sample.err = fmt.Errorf("unexpected Git history result: %v, head=%q", err, history.Head)
			return
		}
	}
	return
}

func (s mirrorMetadataMeasurements) report(t *testing.T, phase string) {
	t.Helper()
	for _, result := range []struct {
		name    string
		samples []time.Duration
		bytes   int
	}{{"directory", s.directory, s.directoryBytes}, {"Git history", s.git, s.gitBytes}} {
		require.Len(t, result.samples, mirrorMetadataSampleCount)
		slices.Sort(result.samples)
		p50 := result.samples[(len(result.samples)+1)/2-1]
		p95 := result.samples[(95*len(result.samples)+99)/100-1]
		t.Logf("%s %s reads=%d p50=%s p95=%s response JSON bytes=%d", phase, result.name, len(result.samples), p50, p95, result.bytes)
	}
}
