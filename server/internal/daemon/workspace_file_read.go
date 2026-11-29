package daemon

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
)

const chatWorkspaceFileLimit = 5000

func safeWorkspaceRelativePath(raw string) (string, error) {
	cleaned := filepath.Clean(strings.TrimSpace(raw))
	if cleaned == "." || cleaned == "" {
		return ".", nil
	}
	if filepath.IsAbs(cleaned) || !filepath.IsLocal(cleaned) {
		return "", errors.New("workspace file path escapes task directory")
	}
	if workspacefiles.IsHandoffStagingPath(cleaned) {
		return "", errWorkspaceHandoffStagingPath
	}
	return cleaned, nil
}

func (d *Daemon) workspaceFileRead(w http.ResponseWriter, r *http.Request, scope pagedReviewContext) {
	relative, err := safeWorkspaceRelativePath(scope.request.RelativePath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	root, err := filepath.EvalSymlinks(scope.path)
	if err != nil {
		http.Error(w, "workspace directory unavailable", http.StatusConflict)
		return
	}
	selected := filepath.Join(root, relative)
	resolved, err := filepath.EvalSymlinks(selected)
	if err != nil {
		http.Error(w, "workspace file not found", http.StatusNotFound)
		return
	}
	inside, err := filepath.Rel(root, resolved)
	if err != nil || !filepath.IsLocal(inside) {
		http.Error(w, "workspace file escapes task directory", http.StatusForbidden)
		return
	}
	if workspacefiles.IsHandoffStagingPath(inside) {
		http.Error(w, errWorkspaceHandoffStagingPath.Error(), http.StatusForbidden)
		return
	}
	if scope.request.Action == "workspace_files" {
		taskOperations := scope.request.TaskID != "" && (d.environmentServiceOwner || d.environmentProcessMode())
		fileOperations := taskOperations || scope.projectFileRoot != nil
		if scope.request.Recursive != nil && !*scope.request.Recursive {
			caller, _ := r.Context().Value(workspaceDirectoryCallerKey{}).(workspaceDirectoryCaller)
			location := workspaceDirectoryLocation{
				caller: caller, workspace: scope.request.WorkspaceID, ownerRoot: scope.root,
				resource: scope.request.ProjectResourceID, root: root, relative: inside,
			}
			bounds := workspaceDirectoryBounds{offset: scope.request.Offset, limit: scope.request.Limit, revision: scope.request.SnapshotID}
			page, err := d.workspaceDirectoryCache.readPage(r.Context(), location, bounds)
			if errors.Is(err, errWorkspaceDirectoryListChanged) {
				http.Error(w, err.Error(), http.StatusConflict)
				return
			}
			if err != nil {
				http.Error(w, "cannot list workspace directory", http.StatusConflict)
				return
			}
			page.Path = scope.request.Path
			page.FileOperationsSupported = fileOperations
			page.FileOperationIdentitySupported = page.FileOperationsSupported
			page.FileEditIdentitySupported = taskOperations
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_ = json.NewEncoder(w).Encode(page)
			return
		}
		type entry struct {
			Path      string `json:"path"`
			Size      int64  `json:"size"`
			Directory bool   `json:"directory"`
		}
		entries := make([]entry, 0, 128)
		truncated := false
		walkErr := filepath.WalkDir(resolved, func(path string, dirEntry os.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if len(entries) >= chatWorkspaceFileLimit {
				truncated = true
				return filepath.SkipAll
			}
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil || !filepath.IsLocal(rel) {
				return errors.New("workspace file path escapes task directory")
			}
			if workspacefiles.IsHandoffStagingPath(rel) {
				if dirEntry.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if dirEntry.IsDir() && (dirEntry.Name() == ".git" || dirEntry.Name() == ".multica") {
				if path != resolved {
					return filepath.SkipDir
				}
			}
			if path == resolved {
				return nil
			}
			if dirEntry.Type()&os.ModeSymlink != 0 {
				if dirEntry.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			info, infoErr := dirEntry.Info()
			if infoErr != nil {
				return infoErr
			}
			entries = append(entries, entry{Path: filepath.ToSlash(rel), Size: info.Size(), Directory: dirEntry.IsDir()})
			return nil
		})
		if walkErr != nil {
			http.Error(w, "cannot list workspace files", http.StatusConflict)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(struct {
			FileOperationsSupported        bool    `json:"file_operations_supported"`
			FileOperationIdentitySupported bool    `json:"file_operation_identity_supported"`
			FileEditIdentitySupported      bool    `json:"file_edit_identity_supported"`
			Path                           string  `json:"path"`
			Entries                        []entry `json:"entries"`
			Truncated                      bool    `json:"truncated"`
		}{FileOperationsSupported: fileOperations, FileOperationIdentitySupported: fileOperations, FileEditIdentitySupported: taskOperations, Path: scope.request.Path, Entries: entries, Truncated: truncated})
		return
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		http.Error(w, "workspace file is not a regular file", http.StatusBadRequest)
		return
	}
	if scope.request.Offset < 0 || scope.request.Limit <= 0 || scope.request.Limit > 256<<10 {
		http.Error(w, "invalid workspace file page", http.StatusBadRequest)
		return
	}
	file, err := os.Open(resolved)
	if err != nil {
		http.Error(w, "cannot open workspace file", http.StatusConflict)
		return
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		http.Error(w, "workspace file changed", http.StatusConflict)
		return
	}
	page, err := readWorkspaceFileContentPage(r.Context(), workspaceFilePageSource{file: file, info: opened}, workspaceFilePageRequest{
		path: filepath.ToSlash(relative), revision: scope.request.SnapshotID,
		offset: scope.request.Offset, limit: scope.request.Limit,
	})
	if err != nil {
		status := http.StatusConflict
		if errors.Is(err, errWorkspaceFilePageText) {
			status = http.StatusUnsupportedMediaType
		}
		http.Error(w, err.Error(), status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(page)
}
