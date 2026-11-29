//go:build linux || darwin

package workspacefiles

import (
	"archive/tar"
	"bytes"
	"errors"
	"strconv"
	"strings"
	"testing"
)

func TestHandoffFolderImportRejectsUntrustedEntries(t *testing.T) {
	root := tar.Header{Name: ".", Mode: 0o700, Typeflag: tar.TypeDir}
	file := tar.Header{Name: "payload.txt", Typeflag: tar.TypeReg, Mode: 0o600}
	for _, test := range []struct {
		name    string
		entries []tar.Header
	}{
		{"parent traversal", []tar.Header{root, {Name: "../outside", Typeflag: tar.TypeReg}}},
		{"absolute path", []tar.Header{root, {Name: "/outside", Typeflag: tar.TypeReg}}},
		{"uncreated parent", []tar.Header{root, {Name: "missing/child", Typeflag: tar.TypeReg}}},
		{"reserved staging path", []tar.Header{root, {Name: ".multica", Typeflag: tar.TypeDir}}},
		{"duplicate path", []tar.Header{root, file, file}},
		{"symbolic link", []tar.Header{root, {Name: "link", Typeflag: tar.TypeSymlink, Linkname: "payload.txt"}}},
		{"hard link", []tar.Header{root, file, {Name: "alias", Typeflag: tar.TypeLink, Linkname: "payload.txt"}}},
		{"FIFO", []tar.Header{root, {Name: "pipe", Typeflag: tar.TypeFifo}}},
		{"device", []tar.Header{root, {Name: "device", Typeflag: tar.TypeChar, Devmajor: 1, Devminor: 1}}},
		{"arbitrary PAX metadata", []tar.Header{root, {Name: "file", Typeflag: tar.TypeReg, PAXRecords: map[string]string{"custom.attr": "ignored"}}}},
		{"global PAX record", []tar.Header{root, {Name: "pax", Typeflag: tar.TypeXGlobalHeader, PAXRecords: map[string]string{"comment": "ignored"}}}},
		{"noncanonical mode bits", []tar.Header{root, {Name: "file", Typeflag: tar.TypeReg, Mode: 0o4755}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			destination, _ := fixture(t)
			target := HandoffPath{Root: destination.Working, Path: "received"}
			if _, err := StageHandoffFolder(t.Context(), target, archiveInput(tarFixture(t, test.entries, nil))); !errors.Is(err, ErrHandoffFolderArchive) {
				t.Fatalf("archive: %v", err)
			}
			assertHandoffAbsent(t, target)
			assertHandoffStagesClean(t, destination.Working, ".")
		})
	}
}

func TestHandoffFolderImportVerifiesExactBytesAndCanonicalFraming(t *testing.T) {
	body := []byte("fixture source content")
	entries := []tar.Header{
		{Name: ".", Mode: 0o700, Typeflag: tar.TypeDir},
		{Name: "file", Mode: 0o600, Typeflag: tar.TypeReg, Size: int64(len(body))},
	}
	valid := tarFixture(t, entries, body)
	contentAt := bytes.Index(valid, body)
	if contentAt < 0 {
		t.Fatal("tar fixture missing body")
	}
	badBody := bytes.Clone(valid)
	badBody[contentAt] ^= 1
	padding := bytes.Clone(valid)
	padding[contentAt+len(body)] = 1
	corrupt := archiveInput(badBody)
	corrupt.Manifest = archiveInput(valid).Manifest
	excess := archiveInput(append(bytes.Clone(valid), 0))
	excess.Manifest = archiveInput(valid).Manifest
	for _, test := range []struct {
		name  string
		input HandoffFolderInput
		want  error
	}{
		{"corruption with original manifest", corrupt, ErrHandoffIntegrity},
		{"extra bytes after declared stream", excess, ErrHandoffIntegrity},
		{"nonzero ignored tar padding", archiveInput(padding), ErrHandoffFolderArchive},
		{"missing trailer block", archiveInput(valid[:len(valid)-handoffTarBlockBytes]), ErrHandoffFolderArchive},
		{"archive byte limit", HandoffFolderInput{Reader: bytes.NewReader(nil), Manifest: HandoffFileManifest{Bytes: MaxHandoffFolderArchiveBytes + 1}}, ErrHandoffFolderSize},
	} {
		t.Run(test.name, func(t *testing.T) {
			destination, _ := fixture(t)
			target := HandoffPath{Root: destination.Working, Path: "received"}
			if _, err := StageHandoffFolder(t.Context(), target, test.input); !errors.Is(err, test.want) {
				t.Fatalf("archive: %v, want %v", err, test.want)
			}
			assertHandoffAbsent(t, target)
			assertHandoffStagesClean(t, destination.Working, ".")
		})
	}
}

func TestHandoffFolderImportBoundsDepth(t *testing.T) {
	headers := []tar.Header{{Name: ".", Mode: 0o700, Typeflag: tar.TypeDir}}
	parent := ""
	for depth := 0; depth <= maxHandoffDepth; depth++ {
		parent += "d/"
		headers = append(headers, tar.Header{Name: strings.TrimSuffix(parent, "/"), Mode: 0o700, Typeflag: tar.TypeDir})
	}
	destination, _ := fixture(t)
	target := HandoffPath{Root: destination.Working, Path: "received"}
	if _, err := StageHandoffFolder(t.Context(), target, archiveInput(tarFixture(t, headers, nil))); !errors.Is(err, ErrHandoffFolderArchive) {
		t.Fatalf("deep archive: %v", err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffStagesClean(t, destination.Working, ".")
}

func TestHandoffFolderImportBoundsEntryCount(t *testing.T) {
	headers := make([]tar.Header, 1, maxHandoffEntries+1)
	headers[0] = tar.Header{Name: ".", Mode: 0o700, Typeflag: tar.TypeDir}
	for i := 0; i < maxHandoffEntries; i++ {
		headers = append(headers, tar.Header{Name: strconv.Itoa(i), Mode: 0o700, Typeflag: tar.TypeDir})
	}
	destination, _ := fixture(t)
	target := HandoffPath{Root: destination.Working, Path: "received"}
	if _, err := StageHandoffFolder(t.Context(), target, archiveInput(tarFixture(t, headers, nil))); !errors.Is(err, ErrHandoffTreeLimit) {
		t.Fatalf("archive with too many entries: %v", err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffStagesClean(t, destination.Working, ".")
}

func tarFixture(t *testing.T, headers []tar.Header, body []byte) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for i := range headers {
		if err := writer.WriteHeader(&headers[i]); err != nil {
			t.Fatal(err)
		}
		if headers[i].Size != 0 {
			if _, err := writer.Write(body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}
