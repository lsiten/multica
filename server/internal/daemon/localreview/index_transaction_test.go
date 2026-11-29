package localreview

import (
	"os"
	"path/filepath"
	"testing"
)

func TestIndexTransactionRespectsExistingGitLock(t *testing.T) {
	repo := repository(t)
	lock := filepath.Join(repo, ".git", "index.lock")
	if err := os.WriteFile(lock, []byte("other-operation"), 0600); err != nil {
		t.Fatal(err)
	}
	if tx, err := openIndexTransaction(t.Context(), repo); err == nil {
		tx.Close()
		t.Fatal("ignored existing Git lock")
	}
	contents, err := os.ReadFile(lock)
	if err != nil || string(contents) != "other-operation" {
		t.Fatal("modified somebody else's lock", err)
	}
}
