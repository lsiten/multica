package main

import (
	"net/http"
	"strings"
	"testing"
)

func TestWorkspaceDownloadRouteRequiresAuthenticationAndWorkspace(t *testing.T) {
	const path = "/api/local-reviews/workspace-downloads"
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, testServer.URL+path, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := testServer.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("anonymous download got %d, want 401", response.StatusCode)
	}
	response = authRequest(t, http.MethodPost, path, struct{}{})
	defer response.Body.Close()
	if response.StatusCode != http.StatusBadRequest || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("authenticated malformed download got %d, Cache-Control %q, want 400 and no-store", response.StatusCode, response.Header.Get("Cache-Control"))
	}
}
