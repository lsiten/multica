package migrations

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/multica-ai/multica/server/internal/selfexec"
)

const maxSearchDepth = 4

var candidateLeaves = []string{
	"migrations",
	filepath.Join("server", "migrations"),
}

// ResolveDir returns the first migrations directory that exists from the
// current working directory.
func ResolveDir() (string, error) {
	seen := make(map[string]bool)
	for _, root := range searchRoots() {
		base := root
		for range maxSearchDepth + 1 {
			for _, leaf := range candidateLeaves {
				dir := filepath.Clean(filepath.Join(base, leaf))
				if seen[dir] {
					continue
				}
				seen[dir] = true
				info, err := os.Stat(dir)
				if err == nil && info.IsDir() {
					return dir, nil
				}
			}
			base = filepath.Join(base, "..")
		}
	}
	return "", fmt.Errorf("migrations directory not found")
}

func searchRoots() []string {
	roots := []string{"."}
	if exe, err := selfexec.Resolve(); err == nil {
		roots = append(roots, filepath.Dir(exe))
	}
	return roots
}

// Files returns the migration files for the given direction ("up" or "down")
// in the order they apply (SortFiles).
func Files(direction string) ([]string, error) {
	dir, err := ResolveDir()
	if err != nil {
		return nil, err
	}

	suffix := "." + direction + ".sql"
	files, err := filepath.Glob(filepath.Join(dir, "*"+suffix))
	if err != nil {
		return nil, err
	}

	SortFiles(files, direction)
	return files, nil
}

// SortFiles puts migration files in apply order: by numeric prefix, then by
// name for the historical files that share a prefix, and reversed for "down".
//
// Sorting the names as strings put every three-digit file in numeric order
// only because they all have the same width: "1000_x" sorts before "100_x",
// so a fresh database would apply migration 1000 before most of the tables it
// changes exist. Files without a numeric prefix go last.
func SortFiles(files []string, direction string) {
	sort.SliceStable(files, func(i, j int) bool {
		if direction == "down" {
			return migrationFileLess(files[j], files[i])
		}
		return migrationFileLess(files[i], files[j])
	})
}

func migrationFileLess(a, b string) bool {
	aBase, bBase := filepath.Base(a), filepath.Base(b)
	aNumber, aOK := numericPrefix(aBase)
	bNumber, bOK := numericPrefix(bBase)
	switch {
	case aOK && bOK && aNumber != bNumber:
		return aNumber < bNumber
	case aOK != bOK:
		return aOK
	}
	return aBase < bBase
}

func numericPrefix(base string) (int, bool) {
	prefix, _, ok := strings.Cut(base, "_")
	if !ok {
		return 0, false
	}
	number, err := strconv.Atoi(prefix)
	return number, err == nil
}

// AllVersions returns every "up" migration version found on disk, in apply
// order. The readiness check verifies that all of them are recorded in
// schema_migrations — checking only the lexically-last version would miss an
// out-of-order migration (one numbered below an already-applied later one),
// letting a server report ready while running against a schema that lacks it.
func AllVersions() ([]string, error) {
	files, err := Files("up")
	if err != nil {
		return nil, err
	}
	if len(files) == 0 {
		return nil, fmt.Errorf("no up migrations found")
	}
	versions := make([]string, len(files))
	for i, f := range files {
		versions[i] = ExtractVersion(f)
	}
	return versions, nil
}

// ExtractVersion returns the stable database ledger identity. Renumbered files
// retain their shipped identity so upgrades never repeat already-applied SQL.
func ExtractVersion(filename string) string {
	base := filepath.Base(filename)
	base = strings.TrimSuffix(base, ".up.sql")
	base = strings.TrimSuffix(base, ".down.sql")
	switch base {
	case "900451_notification_bot", "900452_notification_bot_owner_index",
		"900453_notification_bot_delivery_unique", "900454_notification_bot_delivery_ready",
		"900455_issue_goal_mode", "900457_pinned_item_runtime_mirror",
		"900458_runtime_mirror_event", "900459_runtime_mirror_event_index",
		"900468_drop_reference_only_column", "900573_agent_task_work_dir_missing":
		return strings.TrimPrefix(base, "900")
	}
	return base
}
