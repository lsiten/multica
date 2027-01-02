package applicationhost

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

type rejectionTransport struct {
	body   *strings.Reader
	length int64
}

func (r rejectionTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode:    http.StatusConflict,
		Body:          io.NopCloser(r.body),
		ContentLength: r.length,
	}, nil
}

func TestApplicationHostDrainsOnlySmallRejectionsBeforeReturning(t *testing.T) {
	for _, tc := range []struct {
		name   string
		length int64
		unread int
	}{
		{"small", 32, 0},
		{"large", 8192, 8192},
		{"stream", -1, 32},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := strings.NewReader(strings.Repeat("x", max(32, int(tc.length))))
			client := Client{
				record: Record{Address: "http://127.0.0.1"},
				http:   &http.Client{Transport: rejectionTransport{body: body, length: tc.length}},
			}
			if _, err := client.Stop(t.Context(), 1); err == nil || err.Error() != "application host rejected the request (409)" {
				t.Fatalf("unexpected stop result: %v", err)
			}
			if body.Len() != tc.unread {
				t.Fatalf("unread bytes after rejection = %d, want %d", body.Len(), tc.unread)
			}
		})
	}
}
