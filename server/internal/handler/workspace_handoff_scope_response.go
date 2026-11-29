package handler

import "net/http"

const (
	workspaceHandoffNotFound    = "workspace handoff not found"
	workspaceGitHandoffNotFound = "Git handoff not found"
)

// A hidden endpoint must give the same answer as an absent handoff.
func writeWorkspaceHandoffScopeError(w http.ResponseWriter, failure *rpcResponseCapture, notFound string) {
	if failure.status == http.StatusNotFound {
		writeError(w, http.StatusNotFound, notFound)
		return
	}
	for name, values := range failure.header {
		w.Header()[name] = values
	}
	w.WriteHeader(failure.status)
	_, _ = w.Write(failure.body.Bytes())
}
