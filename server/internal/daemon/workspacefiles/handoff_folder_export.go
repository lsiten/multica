package workspacefiles

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sync"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// HandoffFolderArchive is a sequential stream backed by a private temporary
// file. Close releases the file and removes its name.
type HandoffFolderArchive struct {
	file      *os.File
	manifest  HandoffFileManifest
	closeOnce func() error
}

func (a *HandoffFolderArchive) Read(p []byte) (int, error) { return a.file.Read(p) }
func (a *HandoffFolderArchive) Close() error               { return a.closeOnce() }
func (a *HandoffFolderArchive) Manifest() HandoffFileManifest {
	return a.manifest
}

type handoffArchiveExporter struct {
	handoffArchiveEncoder
	sourceDevice os.FileInfo
	storage      os.FileInfo
	entries      int
}

type handoffArchiveEntry struct {
	parent *os.Root
	leaf   string
	name   string
}

// ExportHandoffFolder writes a deterministic uncompressed tar to the supplied
// daemon-private root. The caller owns the returned artifact and must close it.
func ExportHandoffFolder(ctx context.Context, source HandoffPath, privateRoot *os.Root) (_ *HandoffFolderArchive, err error) {
	if !SupportsHandoff() {
		return nil, ErrHandoffUnavailable
	}
	if !protocol.ValidWorkspaceOperationPath(source.Path) {
		return nil, protocol.ErrInvalidWorkspaceFileOperation
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	parent, err := openHandoffParent(source)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	entry := handoffArchiveEntry{parent: parent, leaf: path.Base(source.Path), name: "."}
	rootInfo, err := regularEntry(parent, entry.leaf)
	if err != nil {
		return nil, err
	}
	if !rootInfo.IsDir() {
		return nil, ErrUnsupportedEntry
	}
	storage, err := privateRoot.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	storageInfo, err := storage.Stat(".")
	if err != nil {
		return nil, errors.Join(err, storage.Close())
	}
	if os.SameFile(rootInfo, storageInfo) || archiveStorageWithinSource(source, storage) {
		return nil, errors.Join(ErrHandoffFolderArchive, storage.Close())
	}
	name := "workspace-folder-handoff-" + rand.Text() + ".tar"
	file, err := storage.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, errors.Join(err, storage.Close())
	}
	archive := &HandoffFolderArchive{file: file}
	archive.closeOnce = sync.OnceValue(func() error {
		return errors.Join(removeHandoffArchive(storage, name, file), file.Close(), storage.Close())
	})
	defer func() {
		if err != nil {
			err = errors.Join(err, archive.Close())
		}
	}()
	manifest, err := archiveHandoffTree(ctx, entry, rootInfo, storageInfo, file)
	if err != nil {
		return nil, err
	}
	current, err := openHandoffParent(source)
	if err != nil {
		return nil, errors.Join(ErrHandoffSourceChanged, err)
	}
	defer current.Close()
	if err := verifyHandoffRevision(handoffCopyEntry{source: current, name: entry.leaf}, rootInfo); err != nil {
		return nil, err
	}
	if err := file.Sync(); err != nil {
		return nil, err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	archive.manifest = manifest
	return archive, nil
}

func archiveHandoffTree(ctx context.Context, entry handoffArchiveEntry, before, storage os.FileInfo, output io.Writer) (HandoffFileManifest, error) {
	exporter := handoffArchiveExporter{handoffArchiveEncoder: newHandoffArchiveEncoder(output), sourceDevice: before, storage: storage}
	if err := exporter.entry(ctx, entry); err != nil {
		return HandoffFileManifest{}, err
	}
	if err := exporter.Close(); err != nil {
		return HandoffFileManifest{}, err
	}
	if err := verifyHandoffRevision(handoffCopyEntry{source: entry.parent, name: entry.leaf}, before); err != nil {
		return HandoffFileManifest{}, err
	}
	return exporter.manifest(), ctx.Err()
}

func archiveStorageWithinSource(source HandoffPath, storage *os.Root) bool {
	// The actual export uses held roots. Use their names only to reject the
	// configuration where the requested output lies in the selected folder.
	sourceName, sourceErr := filepath.EvalSymlinks(filepath.Join(source.Root.Name(), filepath.FromSlash(source.Path)))
	storageName, storageErr := filepath.EvalSymlinks(storage.Name())
	if sourceErr != nil || storageErr != nil {
		return true
	}
	relative, err := filepath.Rel(sourceName, storageName)
	return err == nil && filepath.IsLocal(relative)
}

func removeHandoffArchive(storage *os.Root, name string, file *os.File) error {
	owned, err := file.Stat()
	if err != nil {
		return err
	}
	current, err := storage.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !os.SameFile(owned, current) {
		return errors.Join(ErrHandoffFolderArchive, err)
	}
	return storage.Remove(name)
}

func (e *handoffArchiveExporter) entry(ctx context.Context, entry handoffArchiveEntry) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if e.entries == maxHandoffEntries || (entry.name != "." && !validHandoffArchivePath(entry.name)) {
		return ErrHandoffTreeLimit
	}
	e.entries++
	info, err := regularEntry(entry.parent, entry.leaf)
	if err != nil {
		return err
	}
	if !SameWorkspaceFileDevice(info, e.sourceDevice) || (e.storage != nil && os.SameFile(info, e.storage)) {
		return ErrUnsupportedEntry
	}
	if info.IsDir() {
		return e.directory(ctx, entry, info)
	}
	if entry.name == "." {
		return ErrHandoffSourceChanged
	}
	return e.file(ctx, entry, info)
}

func (e *handoffArchiveExporter) directory(ctx context.Context, entry handoffArchiveEntry, info os.FileInfo) error {
	root, err := openHandoffDirectory(entry.parent, entry.leaf)
	if err != nil {
		return err
	}
	defer root.Close()
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	defer directory.Close()
	opened, err := directory.Stat()
	if err != nil || !sameHandoffRevision(info, opened) {
		return errors.Join(ErrHandoffSourceChanged, err)
	}
	if err := e.writeEntry(entry.name, opened.Mode(), 0); err != nil {
		return err
	}
	names, readErr := directory.Readdirnames(maxHandoffEntries - e.entries + 1)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return readErr
	}
	if len(names) > maxHandoffEntries-e.entries {
		return ErrHandoffTreeLimit
	}
	slices.Sort(names)
	for _, name := range names {
		if !protocol.ValidWorkspaceOperationPath(name) || !filepath.IsLocal(name) {
			return ErrUnsupportedEntry
		}
		if err := e.entry(ctx, handoffArchiveEntry{parent: root, leaf: name, name: path.Join(entry.name, name)}); err != nil {
			return err
		}
	}
	return verifyHandoffRevision(handoffCopyEntry{source: entry.parent, name: entry.leaf}, opened)
}

func (e *handoffArchiveExporter) file(ctx context.Context, entry handoffArchiveEntry, info os.FileInfo) (err error) {
	file, err := entry.parent.OpenFile(entry.leaf, os.O_RDONLY|handoffSourceOpenFlags, 0)
	if err != nil {
		return errors.Join(ErrHandoffSourceChanged, err)
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	opened, err := file.Stat()
	if err != nil || !sameHandoffRevision(info, opened) {
		return errors.Join(ErrHandoffSourceChanged, err)
	}
	if opened.Size() > MaxHandoffFolderArchiveBytes-e.output.written {
		return ErrHandoffFolderSize
	}
	if err := e.writeEntry(entry.name, opened.Mode(), opened.Size()); err != nil {
		return err
	}
	if _, err := io.CopyN(e.Writer, handoffContextReader{ctx: ctx, reader: file}, opened.Size()); err != nil {
		if errors.Is(err, io.EOF) {
			return errors.Join(ErrHandoffSourceChanged, err)
		}
		return err
	}
	return verifyHandoffRevision(handoffCopyEntry{source: entry.parent, name: entry.leaf}, opened)
}
