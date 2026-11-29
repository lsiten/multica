package middleware

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type failedPATLookup struct {
	db.DBTX
	t   *testing.T
	err error
}

func (f failedPATLookup) QueryRow(_ context.Context, query string, _ ...any) pgx.Row {
	f.t.Helper()
	if !strings.Contains(query, "name: GetPersonalAccessTokenByHash") {
		f.t.Fatalf("unexpected query during PAT lookup: %s", query)
	}
	return fakeRow{err: f.err}
}

func TestPersonalAccessTokenLookupDistinguishesUnavailableStorage(t *testing.T) {
	middleware := map[string]func(*db.Queries) func(http.Handler) http.Handler{
		"client": func(queries *db.Queries) func(http.Handler) http.Handler { return Auth(queries, nil, nil, nil) },
		"daemon": func(queries *db.Queries) func(http.Handler) http.Handler { return DaemonAuth(queries, nil, nil, nil) },
	}
	for name, authorize := range middleware {
		for _, test := range []struct {
			name   string
			err    error
			cancel bool
			status int
		}{
			{name: "missing", err: fmt.Errorf("token lookup: %w", pgx.ErrNoRows), status: http.StatusUnauthorized},
			{name: "timeout", err: fmt.Errorf("connection pool: %w", context.DeadlineExceeded), status: http.StatusServiceUnavailable},
			{name: "canceled", err: fmt.Errorf("token lookup: %w", context.Canceled), cancel: true, status: StatusClientClosedRequest},
		} {
			t.Run(name+"/"+test.name, func(t *testing.T) {
				queries := db.New(failedPATLookup{t: t, err: test.err})
				handler := authorize(queries)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
					t.Fatal("a failed lookup must not authorize the request")
				}))
				request := httptest.NewRequest(http.MethodGet, "/fixture", nil)
				request.Header.Set("Authorization", "Bearer mul_fixture_unavailable_lookup")
				if test.cancel {
					ctx, cancel := context.WithCancel(request.Context())
					cancel()
					request = request.WithContext(ctx)
				}
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				if response.Code != test.status {
					t.Fatalf("status = %d, want %d, body = %s", response.Code, test.status, response.Body.String())
				}
			})
		}
	}
}
