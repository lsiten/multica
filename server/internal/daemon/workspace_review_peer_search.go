package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
)

const (
	workspaceSearchScanBytes  = 64 * 1024
	workspaceSearchMatchLimit = 3
)

type workspaceSearchFile struct {
	Path      string                 `json:"path"`
	Failed    bool                   `json:"failed"`
	Truncated bool                   `json:"truncated"`
	Revision  string                 `json:"content_revision,omitempty"`
	Matches   []workspaceSearchMatch `json:"matches"`
}

type workspaceSearchMatch struct {
	Line          int    `json:"line"`
	Offset        int    `json:"offset"`
	Snippet       string `json:"snippet"`
	SnippetOffset int    `json:"snippet_offset"`
	MatchLength   int    `json:"match_length"`
	WindowOffset  int    `json:"window_offset"`
	Column        int    `json:"column"`
}

func (d *Daemon) readWorkspaceReviewPeerSearch(ctx context.Context, target workspaceReviewPeerTarget, search workspacereviewpeer.FileSearchRequest) (json.RawMessage, error) {
	if !workspacefiles.SupportsHandoff() {
		return nil, errWorkspaceReviewPeerScope
	}
	pattern, err := regexp.Compile("(?i)" + regexp.QuoteMeta(search.Query))
	if err != nil {
		return nil, workspacereviewpeer.ErrBadRequest
	}
	result := struct {
		Files []workspaceSearchFile `json:"files"`
	}{Files: make([]workspaceSearchFile, 0, len(search.Paths))}
	for _, name := range search.Paths {
		page, err := d.readScopedWorkspaceText(ctx, target, workspaceFilePageRequest{
			path: name, limit: workspaceSearchScanBytes, strictText: true,
		})
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		file := workspaceSearchFile{Path: name, Failed: err != nil, Matches: []workspaceSearchMatch{}}
		if err == nil {
			file.Matches = workspaceSearchMatches(pattern, page.Content.Text)
			file.Truncated = page.Content.HasMore
			if len(file.Matches) > 0 {
				file.Revision = page.Revision
			}
		}
		result.Files = append(result.Files, file)
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(result); err != nil {
		return nil, err
	}
	raw := bytes.TrimSpace(encoded.Bytes())
	if len(raw) > workspaceReviewResultBudget {
		return nil, workspacereviewpeer.ErrTooLarge
	}
	return raw, nil
}

func workspaceSearchMatches(pattern *regexp.Regexp, content string) []workspaceSearchMatch {
	matches := make([]workspaceSearchMatch, 0, workspaceSearchMatchLimit)
	lineOffset, lineByteOffset, lineNumber := 0, 0, 0
	for line := range strings.SplitSeq(content, "\n") {
		lineNumber++
		if hit := pattern.FindStringIndex(line); hit != nil {
			from, to := hit[0], hit[1]
			left, right := max(0, from-60), min(len(line), to+120)
			for left < from && !utf8.RuneStart(line[left]) {
				left++
			}
			for right > to && right < len(line) && !utf8.RuneStart(line[right]) {
				right--
			}
			matches = append(matches, workspaceSearchMatch{
				Line: lineNumber, Offset: lineOffset + workspaceSearchUTF16(line[:from]),
				Snippet: line[left:right], SnippetOffset: workspaceSearchUTF16(line[left:from]),
				MatchLength:  workspaceSearchUTF16(line[from:to]),
				WindowOffset: lineByteOffset + left, Column: workspaceSearchUTF16(line[:from]) + 1,
			})
			if len(matches) == workspaceSearchMatchLimit {
				break
			}
		}
		lineOffset += workspaceSearchUTF16(line) + 1
		lineByteOffset += len(line) + 1
	}
	return matches
}

func workspaceSearchUTF16(text string) int {
	offset := 0
	for _, r := range text {
		offset++
		if r > 0xffff {
			offset++
		}
	}
	return offset
}
