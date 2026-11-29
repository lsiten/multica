package daemon

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestDeviceArchivePublisherVerifiesChecksumBeforeInstall(t *testing.T) {
	var payload bytes.Buffer
	writer := tar.NewWriter(&payload)
	content := []byte("managed tool fixture")
	if err := writer.WriteHeader(&tar.Header{Name: "fixture/tool", Size: int64(len(content)), Mode: 0o755}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	registry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if _, err := w.Write(payload.Bytes()); err != nil {
			t.Error(err)
		}
	}))
	defer registry.Close()
	destination := filepath.Join(t.TempDir(), "verified-tool")
	artifact := deviceToolArchive{url: registry.URL, directory: "fixture", digest: string(bytes.Repeat([]byte("0"), 64))}
	if err := installDeviceArchive(t.Context(), destination, artifact); err == nil {
		t.Fatal("invalid archive checksum was accepted")
	}
	if _, err := os.Stat(destination); !os.IsNotExist(err) {
		t.Fatalf("invalid download published a usable destination: %v", err)
	}
	digest := sha256.Sum256(payload.Bytes())
	artifact.digest = hex.EncodeToString(digest[:])
	if err := installDeviceArchive(t.Context(), destination, artifact); err != nil {
		t.Fatal(err)
	}
	actual, err := os.ReadFile(filepath.Join(destination, "tool"))
	if err != nil || !bytes.Equal(actual, content) {
		t.Fatalf("verified tool was not published: %q, %v", actual, err)
	}
}
